import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { setTimeout } from 'node:timers/promises'
import { formatBusinessDate } from '@tm/shared'
import {
  FUDAN_TZID,
  FudanAuthError,
  buildRecurrence,
  scheduleActivity,
  type FudanCourse,
  type FudanExam,
  type FudanPeriod,
  type FudanSemester,
  type FudanUnscheduledExam,
} from '@tm/shared/fudan'
import { fetchFudanData, type FudanFetchResult } from '@tm/shared/fudan/fetch'
import {
  authenticate,
  ELEARNING_TARGET,
  fetchWithElearningSession,
  type ElearningFetchResult,
  type FudanSession,
} from '@tm/shared/elearning/fetch'
import type { JobRun } from '@tm/shared/contracts'
import type { Database } from '../db/client.js'
import { events, jobRuns, tasks, type SchoolSnapshotEntry } from '../db/schema.js'
import { CredentialsService } from './credentials.js'
import {
  JobsService,
  LEASE_MS,
  RunningJobEnded,
  writeForRunningJob,
  type ElearningSyncResult,
  type LeaseResult,
  type SchoolSyncScope,
} from './jobs.js'
import { runInBackground } from '../lib/background.js'
import { SemestersService } from './semesters.js'
import { schoolRedactor } from './agent/school.js'
import type { AppDeps, FudanFetchFn } from '../types.js'

/**
 * 复旦抓取**落库** —— 把 `POST /sync/fudan` 从「租约桩」接成真抓取。
 *
 * ── 这一层在整条链里的位置 ────────────────────────────────────────────────
 *
 * ```
 * credentials.getFudanPayload()        解密取明文（全项目唯一出现明文的地方）
 *        ↓
 * fetchFudanData()                     新版统一身份认证 + 抓取 + 解析（shared，服务端专用）
 *        ↓
 * scheduleActivity() / buildRecurrence()  「第几周」换算成具体时刻与 RRULE（不自己算）
 *        ↓
 * events 的 upsert                     靠 uq_events_external，不「先查后插」
 *        ↓
 * job_runs / ingest_failures           成功与失败都要留痕
 * ```
 *
 * ── 三条铁律在这里的落点 ──────────────────────────────────────────────────
 *
 * 1. **绝不降级顶替数据。** 换算不出时刻的条目**整条不写库**（记一条
 *    `ingest_failures`），绝不建一条「无时间的日程」顶上；`scheduleActivity`
 *    说周次越界就是越界，这里不替它补一个估计值。
 * 2. **不许静默失败。** 整轮失败、单条失败、用户改过导致的冲突写入 `ingest_failures`。
 *    已删除记录按用户意愿保持删除，计入 `skippedDeleted`。
 * 3. **周次不连续时一次都不能少。** 周次 → RRULE 全部交给 `buildRecurrence`；
 *    这里**不做任何连续性判断**（旧项目就是在那一步把后续周次整段丢掉的）。
 *
 * ── 凭据绝不外流 ─────────────────────────────────────────────────────────
 *
 * `getFudanPayload()` 的返回值只用于两件事：传给 `fetchFudanData`、构造**脱敏器**。
 * 凡是可能写进 `ingest_failures`（会被 `/sync/status` 原样返回给客户端）或日志的
 * 字符串，**一律先过脱敏器** —— 为什么这不是「小心一点就行」，见 `createRedactor`。
 */

import {
  createRedactor,
  failureOf,
  type PendingFailure,
  type Redactor,
} from './fudanSync/redact.js'
import {
  courseActivityExternalId,
  elearningExternalId,
  elearningScopePrefix,
  examExternalId,
  resolveSemester,
  semesterScopePrefix,
} from './fudanSync/rules.js'
import {
  assignmentDescription,
  courseDescription,
  examDescription,
  formatBusinessStamp,
  formatTermRange,
} from './fudanSync/describe.js'
import { publishSchoolSnapshot } from './fudanSync/notices.js'
import { planSchoolApprovals, schoolIntakeRules, snapshotCandidate, type SchoolCandidate } from './fudanSync/approvals.js'
import { schoolEventWrite, schoolTaskWrite, type EventFields, type TaskFields } from './fudanSync/writes.js'

/** 一次运行的统计键。落进 `job_runs.stats`，同步状态页据此显示「这次做了什么」 */
const STAT_KEYS = [
  'courses',
  'courseEvents',
  'exams',
  'examEvents',
  'elearningCourses',
  'elearningAssignments',
  'taskRows',
  'conflicts',
  'skippedDeleted',
  'markedMissing',
  'failures',
] as const

type StatKey = (typeof STAT_KEYS)[number]

function emptyStats(): Record<StatKey, number> {
  const stats = {} as Record<StatKey, number>
  for (const key of STAT_KEYS) stats[key] = 0
  return stats
}
// ─────────────────────────────────────────────────────────────────────────────
// 落库
// ─────────────────────────────────────────────────────────────────────────────

interface EventSyncState {
  seen: Set<string>
  previous: ReadonlyMap<string | null, typeof events.$inferSelect>
}

/**
 * upsert 的结果。
 *
 * `conflict` / `skippedDeleted` 是**行为决策**而不是异常：用户改过的不覆盖、
 * 用户删过的不复活（`docs/drafts/数据一致性与任务可靠性设计.md` §5.3）。
 * 两者都必须留下可看见的记录，不能静默跳过。
 */
type UpsertResult =
  | { kind: 'written'; id: string }
  | { kind: 'unchanged' }
  | { kind: 'conflict'; id: string }
  | { kind: 'skippedDeleted' }
  | { kind: 'unexplained'; id: string }

export class FudanSyncService {
  private readonly jobs: JobsService
  private readonly credentials: CredentialsService
  private readonly fetchFn: FudanFetchFn

  constructor(
    private readonly deps: AppDeps,
    fetchFn?: FudanFetchFn,
  ) {
    this.jobs = new JobsService(deps)
    this.credentials = new CredentialsService(deps)
    // 注入优先级：显式传参 > 依赖容器 > 真抓取
    this.fetchFn = fetchFn ?? deps.fudanFetch ?? fetchFudanData
  }

  private get db(): Database {
    return this.deps.db
  }

  /** 手动与定时入口共用同一把租约；只返回接受状态，结果由运行记录承载。 */
  async start(
    userId: string,
    trigger: 'cron' | 'manual',
    scope: SchoolSyncScope = 'full',
  ): Promise<LeaseResult> {
    let lease = await this.jobs.acquire(userId, 'daily_sync', trigger, scope)
    while (scope === 'full' && lease.alreadyRunning && lease.scope !== 'full') {
      const deadline = Date.parse(lease.run.startedAt) + LEASE_MS
      while (Date.now() < deadline) {
        const current = await this.jobs.readSyncRun(userId, lease.run.id)
        if (current?.status !== 'running') break
        if (current.scope === 'full') return { run: current, alreadyRunning: true, scope: 'full' }
        await setTimeout(Math.min(500, Math.max(0, deadline - Date.now())))
      }
      lease = await this.jobs.acquire(userId, 'daily_sync', trigger, scope)
    }
    if (!lease.alreadyRunning) {
      runInBackground(this.deps, this.run(userId, lease.run.id, scope))
    }
    return lease
  }

  async refreshElearning(userId: string, trigger: 'cron' | 'manual') {
    const runId = await this.jobs.acquireElearningRefresh(userId, trigger)
    return runId ? this.run(userId, runId, 'elearning', true) : null
  }

  /**
   * 按本次租约范围同步。
   *
   * ⚠️ **本方法不把异常抛给调用方**：它是后台任务，抛出去只会变成一条没人看的日志，
   * 而铁律要求失败**可见**。所有失败路径都落到 `ingest_failures` + `job_runs`，
   * 返回值就是那一次的运行记录（调用方一般是路由，不 await 它）。
   *
   * @param runId 已经抢到租约的那次运行（`POST /sync/fudan` 建好的）
   */
  async run(
    userId: string,
    runId: string,
    scope: SchoolSyncScope = 'full',
    automaticElearning = false,
  ): Promise<JobRun> {
    const stats = emptyStats()
    /** 拿到明文之前，脱敏是恒等变换 —— 那时本来也没有秘密可脱 */
    let redact: Redactor = (text) => text

    try {
      const semesters = new SemestersService(this.deps)
      const today = formatBusinessDate(this.deps.tz.businessDate())
      const cached = scope !== 'full' ? await semesters.get(userId) : null
      const active = cached && cached.startDate <= today && today <= cached.endDate ? cached : null
      const needsDiscovery = scope !== 'full' && !active && (scope === 'academic' || automaticElearning)
      const scheduledAcademic = scope === 'academic' || needsDiscovery
      if (scope === 'elearning' && !active && !automaticElearning) {
        await this.jobs.expandSyncScope(runId)
        scope = 'full'
      }
      // ── ① 解密取凭据 ─────────────────────────────────────────────────────
      // 没配过 → null（明确的业务状态）；配了但解不开 → 抛错（不退化成一个假结果）
      const payload = await this.credentials.getFudanPayload(userId)
      if (payload === null) {
        return await this.failRun(runId, stats, redact, {
          source: scope === 'elearning' ? 'fudan_elearning' : 'fudan_course',
          stage: 'auth',
          message:
            '尚未配置复旦教务凭据，这次没有抓取任何数据。' +
            '请先在「设置 → 复旦教务」里填入学号与密码，再重新同步。',
          itemRef: null,
          expected: '一份已保存的复旦凭据',
          actual: null,
        })
      }
      redact = createRedactor([payload.username, payload.password])
      if (scope === 'elearning' && active) {
        return await this.finishWithElearning(
          userId,
          runId,
          payload,
          active,
          stats,
          redact,
          false,
        )
      }
      if (needsDiscovery && !(await this.jobs.claimSemesterDiscovery(userId, runId, today))) {
        return await this.jobs.finish(runId, 'success', { stats: { semesterDiscoveryDeferred: 1 } })
      }

      // ── ② 抓取（认证 + 三个解析器都在 shared 里）──────────────────────────
      // 共用的登录或学期页失败会抛出。课表和考核接口各自记录来源失败。
      let fetched: FudanFetchResult
      let semester: FudanSemester
      try {
        fetched = await this.fetchFn(
          { username: payload.username, password: payload.password },
          scheduledAcademic ? (terms) => semesters.selectAcademicSources(userId, terms) : undefined,
        )
        if (fetched.selection === null)
          return await this.jobs.finish(runId, 'success', { stats: { awaitingSemester: 1 } })
        semester = resolveSemester(fetched)
      } catch (cause) {
        if (cause instanceof RunningJobEnded) throw cause
        const failure = failureOf(cause, { source: 'fudan_course', itemRef: null })
        if (scheduledAcademic) return await this.failRun(runId, stats, redact, failure)
        // 同一份统一身份凭据已认证失败时，避免再为作业同步提交一次。
        const saved = cause instanceof FudanAuthError ? null : await semesters.get(userId)
        if (!saved || today < saved.startDate || today > saved.endDate)
          return await this.failRun(runId, stats, redact, failure)
        await this.recordFailure(runId, redact, failure)
        return await this.finishWithElearning(userId, runId, payload, saved, stats, redact, false)
      }
      const current = await this.jobs.readSyncRun(userId, runId)
      if (!current) throw new Error('本次教务同步记录不存在')
      if (current.status !== 'running') return current
      const courseError = fetched.sourceErrors?.courses
      const assessmentError = fetched.sourceErrors?.assessments
      const early = scheduledAcademic && today < semester.startDate
      const coursesSelected = fetched.selection?.courses ?? true
      const assessmentsSelected = fetched.selection?.assessments ?? true
      const previousSchool = await semesters.schoolSnapshot(userId, semester.id)
      // 只查作业时也可能因缺学期进入教务发现。标记与用户确认共用账号锁。
      if (scope === 'elearning') {
        await writeForRunningJob(
          this.db,
          runId,
          this.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
          this.db.update(jobRuns).set({
            detail: sql`coalesce(${jobRuns.detail}, '{}'::jsonb) || '{"academicInProgress":true}'::jsonb`,
          }).where(eq(jobRuns.id, runId)),
        )
      }
      const intakeRules = await schoolIntakeRules(this.db, userId)
      const coursesReady = coursesSelected && !courseError &&
        (!early || fetched.courses.length > 0 || previousSchool.courses !== undefined)
      const assessmentsReady = assessmentsSelected && !assessmentError &&
        (!early || coursesReady || previousSchool.courses !== undefined || previousSchool.assessments !== undefined ||
          fetched.exams.length + fetched.papers.length + fetched.unscheduledExams.length > 0)
      if (courseError)
        await this.recordFailure(runId, redact, {
          ...failureOf(courseError.cause, { source: 'fudan_course', itemRef: null }),
          source: 'fudan_course',
        })
      if (assessmentError)
        await this.recordFailure(runId, redact, {
          ...failureOf(assessmentError.cause, { source: 'fudan_exam', itemRef: null }),
          source: 'fudan_exam',
        })
      if (scheduledAcademic && !coursesReady && !assessmentsReady) {
        const failed = Boolean(courseError || assessmentError)
        if (failed || early || scope === 'academic')
          return await this.finishAcademic(runId, { ...stats, ...(early && !failed && { awaitingSemester: 1 }) }, !failed)
      }

      /*
       * 记下这个学期 —— 今天页的「第 N 教学周」就靠它（`GET /api/v1/semester/current`）。
       *
       * 放在**学期判定之后、落库之前**：判不出来（`resolveSemester` 抛错）时就写不到这一步，
       * 界面继续显示「未设置学期起始日」——**宁可空着，不编一个日期**。
       * 而一旦判定出来了，它就是教务给的真实数据，跟后面课表落不落库无关，所以先存。
       */
      await semesters.save(
        userId,
        {
          externalId: semester.id,
          name: semester.name,
          startDate: semester.startDate,
          endDate: semester.endDate,
          weekCount: coursesReady ? semester.weekCount : undefined,
        },
        runId,
      )

      stats['courses'] = fetched.courses.length
      stats['exams'] = fetched.exams.length

      // 批量读本学期可更新的日程；未变化的记录无需刷新编辑版本。
      const previous = await this.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.userId, userId),
            eq(events.source, 'fudan'),
            isNull(events.deletedAt),
            eq(events.userModified, false),
            eq(events.missingFromSource, false),
            sql`starts_with(${events.externalId}, ${semesterScopePrefix(semester.id)})`,
          ),
        )
      const eventSync: EventSyncState = {
        seen: new Set(),
        previous: new Map(previous.map((row) => [row.externalId, row])),
      }
      const candidates: SchoolCandidate[] = []

      const courseSnapshot = coursesReady
        ? await this.ingestCourses(
            runId,
            fetched.courses,
            semester,
            fetched.periods,
            eventSync,
            redact,
            !assessmentsReady,
            previousSchool.courses ?? [],
            candidates,
          )
        : undefined

      const paperPrefix = `${semesterScopePrefix(semester.id)}paper|`
      const seenPapers = new Set<string>()
      const assessmentSnapshot = assessmentsReady
        ? await this.ingestExams(
            userId,
            fetched.exams,
            semester,
            previousSchool.assessments ?? [],
            candidates,
          )
        : undefined
      if (assessmentSnapshot) {
        await this.recordUnscheduledExams(runId, fetched.unscheduledExams, redact)
        for (const paper of fetched.papers) {
          const externalId = `${paperPrefix}${paper.lessonId}`
          const candidate: SchoolCandidate = {
            entry: {
              id: paper.lessonId,
              kind: 'paper',
              title: `${paper.courseName}论文`,
              detail: paper.deadline
                ? `截止 ${formatBusinessStamp(this.deps.tz, paper.deadline)}`
                : '教务暂未给出截止时间',
              references: [externalId],
            },
            paper: {
              source: 'fudan', externalId, title: `${paper.courseName} · 论文`,
              description: paper.remark, deadline: paper.deadline, completed: false,
            },
          }
          candidates.push(candidate)
          assessmentSnapshot.push(snapshotCandidate(candidate))
        }
        const prior = new Map(previousSchool.assessments?.map((entry) => [entry.id, entry]))
        for (const item of fetched.unscheduledExams) {
          const before = prior.get(item.lessonId)
          const known = [
            item.startRaw && `开始 ${item.startRaw}`,
            item.endRaw && `结束 ${item.endRaw}`,
          ]
            .filter(Boolean)
            .join('，')
          assessmentSnapshot.push({
            id: item.lessonId,
            kind: 'unscheduled',
            title: `${item.courseName}考试`,
            detail: known ? `教务仅给出${known}` : item.reason,
            references: before?.kind !== 'paper' ? (before?.references ?? []) : [],
          })
        }
        const present = new Set(assessmentSnapshot.map((entry) => entry.id))
        for (const [id, before] of prior) {
          if (present.has(id)) continue
          if (fetched.unscheduledExams.length > 0 && before.kind !== 'paper')
            assessmentSnapshot.push(before)
          else if (before.kind === 'exam' || before.kind === 'unscheduled')
            assessmentSnapshot.push({ ...before, absent: true })
        }
      }

      const observed = {
        ...(courseSnapshot && { courses: courseSnapshot }),
        ...(assessmentSnapshot && { assessments: assessmentSnapshot }),
      }
      const review = planSchoolApprovals(previousSchool, observed, candidates, intakeRules)
      const automatic = new Set(
        intakeRules.filter(({ mode }) => mode === 'automatic').map(({ kind }) => kind),
      )
      const papers: TaskFields[] = []
      for (const ref of review.held) {
        eventSync.seen.add(ref)
        seenPapers.add(ref)
      }
      for (const { entry, events: fields, paper } of candidates) {
        for (const field of fields ?? []) {
          if (automatic.has(field.type === 'class' ? 'course' : 'exam') && !review.held.has(field.externalId))
            await this.applyEvent(userId, runId, field, field.type === 'class' ? 'courseEvents' : 'examEvents', eventSync, stats, redact)
          else eventSync.seen.add(field.externalId)
        }
        if (paper) {
          if (entry.kind === 'paper' && automatic.has('paper') && !review.held.has(paper.externalId))
            papers.push(paper)
          else seenPapers.add(paper.externalId)
        }
      }
      if (papers.length)
        await this.ingestTasks(userId, runId, 'fudan', paperPrefix, papers, seenPapers, stats, redact)

      // ⚠️ **只有整轮抓取成功之后**才做「教务侧已不可见」的标记。
      // 半途失败时没见过的记录可能只是这次没抓到，不是教务侧消失了 ——
      // 那种情况下标 missing 就是在造一个假的结论。
      stats['markedMissing'] = await this.markMissingFromSource(
        userId,
        runId,
        semester.id,
        eventSync.seen,
        coursesReady && automatic.has('course'),
        assessmentSnapshot !== undefined && fetched.unscheduledExams.length === 0 && automatic.has('exam'),
      )
      const stalePapers = assessmentSnapshot && automatic.has('paper')
        ? await this.findMissingTaskIds(userId, 'fudan', paperPrefix, seenPapers)
        : []
      if (stalePapers.length > 0) {
        const write = this.db
          .update(tasks)
          .set({ missingFromSource: true })
          .where(and(eq(tasks.userId, userId), inArray(tasks.id, stalePapers)))
          .returning({ id: tasks.id })
        const updated = await writeForRunningJob(this.db, runId, write)
        stats['markedMissing'] += updated.length
      }
      await publishSchoolSnapshot(
        this.db,
        userId,
        runId,
        semester,
        previousSchool,
        observed,
        today,
        review,
      )
      if (scope === 'academic' || early) {
        return await this.finishAcademic(
          runId,
          { ...stats, ...(scope === 'elearning' && { awaitingSemester: 1 }) },
          coursesReady || assessmentsReady,
        )
      }

      // ── ⑤ eLearning：作业 → 待办 ─────────────────────────────────────────
      //
      // 单独一处 try/catch：**eLearning 挂了不该让刚抓到的课表与考试白抓**
      // （否则会变成「教务明明成功了、却一条都没落库」）。失败照旧记成失败条目、
      // 整轮按既有规则降级为 `partial` —— 这正是「部分失败必须显式建模」的用法。
      const saved = today < semester.startDate ? await semesters.get(userId) : null
      const activeSemester = saved && saved.startDate <= today && today <= saved.endDate ? saved : null
      return await this.finishWithElearning(
        userId,
        runId,
        payload,
        activeSemester ?? semester,
        stats,
        redact,
        coursesReady || assessmentsReady,
      )
    } catch (cause) {
      if (cause instanceof RunningJobEnded) return this.jobs.finish(runId, 'failed')
      // 走到这里的是**整轮失败**（认证 / 抓取 / 解析 / 学期判定 / 写库）。
      // 单条失败在 ingest 里各自消化掉了，不会冒到这里。
      return await this.failRun(
        runId,
        stats,
        redact,
        failureOf(cause, {
          source: scope === 'elearning' ? 'fudan_elearning' : 'fudan_course',
          itemRef: null,
        }),
      )
    }
  }

  private async finishAcademic(runId: string, stats: Record<string, number>, completed: boolean) {
    const failures = await this.jobs.countFailures(runId)
    return this.jobs.finish(runId, completed ? 'success' : 'failed', {
      stats: { ...stats, failures },
      ...(failures > 0 && { errorSummary: `本轮有 ${failures} 条失败（详见失败条目）` }),
    })
  }

  private async finishWithElearning(
    userId: string,
    runId: string,
    payload: { username: string; password: string },
    semester: Pick<FudanSemester, 'name' | 'startDate' | 'endDate'>,
    stats: Record<StatKey, number>,
    redact: Redactor,
    academicCompleted = true,
  ): Promise<JobRun> {
    const elearning = await this.syncElearning(userId, runId, payload, semester, stats, redact)
    stats['failures'] = await this.jobs.countFailures(runId)
    // JobsService 保留单来源失败；两个来源都未完成时整轮失败。
    const status = !academicCompleted && elearning.status === 'failed' ? 'failed' : 'success'
    return this.jobs.finish(runId, status, {
      stats,
      elearning,
      ...(stats['failures'] > 0
        ? { errorSummary: `本轮有 ${stats['failures']} 条失败（详见失败条目）` }
        : {}),
    })
  }

  /**
   * 整轮失败的收尾：记一条失败条目 → 把运行标成 `failed`。
   *
   * 边界情况：**连失败条目都写不进去**（库连不上）时，不能把原来那条错误吞掉，
   * 也不能因为写不进去就不结束这次运行（那会让它挂在 `running` 上直到租约过期）。
   * 所以记录失败只当尽力而为，`finish` 仍然要做。
   */
  private async failRun(
    runId: string,
    stats: Record<StatKey, number>,
    redact: Redactor,
    failure: PendingFailure,
  ): Promise<JobRun> {
    const summary = redact(failure.message) ?? '抓取失败'
    try {
      await this.recordFailure(runId, redact, failure)
      stats['failures'] = await this.jobs.countFailures(runId)
    } catch (cause) {
      if (cause instanceof RunningJobEnded) return this.jobs.finish(runId, 'failed')
      // 日志里也只打脱敏后的文本：这条路径上手里可能已经有明文凭据了
      console.error(
        '[sync] 写失败条目时又失败了，这次运行只会留下状态：',
        redact(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)),
      )
      stats['failures'] = 0
    }
    return await this.jobs.finish(runId, 'failed', { stats, errorSummary: summary })
  }

  /** 记一条失败条目 —— **这里是把凭据挡在库外的那道闸** */
  private async recordFailure(runId: string, redact: Redactor, failure: PendingFailure) {
    return this.jobs.recordFailure(
      runId,
      {
        source: failure.source,
        stage: failure.stage,
        message: redact(failure.message) ?? '（无信息）',
        itemRef: redact(failure.itemRef),
        expected: redact(failure.expected),
        actual: redact(failure.actual),
      },
      true,
    )
  }

  /**
   * 逐个时间槽落库。
   *
   * 一条失败**不中断其余**：一条坏数据不该让整学期的课都同步不进来。
   * 但它必须留下 `ingest_failures`，并让这次运行降级为 `partial`。
   */
  private async ingestCourses(
    runId: string,
    courses: readonly FudanCourse[],
    semester: FudanSemester,
    periods: readonly FudanPeriod[],
    sync: EventSyncState,
    redact: Redactor,
    preserveDescription: boolean,
    previous: readonly SchoolSnapshotEntry[],
    candidates: SchoolCandidate[],
  ): Promise<SchoolSnapshotEntry[]> {
    const snapshot: SchoolSnapshotEntry[] = []
    const prior = new Map(previous.map((entry) => [entry.id, entry]))
    for (const course of courses) {
      const entries: { id: string; detail: string }[] = []
      const writes: EventFields[] = []
      let incomplete = false
      for (const activity of course.activities) {
        const context = `${course.courseName}（周${activity.weekday} 第 ${activity.startUnit}-${activity.endUnit} 节）`
        const externalId = courseActivityExternalId(semester.id, activity)

        let fields: EventFields
        try {
          // ⚠️ 换算全部交给 `time.ts`，这里**不自己算周次与时刻**：
          // 它已经处理了「周次不连续」（EXDATE / RDATE）、节次表外抛错、
          // 周次越界抛错这几件事。自己再算一遍就是第二份事实源，必然漂移。
          const schedule = scheduleActivity(activity, semester, periods, context)
          const { rrule } = buildRecurrence({
            context,
            firstStartAt: schedule.firstStartAt,
            weekday: activity.weekday,
            startWallClock: schedule.startWallClock,
            weeks: activity.weeks,
          })

          fields = {
            type: 'class',
            title: course.courseName,
            description: courseDescription(course, activity),
            location: activity.rooms.length > 0 ? activity.rooms.join(' / ') : null,
            startAt: schedule.firstStartAt,
            durationMin: schedule.durationMin,
            rrule,
            externalId,
            source: 'fudan_course',
            preserveDescription,
          }
        } catch (cause) {
          // 课节仍在教务返回中，即使本次拿到的时间不足以更新日程。
          sync.seen.add(externalId)
          incomplete = true
          // 换算不出来 = **这一条整条不写库**（绝不建「无时间的日程」顶替），
          // 但必须留下失败条目：静默跳过是铁律禁止的。
          await this.recordFailure(
            runId,
            redact,
            failureOf(cause, { source: 'fudan_course', itemRef: course.courseName }),
          )
          continue
        }

        writes.push(fields)
        const first = formatBusinessStamp(this.deps.tz, fields.startAt)
        const weeks = [...new Set(activity.weeks)].sort((a, b) => a - b).join('、')
        entries.push({
          id: externalId,
          detail: `${first} 起，周${activity.weekday}第 ${activity.startUnit}–${activity.endUnit} 节，共 ${fields.durationMin} 分钟，第 ${weeks} 周${fields.location ? `，${[...activity.rooms].sort().join(' / ')}` : ''}`,
        })
      }
      const before = prior.get(course.lessonId)
      entries.sort((a, b) => a.id.localeCompare(b.id))
      const candidate: SchoolCandidate = {
        entry: {
          id: course.lessonId,
          kind: 'course',
          title: course.courseName,
          detail: entries.map((entry) => entry.detail).join('；'),
          references: entries.map((entry) => entry.id),
        },
        events: writes,
      }
      if (entries.length) candidates.push(candidate)
      if (incomplete && before) {
        snapshot.push(before)
        continue
      }
      if (entries.length) snapshot.push(snapshotCandidate(candidate, before))
    }
    return snapshot
  }

  /**
   * 逐个考试落库。
   *
   * 与课程不同，这里不需要换算：`FudanExam.startAt` / `durationMin` 已经是
   * 解析器算好的绝对时刻（`parse/exam.ts` 里解析不出来就抛错，不硬编码默认时刻）。
   */
  private async ingestExams(
    userId: string,
    exams: readonly FudanExam[],
    semester: FudanSemester,
    previous: readonly SchoolSnapshotEntry[],
    candidates: SchoolCandidate[],
  ): Promise<SchoolSnapshotEntry[]> {
    const prior = new Map(
      previous
        .filter((item) => item.kind === 'exam' || item.kind === 'unscheduled')
        .map((item) => [item.id, item.references[0]]),
    )
    const legacyKeys = exams.map(({ title, startAt }) =>
      examExternalId(semester.id, { title, startAt }),
    )
    const counts = new Map<string, number>()
    for (const key of legacyKeys) counts.set(key, (counts.get(key) ?? 0) + 1)
    const claimed = new Set(prior.values())
    const unclaimed = legacyKeys.filter(
      (key, i) => counts.get(key) === 1 && !claimed.has(key) && !prior.get(exams[i]!.lessonId),
    )
    const legacy = new Set(
      unclaimed.length
        ? (
            await this.db
              .select({ id: events.externalId })
              .from(events)
              .where(
                and(
                  eq(events.userId, userId),
                  eq(events.source, 'fudan'),
                  inArray(events.externalId, unclaimed),
                ),
              )
          ).map(({ id }) => id)
        : [],
    )
    const snapshot: SchoolSnapshotEntry[] = []
    for (const [index, exam] of exams.entries()) {
      const legacyKey = legacyKeys[index]!
      const fields: EventFields = {
        type: 'exam',
        title: exam.title,
        description: examDescription(exam),
        location: exam.location,
        startAt: exam.startAt,
        durationMin: exam.durationMin,
        // 考试不重复：它是一次性的绝对时刻，没有「第几周」这回事
        rrule: null,
        externalId:
          prior.get(exam.lessonId) ??
          (legacy.has(legacyKey) ? legacyKey : examExternalId(semester.id, exam)),
        source: 'fudan_exam',
      }
      const start = formatBusinessStamp(this.deps.tz, fields.startAt)
      const end = formatBusinessStamp(
        this.deps.tz,
        new Date(fields.startAt.getTime() + fields.durationMin * 60_000),
      )
      const candidate: SchoolCandidate = {
        entry: {
          id: exam.lessonId,
          kind: 'exam',
          title: exam.title,
          detail: `${start} 至 ${start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end}${fields.location ? `，${fields.location}` : ''}`,
          references: [fields.externalId],
        },
        events: [fields],
      }
      candidates.push(candidate)
      snapshot.push(snapshotCandidate(candidate))
    }
    return snapshot
  }

  /**
   * 把「有考试时间、但不足以建成日程」的条目写成失败条目。
   *
   * 明确的论文走待办。这里保留缺少起止时间的定时考试问题。
   */
  private async recordUnscheduledExams(
    runId: string,
    items: readonly FudanUnscheduledExam[],
    redact: Redactor,
  ): Promise<void> {
    for (const item of items) {
      await this.recordFailure(runId, redact, {
        source: 'fudan_exam',
        stage: 'validate',
        message: item.reason,
        itemRef: item.courseName,
        expected: '考试的开始时间与结束时间都给',
        actual: item.actual,
      })
    }
  }

  /**
   * 落一条 + 处理三种「没落地」的情形。
   *
   * `seen` 在**写库之前**就加进去：`missingFromSource` 的语义是「教务侧看不到了」，
   * 而这一条我们**看到了**（只是因为你改过 / 删过而没有覆盖）—— 那不是「不可见」。
   */
  private async applyEvent(
    userId: string,
    runId: string,
    fields: EventFields,
    writtenKey: 'courseEvents' | 'examEvents',
    { seen, previous }: EventSyncState,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<void> {
    const current = seen.has(fields.externalId) ? undefined : previous.get(fields.externalId)
    seen.add(fields.externalId)
    if (
      current &&
      current.type === fields.type &&
      current.title === fields.title &&
      (fields.preserveDescription || current.description === fields.description) &&
      current.location === fields.location &&
      current.startAt?.getTime() === fields.startAt.getTime() &&
      current.durationMin === fields.durationMin &&
      current.rrule === fields.rrule &&
      current.tzid === FUDAN_TZID &&
      !current.isAllDay &&
      !current.isImportant
    )
      return

    const result = await this.upsertEvent(userId, runId, fields)

    switch (result.kind) {
      case 'written':
        stats[writtenKey] += 1
        return

      case 'conflict':
        // 用户改过 → 不覆盖，但**必须让人看见**「教务侧的新版本没有进来」
        stats['conflicts'] += 1
        await this.recordFailure(runId, redact, {
          source: fields.source,
          stage: 'validate',
          message:
            `「${fields.title}」在教务侧的数据与库里不一致，但这条日程**被你改过** —— ` +
            `按规则不覆盖你的改动，这次同步没有把它更新进来。` +
            `（要让抓取重新接管这条记录，需要先撤销你的修改。）`,
          itemRef: fields.title,
          expected: '抓取更新这条日程',
          actual: `events.id=${result.id}，user_modified=true`,
        })
        return

      case 'skippedDeleted':
        stats['skippedDeleted'] += 1
        return

      case 'unexplained':
        // 既没被改过、也没被删过，ON CONFLICT 却不更新 —— 说明
        // 「唯一索引挡下了什么」与这里的判断对不上，是**没预料到的状态**。
        // 不编一个说法糊过去：直接抛，让它变成一次显式的整轮失败。
        throw new Error(
          `日程 upsert 没有落地，但库里那条既不是 user_modified 也不是已删除` +
            `（events.id=${result.id}，external_id=${fields.externalId}）。` +
            `这是本服务端没预料到的状态，需要查。`,
        )
    }
  }

  /**
   * 按 `uq_events_external (user_id, source, external_id)` 做 upsert。
   *
   * ## 为什么是 upsert 而不是「先查后插」
   *
   * 定时抓取与手动同步可能同时到达，先查后插之间有竞态窗口（schema 里那条唯一索引
   * 的注释专门写了这件事）。所以冲突判定交给**数据库的唯一索引**：
   * 插入撞上就改成更新，一条语句完成。
   *
   * ## 两条不覆盖的守卫写在 `DO UPDATE ... WHERE` 里
   *
   * ```sql
   * on conflict (user_id, source, external_id) where external_id is not null
   *   do update set … where user_modified = false and deleted_at is null
   * ```
   *
   * 守卫放在 SQL 里而不是「先读出来判断一下」：后者会把「判断」与「写入」拆成
   * 两条语句，中间又出现竞态（用户刚好在那一刻改了这条记录）。
   *
   * 守卫没过时 `RETURNING` 返回 0 行 —— 那时再读一次**只是为了让失败条目说清楚
   * 是哪一种情形**（改过 / 删过），不改变已经发生的事实。
   */
  private async upsertEvent(
    userId: string,
    runId: string,
    fields: EventFields,
  ): Promise<Exclude<UpsertResult, { kind: 'unchanged' }>> {
    const write = schoolEventWrite(this.db, userId, fields)

    const [row] = await writeForRunningJob(this.db, runId, write)
    if (row !== undefined) return { kind: 'written', id: row.id }

    // 0 行 = `DO UPDATE` 的守卫没过。读一次判断是哪种情形（**不猜**）。
    const existing = await this.db
      .select({
        id: events.id,
        userModified: events.userModified,
        deletedAt: events.deletedAt,
      })
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          eq(events.source, 'fudan'),
          eq(events.externalId, fields.externalId),
        ),
      )
      .limit(1)

    const found = existing[0]
    if (found === undefined) return { kind: 'unexplained', id: '（查不到）' }
    if (found.deletedAt !== null) return { kind: 'skippedDeleted' }
    if (found.userModified) return { kind: 'conflict', id: found.id }
    return { kind: 'unexplained', id: found.id }
  }

  /**
   * 把「教务侧已经看不到」的记录标出来 —— **标记，不删除**。
   *
   * 为什么是标记：教务可能只是没显示（学期切换、页面分页、数据延迟），
   * 不代表这门课取消了。删掉就再也说不清「它为什么没了」。
   *
   * ## 只处理**本次抓取的学期**
   *
   * `external_id` 的第一段是学期 id，这里只动属于当前学期的那一批。
   * 不加这个限定的话，每次同步都会把**以往所有学期**的课全标成「已不可见」——
   * 那不是数据问题，是噪音，而噪音会把真正的「已不可见」淹没。
   *
   * ## 只动 `missing_from_source = false` 的行
   *
   * 已经标过的行不再重复写：每次同步都 UPDATE 一遍会让 `updated_at` 一直变，
   * 客户端的乐观更新基线随之失效（表现为莫名其妙的 409）。
   *
   * 用户改过的记录**照标**：它确实从教务侧消失了，`userModified` 只说明
   * 「内容别覆盖」，不说明「这条还在教务侧」。
   *
   * @returns 本次新标记的条数
   */
  private async markMissingFromSource(
    userId: string,
    runId: string,
    semesterId: string,
    seen: ReadonlySet<string>,
    coursesComplete: boolean,
    examsComplete: boolean,
  ): Promise<number> {
    if (!coursesComplete && !examsComplete) return 0
    const rows = await this.db
      .select({ id: events.id, externalId: events.externalId })
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          eq(events.source, 'fudan'),
          isNull(events.deletedAt),
          eq(events.missingFromSource, false),
        ),
      )

    const prefix = semesterScopePrefix(semesterId)
    const stale = rows
      .filter(
        (row) =>
          // `external_id` 为空说明这条抓取来的记录连标识都没有 —— 认不出它属于
          // 哪个学期，就不动它（宁可漏标，不误标）
          row.externalId !== null &&
          ((coursesComplete && row.externalId.startsWith(`${prefix}course|`)) ||
            (examsComplete && row.externalId.startsWith(`${prefix}exam|`))) &&
          !seen.has(row.externalId),
      )
      .map((row) => row.id)

    if (stale.length === 0) return 0

    const write = this.db
      .update(events)
      .set({ missingFromSource: true })
      .where(and(eq(events.userId, userId), inArray(events.id, stale)))
      .returning({ id: events.id })

    return (await writeForRunningJob(this.db, runId, write)).length
  }

  // ───────────────────────────────────────────────────────────────────────────
  // eLearning（Canvas）：作业 → 待办
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 把 eLearning 的作业同步成待办。
   *
   * ## 为什么和课表放在同一次运行里
   *
   * 不新加一种 job kind（那要**同时改 `contracts` 的 `JOB_KINDS` 与数据库 CHECK**），
   * 两边的失败又都能各自记成失败条目（`FAILURE_SOURCES` 里早有 `fudan_elearning`）。
   *
   * ## 「当前学期」怎么认（决策 D4：**不能写死**）
   *
   * 判据是**日期区间相交**：教务那边给出当前学期的起止日（`semester.startDate/endDate`），
   * eLearning 那边的学期自带起止时间，两者相交即命中。
   * 不按名字匹配 —— Canvas 写「第一学期」、教务写「1学期」，措辞不同且随时可能再改。
   * 学期换了、两边措辞都变了，这个判据照样成立。
   *
   * @returns 新标记为「eLearning 侧已不可见」的待办条数
   */
  private async syncElearning(
    userId: string,
    runId: string,
    payload: { username: string; password: string },
    semester: Pick<FudanSemester, 'name' | 'startDate' | 'endDate'>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<ElearningSyncResult> {
    let result: ElearningFetchResult
    let school: { session: FudanSession; scrub: (text: string) => string } | undefined
    try {
      const range = { startDate: semester.startDate, endDate: semester.endDate }
      if (this.deps.elearningFetch) {
        result = await this.deps.elearningFetch({ ...payload, semester: range })
      } else {
        const scrubCredentials = schoolRedactor(this.deps, payload)
        redact = (text) => (text === null ? null : scrubCredentials(text))
        const session = await (this.deps.elearningAuthenticate ?? authenticate)({
          ...payload,
          target: ELEARNING_TARGET,
        })
        const scrub = schoolRedactor(this.deps, payload, session)
        school = { session, scrub }
        redact = (text) => (text === null ? null : scrub(text))
        result = await fetchWithElearningSession(session, range)
      }
    } catch (cause) {
      // eLearning 一侧挂掉**不拖累**刚抓到的课表与考试：记一条失败条目，
      // 整轮由 `JobsService.finish` 的规则 4 降级成 `partial`
      await this.recordFailure(
        runId,
        redact,
        failureOf(cause, { source: 'fudan_elearning', itemRef: null }),
      )
      return { status: 'failed' }
    }

    // 网络请求可能在租约被回收后才返回，此时不能开始将结果写入待办。
    if ((await this.jobs.readSyncRun(userId, runId))?.status !== 'running') {
      return { status: 'failed' }
    }
    stats['elearningCourses'] = result.courses.length
    stats['elearningAssignments'] = result.assignments.length

    if (result.term === null) {
      // 教务说现在是这个学期，eLearning 里却没有任何学期与它相交。
      // 学期刚开头时 eLearning 可能还没建课（正常），也可能两边对不上（要看一眼）——
      // 所以**报出来，但把两种可能都写在文案里**，并把 eLearning 实际有哪些学期交出去。
      await this.recordFailure(runId, redact, {
        source: 'fudan_elearning',
        stage: 'validate',
        message:
          `eLearning 里没有任何学期与教务当前学期（${semester.name} ` +
          `${semester.startDate} ~ ${semester.endDate}）相交，这一轮没有同步任何作业。` +
          `学期刚开头时 eLearning 还没建课是正常的；如果学期已经过半还是这样，多半是两边对不上。`,
        itemRef: semester.name,
        expected: '至少一个与当前学期相交的 eLearning 学期',
        actual:
          result.availableTerms.length === 0
            ? '（eLearning 里一个带起止时间的学期都没有）'
            : result.availableTerms
                .map((term) => `${term.id} ${term.name} ${formatTermRange(term)}`)
                .join('；'),
      })
      return { status: 'failed' }
    }

    const seen = new Set<string>()
    try {
      const termId = result.term.id
      const nonBlockingFailureIds = await this.ingestTasks(
        userId,
        runId,
        'elearning',
        elearningScopePrefix(termId),
        result.assignments.map((assignment) => ({
          source: 'elearning',
          // 标题只显示课程名，带班号的完整课程名保留在说明里。
          title: `${assignment.courseShortName} · ${assignment.title}`,
          description: assignmentDescription(this.deps.tz, assignment),
          deadline: assignment.deadline,
          completed: assignment.completed,
          externalId: elearningExternalId(termId, assignment.courseId, assignment.id),
        })),
        seen,
        stats,
        redact,
      )
      const { AgentAutomationSources } = await import('./agent/automationSources.js')
      const failures = await new AgentAutomationSources(this.deps).sync(userId, school, runId)
      if ((await this.jobs.readSyncRun(userId, runId))?.status !== 'running') {
        return { status: 'failed' }
      }
      for (const failure of failures) {
        const recorded = await this.recordFailure(runId, redact, failure)
        nonBlockingFailureIds.push(recorded.id)
      }
      if ((await this.jobs.countFailures(runId, 'fudan_elearning', nonBlockingFailureIds)) > 0) {
        return { status: 'failed' }
      }

      const { AgentCourseAutomations } = await import('./agent/courseAutomations.js')
      const { statements } = await new AgentCourseAutomations(this.deps).prepareRecord(
        userId,
        result.term.id,
        result.courses,
        result.assignments,
      )
      const stale = await this.findMissingTaskIds(
        userId,
        'elearning',
        elearningScopePrefix(result.term.id),
        seen,
      )
      if (stale.length > 0) {
        statements.push(sql`
          update ${tasks} set missing_from_source = true
          where ${and(eq(tasks.userId, userId), inArray(tasks.id, stale))}
        `)
      }
      return {
        status: 'success',
        userId,
        statements,
        markedMissing: stale.length,
        nonBlockingFailureIds,
      }
    } catch (cause) {
      if (cause instanceof RunningJobEnded) throw cause
      await this.recordFailure(
        runId,
        redact,
        failureOf(cause, { source: 'fudan_elearning', itemRef: '作业落库与清单核验' }),
      )
      return { status: 'failed' }
    }
  }

  /** 逐条作业落库。一条坏数据不中断其余（与课程那边同一套取舍） */
  private async ingestTasks(
    userId: string,
    runId: string,
    source: TaskFields['source'],
    prefix: string,
    entries: readonly TaskFields[],
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<string[]> {
    if (entries.length === 0) return []
    // 先批量比对，只让变动项进入有并发保护的 upsert，避免刷新既有编辑版本。
    const existing = await this.db
      .select({
        externalId: tasks.externalId,
        title: tasks.title,
        description: tasks.description,
        deadline: tasks.deadline,
        status: tasks.status,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, userId),
          eq(tasks.source, source),
          isNull(tasks.deletedAt),
          eq(tasks.userModified, false),
          eq(tasks.missingFromSource, false),
          sql`starts_with(${tasks.externalId}, ${prefix})`,
        ),
      )
    const byExternalId = new Map(existing.map((task) => [task.externalId, task]))
    const conflictIds: string[] = []

    for (const fields of entries) {
      const current = seen.has(fields.externalId) ? undefined : byExternalId.get(fields.externalId)
      if (
        current &&
        current.title === fields.title &&
        current.description === fields.description &&
        current.deadline?.getTime() === fields.deadline?.getTime() &&
        (source === 'fudan' || current.status === (fields.completed ? 'done' : 'todo'))
      ) {
        seen.add(fields.externalId)
        continue
      }
      const conflictId = await this.applyTask(userId, runId, fields, seen, stats, redact)
      if (conflictId) conflictIds.push(conflictId)
    }
    return conflictIds
  }

  /**
   * 落一条待办 + 处理三种「没落地」的情形（与 `applyEvent` 同一套语义）。
   *
   * `seen` 在**写库之前**就加进去：`missingFromSource` 的语义是「来源侧看不到了」，
   * 而这一条我们**看到了**（只是因为你改过 / 删过而没有覆盖）—— 那不是「不可见」。
   */
  private async applyTask(
    userId: string,
    runId: string,
    fields: TaskFields,
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<string | undefined> {
    seen.add(fields.externalId)

    const result = await this.upsertTask(userId, runId, fields)

    switch (result.kind) {
      case 'unchanged':
        return

      case 'written':
        stats['taskRows'] += 1
        return

      case 'conflict': {
        stats['conflicts'] += 1
        const isPaper = fields.source === 'fudan'
        const conflict = await this.recordFailure(runId, redact, {
          source: isPaper ? 'fudan_exam' : 'fudan_elearning',
          stage: 'validate',
          message:
            `「${fields.title}」在${isPaper ? '教务' : ' eLearning '}侧的状态与库里不一致（例如你手动改过状态或截止时间），` +
            `但这条待办**被你改过** —— 按规则不覆盖你的改动，这次同步没有把它更新进来。`,
          itemRef: fields.title,
          expected: '抓取更新这条待办',
          actual: `tasks.id=${result.id}，user_modified=true`,
        })
        return conflict.id
      }

      case 'skippedDeleted':
        stats['skippedDeleted'] += 1
        return

      case 'unexplained':
        throw new Error(
          `待办 upsert 没有落地，但库里那条既不是 user_modified 也不是已删除` +
            `（tasks.id=${result.id}，external_id=${fields.externalId}）。` +
            `这是本服务端没预料到的状态，需要查。`,
        )
    }
  }

  /** 按 `uq_tasks_external (user_id, source, external_id)` 做 upsert，守卫与事件那边一致 */
  private async upsertTask(
    userId: string,
    runId: string,
    fields: TaskFields,
  ): Promise<UpsertResult> {
    const write = schoolTaskWrite(this.db, userId, fields)

    const [row] = await writeForRunningJob(this.db, runId, write)
    if (row !== undefined) return { kind: 'written', id: row.id }

    const existing = await this.db
      .select({
        id: tasks.id,
        userModified: tasks.userModified,
        deletedAt: tasks.deletedAt,
        title: tasks.title,
        description: tasks.description,
        deadline: tasks.deadline,
        missingFromSource: tasks.missingFromSource,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, userId),
          eq(tasks.source, fields.source),
          eq(tasks.externalId, fields.externalId),
        ),
      )
      .limit(1)

    const found = existing[0]
    if (found === undefined) return { kind: 'unexplained', id: '（查不到）' }
    if (found.deletedAt !== null) return { kind: 'skippedDeleted' }
    if (!found.userModified) return { kind: 'unexplained', id: found.id }
    if (fields.source === 'fudan') {
      if (found.missingFromSource) {
        const restore = this.db
          .update(tasks)
          .set({ missingFromSource: false })
          .where(and(eq(tasks.userId, userId), eq(tasks.id, found.id), isNull(tasks.deletedAt)))
        await writeForRunningJob(this.db, runId, restore)
      }
      const samePaper =
        found.title === fields.title &&
        found.description === fields.description &&
        found.deadline?.getTime() === fields.deadline?.getTime()
      if (samePaper)
        return found.missingFromSource ? { kind: 'written', id: found.id } : { kind: 'unchanged' }
    }
    return { kind: 'conflict', id: found.id }
  }

  /**
   * 找出「来源侧已经看不到」的待办。调用方在对应来源完整抓取后写回标记。
   *
   * 只动**本次学期**且来源一致的记录。
   * 理由与 `markMissingFromSource` 逐条相同。
   */
  private async findMissingTaskIds(
    userId: string,
    source: TaskFields['source'],
    prefix: string,
    seen: ReadonlySet<string>,
  ): Promise<string[]> {
    const rows = await this.db
      .select({ id: tasks.id, externalId: tasks.externalId })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, userId),
          eq(tasks.source, source),
          isNull(tasks.deletedAt),
          eq(tasks.missingFromSource, false),
        ),
      )

    return rows
      .filter(
        (row) =>
          row.externalId !== null && row.externalId.startsWith(prefix) && !seen.has(row.externalId),
      )
      .map((row) => row.id)
  }
}
