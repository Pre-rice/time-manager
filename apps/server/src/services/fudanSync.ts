import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import {
  FUDAN_TZID,
  FudanError,
  FudanValidationError,
  buildRecurrence,
  scheduleActivity,
  type FudanCourse,
  type FudanCourseActivity,
  type FudanExam,
  type FudanPeriod,
  type FudanSemester,
  type FudanUnscheduledExam,
} from '@tm/shared/fudan'
import { fetchFudanData, type FudanFetchResult } from '@tm/shared/fudan/fetch'
import type { ElearningAssignment, ElearningTerm } from '@tm/shared/elearning'
import type { BusinessTimeZone } from '@tm/shared'
import { fetchElearningData } from '@tm/shared/elearning/fetch'
import type { FailureSource, FailureStage, JobRun } from '@tm/shared/contracts'
import type { Database } from '../db/client.js'
import { events, tasks } from '../db/schema.js'
import { CredentialsService } from './credentials.js'
import { JobsService, type RunStats } from './jobs.js'
import { SemestersService } from './semesters.js'
import type { AppDeps, ElearningFetchFn, FudanFetchFn } from '../types.js'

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
 * 2. **不许静默失败。** 整轮失败、单条失败、用户改过不覆盖、用户删过不复活 ——
 *    四种都写 `ingest_failures`，再由 `JobsService.finish` 把 `success`
 *    强制降级成 `partial`（规则 4）。**没有一种情况会报告成功而数据没落地。**
 * 3. **周次不连续时一次都不能少。** 周次 → RRULE 全部交给 `buildRecurrence`；
 *    这里**不做任何连续性判断**（旧项目就是在那一步把后续周次整段丢掉的）。
 *
 * ── 凭据绝不外流 ─────────────────────────────────────────────────────────
 *
 * `getFudanPayload()` 的返回值只用于两件事：传给 `fetchFudanData`、构造**脱敏器**。
 * 凡是可能写进 `ingest_failures`（会被 `/sync/status` 原样返回给客户端）或日志的
 * 字符串，**一律先过脱敏器** —— 为什么这不是「小心一点就行」，见 `createRedactor`。
 */

/** 隐去凭据后的占位文本。用中文全角方括号，避免与正常内容混淆 */
const REDACTED = '［已隐去］'

/**
 * `external_id` 的分段分隔符。
 *
 * 格式（第一条分段固定是**学期 id**）：
 *   - 课程：`<学期 id>|course|<lessonId>|<星期几>-<起始节>-<结束节>`
 *   - 考试：`<学期 id>|exam|<考试名>|<开始时刻 ISO>`
 */
const EXTERNAL_ID_SEP = '|'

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
// 脱敏
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 造一个「把凭据从字符串里抠掉」的函数。
 *
 * ## 为什么必须有它，而不是「写日志的时候注意一点」
 *
 * 1. `FudanAuthError` 失败时会把 `itemRef` 设成**学号**（`auth.ts` 里就是这么写的），
 *    而这个字段会被原样写进 `ingest_failures.item_ref`；
 * 2. CAS 登录被拒时，服务端返回的是**把刚提交的表单原样回显的登录页**，
 *    那里面有 `<input name="username" value="…">`，`FudanAuthError.actual`
 *    存的正是这段原文；
 * 3. 而 `ingest_failures` 会被 `/sync/status` **原样返回给客户端**。
 *
 * 三条连起来 = 「密码只进不出」这条纪律会被一次登录失败直接越过。
 * 所以脱敏放在**写库之前**这一处，而不是指望每个报错点自己记得。
 *
 * ⚠️ 代价如实说明：口令很短时（极端如 1 个字符），消息里同名的字符会被一并隐去，
 * 让报错变得难读。这是刻意的取舍 —— **宁可难看，不可泄露**。
 *
 * @param secrets 明文凭据。空串会被忽略（`replace` 空串会把每个字符之间都插入占位符）
 */
export function createRedactor(secrets: readonly string[]): (text: string | null) => string | null {
  const real = secrets.filter((secret) => secret.length > 0)
  return (text: string | null): string | null => {
    if (text === null) return null
    let out = text
    for (const secret of real) out = out.split(secret).join(REDACTED)
    return out
  }
}

/** 脱敏器的形状（写成别名是为了在方法签名里读起来清楚） */
type Redactor = (text: string | null) => string | null

/** 一条待写入的失败条目（还没脱敏、还没截断） */
interface PendingFailure {
  source: FailureSource
  stage: FailureStage
  message: string
  itemRef: string | null
  expected: string | null
  actual: string | null
}

/**
 * 把一个抛出来的异常翻译成失败条目。
 *
 * - `FudanError` 自带 `stage` / `source` / `actual` / `expected`（`errors.ts` 里
 *   那张表定死了「哪种错误对应哪个 stage」），照抄即可 —— 这里**不重新判断**
 *   它属于哪一类，判断权在抛错的那一层。
 * - 其余错误（写库失败、代码 bug）落到 `stage: 'validate'`。
 *   ⚠️ 这是**将就**：`FAILURE_STAGES` 是一个已冻结的枚举
 *   （`fetch | auth | parse | validate | ai_generate`），里面没有「落库」这一档，
 *   而加一档要同时改契约、数据库 CHECK 与三端 —— 不在服务端这一层的权限内。
 *   所以**真实性质写在 `message` 里**（「写库失败：…」），stage 只当粗分类用。
 */
export function failureOf(
  cause: unknown,
  fallback: { source: FailureSource; itemRef: string | null },
): PendingFailure {
  if (cause instanceof FudanError) {
    return {
      source: cause.source,
      stage: cause.stage,
      message: cause.message,
      // ⚠️ `itemRef` 可能是学号（`FudanAuthError` 就是这么填的）—— 由调用方脱敏
      itemRef: cause.itemRef ?? fallback.itemRef,
      expected: cause.expected,
      actual: cause.actual,
    }
  }

  const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
  return {
    source: fallback.source,
    stage: 'validate',
    message: `处理这条数据时出错（不是解析器报的错，见 actual）：${detail}`,
    itemRef: fallback.itemRef,
    expected: null,
    actual: detail,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数：学期判定与 external_id
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 判定这次抓到的数据属于**哪个学期** —— 「第几周从哪天开始」的唯一依据。
 *
 * 三条规则（都不猜）：
 *   1. 课表页给了 `currentSemesterId` 且能在学期列表里找到 → 用它；
 *   2. 没给，但学期列表里**只有一个**学期 → 用它（此时不存在歧义，谈不上猜）；
 *   3. 其余情况**抛错**。
 *
 * 为什么多个学期时宁可整轮失败也不挑一个：挑错的后果是**整学期的课错位若干周**，
 * 而且错得很像对的（时间看着都合理）。旧项目正是在这一步用
 * `compute_semester_start()` **估算**学期起始日，成为事故源头
 * （见 `docs/架构复核.md`）。宁可这一轮什么都没抓到、并且明确告诉用户。
 *
 * @throws {FudanValidationError} 学期列表为空 / 当前学期 id 对不上 / 有多个学期却没说哪个是当前
 */
export function resolveSemester(fetched: FudanFetchResult): FudanSemester {
  const { semesters, currentSemesterId } = fetched

  if (semesters.length === 0) {
    throw new FudanValidationError(
      '抓取结果里一个学期都没有 —— 没有学期起始日就无法把「第几周」换算成日期，' +
        '不估算一个日期顶替（旧项目估错过，整学期的课都会错位）。',
      { expected: '至少一个学期（含 startDate）', actual: '（空）', source: 'fudan_course' },
    )
  }

  if (currentSemesterId !== null) {
    const matched = semesters.find((semester) => semester.id === currentSemesterId)
    if (matched !== undefined) return matched

    throw new FudanValidationError(
      `课表页给出的当前学期 id（${currentSemesterId}）不在学期列表里。` +
        `列表里是：${semesters.map((s) => s.id).join('、')}。` +
        `对不上说明教务的页面结构变了 —— 不替它挑一个学期。`,
      {
        expected: `学期列表含 ${currentSemesterId}`,
        actual: semesters.map((s) => s.id).join('、'),
        source: 'fudan_course',
      },
    )
  }

  const only = semesters[0]
  if (semesters.length === 1 && only !== undefined) return only

  throw new FudanValidationError(
    `课表页没有给出「当前学期」，而学期列表里有 ${semesters.length} 个学期 —— ` +
      `挑一个来用就是猜，猜错的后果是**整学期的课错位若干周**且看起来很正常。` +
      `所以这里整轮失败：需要教务页恢复 currentSemesterId，或由人指定学期。`,
    {
      expected: '课表页里有 currentSemesterId，或学期列表只有一个学期',
      actual: `currentSemesterId=null，学期数=${semesters.length}`,
      source: 'fudan_course',
    },
  )
}

/**
 * 一个上课时间槽的 `external_id`。
 *
 * 为什么这么拼（见 `docs/数据一致性与任务可靠性设计.md` §5.2 的方案与 D10 的原则）：
 *   - **教务侧 id 优先**：`lessonId` 是教务给的课程标识，不用标题反推；
 *   - **必须含学期**：不含的话「高等数学 A」在下一学期会**覆盖**这一学期那条
 *     （旧项目正是踩了这个坑，只能把学期名塞进备注兜着）；
 *   - **必须含时间槽**：一门课的每个时间槽是一条 `events` 行（周次用 RRULE 表达），
 *     不含时间槽的话同一门课的几个时段会互相覆盖。
 *   - **必须含周次**（2026-09-18 新增第 5 段）：真实数据里**同一门课、同一时间槽、
 *     周次不同**是多条不同的 activity（思想道德与法治在周二 11-13 节有三条，
 *     周次分别是单周、4/8/12/15、6/9/13）。不含周次的话它们会互相覆盖 ——
 *     那正是「丢数据」。判据见 `docs/复旦教务抓取设计.md` D4。
 */
export function courseActivityExternalId(
  semesterId: string,
  activity: Pick<FudanCourseActivity, 'lessonId' | 'weekday' | 'startUnit' | 'endUnit' | 'weeks'>,
): string {
  const weeks = [...new Set(activity.weeks)].sort((a, b) => a - b).join(',')
  return [
    semesterId,
    'course',
    activity.lessonId,
    `${activity.weekday}-${activity.startUnit}-${activity.endUnit}`,
    weeks,
  ].join(EXTERNAL_ID_SEP)
}

/**
 * 一场考试的 `external_id`。
 *
 * ⚠️ **教务侧没有给出考试 id**（`FudanExam` 里没有这个字段，旧项目当年也只能按
 * 标题 + 时间匹配）。所以只能走「业务字段拼哈希」那条路，这里选的是
 * **学期 + 考试名 + 开始时刻**。
 *
 * 为什么不只用「学期 + 考试名」：同一学期同名考试是存在的（分班考、多个考场），
 * 只按名字做键会让它们**互相覆盖** —— 那是**丢数据**，比多一条记录严重得多。
 *
 * 代价如实说明：**考试改期会留下一条被标 `missingFromSource` 的旧记录**，
 * 同时出现一条新记录。这是「不丢数据」换来的代价，而且它是**可见的**
 * （同步后会看到「教务侧已不可见」的提示），不是静默的。
 */
export function examExternalId(
  semesterId: string,
  exam: Pick<FudanExam, 'title' | 'startAt'>,
): string {
  return [semesterId, 'exam', exam.title, exam.startAt.toISOString()].join(EXTERNAL_ID_SEP)
}

/** 某个学期的 `external_id` 前缀 —— 用于把「教务侧已不可见」的判定**限定在本次抓取的范围内** */
export function semesterScopePrefix(semesterId: string): string {
  return `${semesterId}${EXTERNAL_ID_SEP}`
}

/**
 * 一条 eLearning 作业的 `external_id`。
 *
 * 格式：`elearning|<Canvas 学期 id>|<课程 id>|<作业 id>`
 *
 * 为什么带学期：`missingFromSource` 的判定要**限定在本次学期**内
 * （否则每次同步都会把以往学期的作业全标成「已不可见」）。
 * 为什么用 Canvas 的两个 id 而不是标题：标题会改，改一次就变成「删一条 + 加一条」。
 */
export function elearningExternalId(
  termId: string,
  courseId: string,
  assignmentId: string,
): string {
  return ['elearning', termId, courseId, assignmentId].join(EXTERNAL_ID_SEP)
}

/** 某个 eLearning 学期的 `external_id` 前缀 */
export function elearningScopePrefix(termId: string): string {
  return `elearning${EXTERNAL_ID_SEP}${termId}${EXTERNAL_ID_SEP}`
}

// ─────────────────────────────────────────────────────────────────────────────
// 落库
// ─────────────────────────────────────────────────────────────────────────────

/** 一条待落库的日程（课程时间槽或考试）—— 抓取侧的字段，与库列一一对应 */
interface EventFields {
  type: 'class' | 'exam'
  title: string
  description: string | null
  location: string | null
  startAt: Date
  durationMin: number
  rrule: string | null
  externalId: string
  /** 失败条目里用（`ingest_failures.source`） */
  source: FailureSource
}

/**
 * 一条待落库的待办（eLearning 作业）—— 抓取侧的字段，与 `tasks` 的列对应。
 *
 * 与 `EventFields` 分开写而不是挤成一个联合类型：日程有 `startAt/duration/rrule`，
 * 待办有 `deadline/completed`，两边的守卫与失败文案也不一样。
 * 硬凑成一个类型只会让每个字段都变成「有时有、有时没有」。
 */
interface TaskFields {
  title: string
  description: string | null
  deadline: Date | null
  /** 是否已完成（写进 `tasks.status`：完成是 `done`，否则 `todo`） */
  completed: boolean
  externalId: string
}

/**
 * upsert 的结果。
 *
 * `conflict` / `skippedDeleted` 是**行为决策**而不是异常：用户改过的不覆盖、
 * 用户删过的不复活（`docs/数据一致性与任务可靠性设计.md` §5.3）。
 * 两者都必须留下可看见的记录，不能静默跳过。
 */
type UpsertResult =
  | { kind: 'written'; id: string }
  | { kind: 'conflict'; id: string }
  | { kind: 'skippedDeleted'; id: string }
  | { kind: 'unexplained'; id: string }

export class FudanSyncService {
  private readonly jobs: JobsService
  private readonly credentials: CredentialsService
  private readonly fetchFn: FudanFetchFn
  private readonly elearningFetch: ElearningFetchFn

  constructor(
    private readonly deps: AppDeps,
    fetchFn?: FudanFetchFn,
  ) {
    this.jobs = new JobsService(deps)
    this.credentials = new CredentialsService(deps)
    // 注入优先级：显式传参 > 依赖容器 > 真抓取
    this.fetchFn = fetchFn ?? deps.fudanFetch ?? fetchFudanData
    this.elearningFetch = deps.elearningFetch ?? fetchElearningData
  }

  private get db(): Database {
    return this.deps.db
  }

  /**
   * 跑一次完整同步。
   *
   * ⚠️ **本方法不把异常抛给调用方**：它是后台任务，抛出去只会变成一条没人看的日志，
   * 而铁律要求失败**可见**。所有失败路径都落到 `ingest_failures` + `job_runs`，
   * 返回值就是那一次的运行记录（调用方一般是路由，不 await 它）。
   *
   * @param runId 已经抢到租约的那次运行（`POST /sync/fudan` 建好的）
   */
  async run(userId: string, runId: string): Promise<JobRun> {
    const stats = emptyStats()
    /** 拿到明文之前，脱敏是恒等变换 —— 那时本来也没有秘密可脱 */
    let redact: Redactor = (text) => text

    try {
      // ── ① 解密取凭据 ─────────────────────────────────────────────────────
      // 没配过 → null（明确的业务状态）；配了但解不开 → 抛错（不退化成一个假结果）
      const payload = await this.credentials.getFudanPayload(userId)
      if (payload === null) {
        return await this.failRun(runId, stats, redact, {
          source: 'fudan_course',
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

      // ── ② 抓取（认证 + 三个解析器都在 shared 里）──────────────────────────
      // 失败语义是「全成功或抛出」：本函数不做「课表拿到了、考试没拿到就返回半个」，
      // 部分失败由这里显式建模（下面每一条各自记 ingest_failures）。
      const fetched = await this.fetchFn({
        username: payload.username,
        password: payload.password,
      })

      // ── ③ 学期判定（「第几周」的唯一依据）───────────────────────────────
      const semester = resolveSemester(fetched)

      /*
       * 记下这个学期 —— 今天页的「第 N 教学周」就靠它（`GET /api/v1/semester/current`）。
       *
       * 放在**学期判定之后、落库之前**：判不出来（`resolveSemester` 抛错）时就写不到这一步，
       * 界面继续显示「未设置学期起始日」——**宁可空着，不编一个日期**。
       * 而一旦判定出来了，它就是教务给的真实数据，跟后面课表落不落库无关，所以先存。
       */
      await new SemestersService(this.deps).save(userId, {
        externalId: semester.id,
        name: semester.name,
        startDate: semester.startDate,
        endDate: semester.endDate,
        weekCount: semester.weekCount,
      })

      stats['courses'] = fetched.courses.length
      stats['exams'] = fetched.exams.length

      /** 本次抓取**在教务侧看到过**的 external_id —— 「教务侧已不可见」的判定基准 */
      const seen = new Set<string>()

      await this.ingestCourses(
        userId,
        runId,
        fetched.courses,
        semester,
        fetched.periods,
        seen,
        stats,
        redact,
      )
      await this.ingestExams(userId, runId, fetched.exams, semester, seen, stats, redact)
      await this.recordUnscheduledExams(runId, fetched.unscheduledExams, redact)

      // ⚠️ **只有整轮抓取成功之后**才做「教务侧已不可见」的标记。
      // 半途失败时没见过的记录可能只是这次没抓到，不是教务侧消失了 ——
      // 那种情况下标 missing 就是在造一个假的结论。
      stats['markedMissing'] = await this.markMissingFromSource(userId, semester.id, seen)

      // ── ⑤ eLearning：作业 → 待办 ─────────────────────────────────────────
      //
      // 单独一处 try/catch：**eLearning 挂了不该让刚抓到的课表与考试白抓**
      // （否则会变成「教务明明成功了、却一条都没落库」）。失败照旧记成失败条目、
      // 整轮按既有规则降级为 `partial` —— 这正是「部分失败必须显式建模」的用法。
      stats['markedMissing'] += await this.syncElearning(userId, runId, payload, semester, stats, redact)

      stats['failures'] = await this.jobs.countFailures(runId)
      const options: { stats: RunStats; errorSummary?: string } = { stats }
      if (stats['failures'] > 0) {
        options.errorSummary = `本轮有 ${stats['failures']} 条没有落地（详见失败条目）`
      }
      // 报 success，由 `finish` 按规则 4 决定要不要降级成 partial ——
      // 「部分失败不等于成功」这条判断只放在那一处，不在这里重复一遍。
      return await this.jobs.finish(runId, 'success', options)
    } catch (cause) {
      // 走到这里的是**整轮失败**（认证 / 抓取 / 解析 / 学期判定 / 写库）。
      // 单条失败在 ingest 里各自消化掉了，不会冒到这里。
      return await this.failRun(
        runId,
        stats,
        redact,
        failureOf(cause, { source: 'fudan_course', itemRef: null }),
      )
    }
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
  private async recordFailure(
    runId: string,
    redact: Redactor,
    failure: PendingFailure,
  ): Promise<void> {
    await this.jobs.recordFailure(runId, {
      source: failure.source,
      stage: failure.stage,
      message: redact(failure.message) ?? '（无信息）',
      itemRef: redact(failure.itemRef),
      expected: redact(failure.expected),
      actual: redact(failure.actual),
    })
  }

  /**
   * 逐个时间槽落库。
   *
   * 一条失败**不中断其余**：一条坏数据不该让整学期的课都同步不进来。
   * 但它必须留下 `ingest_failures`，并让这次运行降级为 `partial`。
   */
  private async ingestCourses(
    userId: string,
    runId: string,
    courses: readonly FudanCourse[],
    semester: FudanSemester,
    periods: readonly FudanPeriod[],
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<void> {
    for (const course of courses) {
      for (const activity of course.activities) {
        const context =
          `${course.courseName}（周${activity.weekday} 第 ${activity.startUnit}-${activity.endUnit} 节）`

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
            externalId: courseActivityExternalId(semester.id, activity),
            source: 'fudan_course',
          }
        } catch (cause) {
          // 换算不出来 = **这一条整条不写库**（绝不建「无时间的日程」顶替），
          // 但必须留下失败条目：静默跳过是铁律禁止的。
          await this.recordFailure(
            runId,
            redact,
            failureOf(cause, { source: 'fudan_course', itemRef: course.courseName }),
          )
          continue
        }

        await this.applyEvent(userId, runId, fields, 'courseEvents', seen, stats, redact)
      }
    }
  }

  /**
   * 逐个考试落库。
   *
   * 与课程不同，这里不需要换算：`FudanExam.startAt` / `durationMin` 已经是
   * 解析器算好的绝对时刻（`parse/exam.ts` 里解析不出来就抛错，不硬编码默认时刻）。
   */
  private async ingestExams(
    userId: string,
    runId: string,
    exams: readonly FudanExam[],
    semester: FudanSemester,
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<void> {
    for (const exam of exams) {
      const fields: EventFields = {
        type: 'exam',
        title: exam.title,
        description: examDescription(exam),
        location: exam.location,
        startAt: exam.startAt,
        durationMin: exam.durationMin,
        // 考试不重复：它是一次性的绝对时刻，没有「第几周」这回事
        rrule: null,
        externalId: examExternalId(semester.id, exam),
        source: 'fudan_exam',
      }
      await this.applyEvent(userId, runId, fields, 'examEvents', seen, stats, redact)
    }
  }

  /**
   * 把「有考试时间、但不足以建成日程」的条目写成失败条目。
   *
   * 真实数据里确实存在：体育课/慕课只给了 `examEndDate`（论文或作业的提交截止时间），
   * 没给 `examStartDate`。**不替教务编一个开始时刻**（铁律禁止），
   * 但也不能静默丢掉 —— 用户要在「同步状态 → 失败条目」里看得见这件事，
   * 否则「少了一条考试」永远没人发现。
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
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<void> {
    seen.add(fields.externalId)

    const result = await this.upsertEvent(userId, fields)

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
        // 用户删过 → 不复活。旧项目会复活，于是删掉一次就再也删不干净
        stats['skippedDeleted'] += 1
        await this.recordFailure(runId, redact, {
          source: fields.source,
          stage: 'validate',
          message:
            `「${fields.title}」在教务侧还在，但这条日程**已被你删除** —— ` +
            `抓取不把它复活（否则「删掉」这个动作会被下一次同步抹掉）。`,
          itemRef: fields.title,
          expected: '不复活被用户删掉的记录',
          actual: `events.id=${result.id}，deleted_at 非空`,
        })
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
  private async upsertEvent(userId: string, fields: EventFields): Promise<UpsertResult> {
    const rows = await this.db
      .insert(events)
      .values({
        userId,
        type: fields.type,
        title: fields.title,
        description: fields.description,
        location: fields.location,
        isAllDay: false,
        isImportant: false,
        startAt: fields.startAt,
        durationMin: fields.durationMin,
        tzid: FUDAN_TZID,
        rrule: fields.rrule,
        source: 'fudan',
        externalId: fields.externalId,
        userModified: false,
        missingFromSource: false,
      })
      .onConflictDoUpdate({
        // 目标必须是**唯一索引的列**（`uq_events_external`）；它是部分索引，
        // 所以谓词也要写上，否则 Postgres 推断不出用哪个索引。
        target: [events.userId, events.source, events.externalId],
        targetWhere: sql`${events.externalId} is not null`,
        set: {
          type: fields.type,
          title: fields.title,
          description: fields.description,
          location: fields.location,
          isAllDay: false,
          isImportant: false,
          startAt: fields.startAt,
          durationMin: fields.durationMin,
          tzid: FUDAN_TZID,
          rrule: fields.rrule,
          // 教务侧又看到它了 → 撤掉「已不可见」的标记
          missingFromSource: false,
          // 刻意**不写** userModified：守卫已经保证只在它为 false 时才走到这里
          // 刻意**不写** deletedAt：用户删掉的不复活
        },
        setWhere: sql`${events.userModified} = false and ${events.deletedAt} is null`,
      })
      .returning({ id: events.id })

    const row = rows[0]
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
    if (found.deletedAt !== null) return { kind: 'skippedDeleted', id: found.id }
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
    semesterId: string,
    seen: ReadonlySet<string>,
  ): Promise<number> {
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
          row.externalId.startsWith(prefix) &&
          !seen.has(row.externalId),
      )
      .map((row) => row.id)

    if (stale.length === 0) return 0

    const updated = await this.db
      .update(events)
      .set({ missingFromSource: true })
      .where(and(eq(events.userId, userId), inArray(events.id, stale)))
      .returning({ id: events.id })

    return updated.length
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
    semester: FudanSemester,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<number> {
    let result
    try {
      result = await this.elearningFetch({
        username: payload.username,
        password: payload.password,
        semester: { startDate: semester.startDate, endDate: semester.endDate },
      })
    } catch (cause) {
      // eLearning 一侧挂掉**不拖累**刚抓到的课表与考试：记一条失败条目，
      // 整轮由 `JobsService.finish` 的规则 4 降级成 `partial`
      await this.recordFailure(
        runId,
        redact,
        failureOf(cause, { source: 'fudan_elearning', itemRef: null }),
      )
      return 0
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
      return 0
    }

    const seen = new Set<string>()
    await this.ingestAssignments(userId, runId, result.assignments, result.term.id, seen, stats, redact)
    return await this.markMissingTasks(userId, result.term.id, seen)
  }

  /** 逐条作业落库。一条坏数据不中断其余（与课程那边同一套取舍） */
  private async ingestAssignments(
    userId: string,
    runId: string,
    assignments: readonly ElearningAssignment[],
    termId: string,
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<void> {
    for (const assignment of assignments) {
      const fields: TaskFields = {
        // 标题带课程名（决策 D6）：否则多门课都有「Lab 1」时根本分不清是哪一门。
        // 只取课程名、不带教学班号（`CS99901.04`）—— 那是标题里的噪音；
        // 含班号的完整课程名写进描述（见 `assignmentDescription`），信息不丢。
        title: `${assignment.courseShortName} · ${assignment.title}`,
        description: assignmentDescription(this.deps.tz, assignment),
        deadline: assignment.deadline,
        completed: assignment.completed,
        externalId: elearningExternalId(termId, assignment.courseId, assignment.id),
      }
      await this.applyTask(userId, runId, fields, seen, stats, redact)
    }
  }

  /**
   * 落一条待办 + 处理三种「没落地」的情形（与 `applyEvent` 同一套语义）。
   *
   * `seen` 在**写库之前**就加进去：`missingFromSource` 的语义是「eLearning 侧看不到了」，
   * 而这一条我们**看到了**（只是因为你改过 / 删过而没有覆盖）—— 那不是「不可见」。
   */
  private async applyTask(
    userId: string,
    runId: string,
    fields: TaskFields,
    seen: Set<string>,
    stats: Record<StatKey, number>,
    redact: Redactor,
  ): Promise<void> {
    seen.add(fields.externalId)

    const result = await this.upsertTask(userId, fields)

    switch (result.kind) {
      case 'written':
        stats['taskRows'] += 1
        return

      case 'conflict':
        stats['conflicts'] += 1
        await this.recordFailure(runId, redact, {
          source: 'fudan_elearning',
          stage: 'validate',
          message:
            `「${fields.title}」在 eLearning 侧的状态与库里不一致（例如你手动改过状态或截止时间），` +
            `但这条待办**被你改过** —— 按规则不覆盖你的改动，这次同步没有把它更新进来。`,
          itemRef: fields.title,
          expected: '抓取更新这条待办',
          actual: `tasks.id=${result.id}，user_modified=true`,
        })
        return

      case 'skippedDeleted':
        stats['skippedDeleted'] += 1
        await this.recordFailure(runId, redact, {
          source: 'fudan_elearning',
          stage: 'validate',
          message:
            `「${fields.title}」在 eLearning 侧还在，但这条待办**已被你删除** —— ` +
            `抓取不把它复活（否则「删掉」这个动作会被下一次同步抹掉）。`,
          itemRef: fields.title,
          expected: '不复活被用户删掉的记录',
          actual: `tasks.id=${result.id}，deleted_at 非空`,
        })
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
  private async upsertTask(userId: string, fields: TaskFields): Promise<UpsertResult> {
    const rows = await this.db
      .insert(tasks)
      .values({
        userId,
        title: fields.title,
        description: fields.description,
        location: null,
        deadline: fields.deadline,
        isImportant: false,
        status: fields.completed ? 'done' : 'todo',
        source: 'elearning',
        externalId: fields.externalId,
        userModified: false,
        missingFromSource: false,
      })
      .onConflictDoUpdate({
        target: [tasks.userId, tasks.source, tasks.externalId],
        targetWhere: sql`${tasks.externalId} is not null`,
        set: {
          title: fields.title,
          description: fields.description,
          deadline: fields.deadline,
          status: fields.completed ? 'done' : 'todo',
          // eLearning 侧又看到它了 → 撤掉「已不可见」的标记
          missingFromSource: false,
          // 刻意**不写** userModified / deletedAt：守卫已经保证只在没改过、没删过时才走到这里
        },
        setWhere: sql`${tasks.userModified} = false and ${tasks.deletedAt} is null`,
      })
      .returning({ id: tasks.id })

    const row = rows[0]
    if (row !== undefined) return { kind: 'written', id: row.id }

    const existing = await this.db
      .select({ id: tasks.id, userModified: tasks.userModified, deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, userId),
          eq(tasks.source, 'elearning'),
          eq(tasks.externalId, fields.externalId),
        ),
      )
      .limit(1)

    const found = existing[0]
    if (found === undefined) return { kind: 'unexplained', id: '（查不到）' }
    if (found.deletedAt !== null) return { kind: 'skippedDeleted', id: found.id }
    if (found.userModified) return { kind: 'conflict', id: found.id }
    return { kind: 'unexplained', id: found.id }
  }

  /**
   * 把「eLearning 侧已经看不到」的待办标出来 —— 标记，不删除。
   *
   * 只动**本次学期**那一批（`external_id` 前缀里带 term id）：不加限定的话，
   * 每次同步都会把以往所有学期的作业全标成「已不可见」，噪音会把真正的变化淹没。
   * 理由与 `markMissingFromSource` 逐条相同。
   */
  private async markMissingTasks(
    userId: string,
    termId: string,
    seen: ReadonlySet<string>,
  ): Promise<number> {
    const rows = await this.db
      .select({ id: tasks.id, externalId: tasks.externalId })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, userId),
          eq(tasks.source, 'elearning'),
          isNull(tasks.deletedAt),
          eq(tasks.missingFromSource, false),
        ),
      )

    const prefix = elearningScopePrefix(termId)
    const stale = rows
      .filter(
        (row) =>
          row.externalId !== null &&
          row.externalId.startsWith(prefix) &&
          !seen.has(row.externalId),
      )
      .map((row) => row.id)

    if (stale.length === 0) return 0

    const updated = await this.db
      .update(tasks)
      .set({ missingFromSource: true })
      .where(and(eq(tasks.userId, userId), inArray(tasks.id, stale)))
      .returning({ id: tasks.id })

    return updated.length
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 描述文本：教务给了、而 events 没有专门列的信息
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 课程的补充信息（教师、周次原文、学分…）。
 *
 * 为什么写进 `description`：`events` 表里没有「教师 / 学分 / 课程性质」这些列，
 * 而**丢字段是不允许的**（铁律）。description 是唯一能承载它们的地方。
 *
 * 为什么连**周次原文**也存：RRULE 是它的等价表达，但「原文」是将来重新推算的
 * 依据（节次 → 时刻的对照表哪天改了，只有原文还在才能重算）。
 */
function courseDescription(course: FudanCourse, activity: FudanCourseActivity): string | null {
  const lines: string[] = []

  const teachers = activity.teachers.length > 0 ? activity.teachers : course.teachers
  if (teachers.length > 0) lines.push(`教师：${teachers.join('、')}`)

  lines.push(`周次：${activity.weekIndexesRaw}`)

  const meta: string[] = []
  if (course.credits !== null) meta.push(`学分 ${course.credits}`)
  if (course.courseCode !== null) meta.push(`课程代码 ${course.courseCode}`)
  if (course.courseType !== null) meta.push(course.courseType)
  if (meta.length > 0) lines.push(meta.join(' · '))

  return lines.length === 0 ? null : lines.join('\n')
}

/**
 * eLearning 作业的补充信息 —— **只写 `tasks` 表里没有对应列的东西**。
 *
 * 截止时间由 `tasks.deadline` 承担（= `due_at ?? lock_at`），所以这里**不重复它**，
 * 只补两样：
 *   - `unlock_at`（什么时候可以开始交）
 *   - `lock_at`（最后可交时间）—— 仅当它与截止时间**不是同一个时刻**时才有信息量
 *     （数据结构 Lab 2：应交 09-22、最后可交 09-29）
 *
 * 时间按**业务时区**格式化：用户在界面上看到的是北京时间，
 * 而不是 UTC 的 `2026-09-21T15:59:59Z`。
 */
function assignmentDescription(
  tz: BusinessTimeZone,
  assignment: ElearningAssignment,
): string | null {
  // 第一条永远是**含教学班号的完整课程名**：标题里只留了课程名，
  // 班号（`CS99901.04`）与教务那边的 `lessonCode` 是同一个东西，
  // 丢掉它就没法把作业和课表上的那门课对上。
  const lines: string[] = [`课程：${assignment.courseName}`]

  if (assignment.unlockAt !== null) {
    lines.push(`可开始提交：${formatBusinessStamp(tz, assignment.unlockAt)}`)
  }
  if (
    assignment.lockAt !== null &&
    (assignment.deadline === null || assignment.lockAt.getTime() !== assignment.deadline.getTime())
  ) {
    lines.push(`最后可交：${formatBusinessStamp(tz, assignment.lockAt)}`)
  }

  const meta: string[] = []
  if (assignment.submissionTypes.length > 0) meta.push(assignment.submissionTypes.join('/'))
  if (assignment.pointsPossible !== null) meta.push(`满分 ${String(assignment.pointsPossible)}`)
  if (meta.length > 0) lines.push(meta.join(' · '))

  if (assignment.htmlUrl !== null) lines.push(assignment.htmlUrl)

  return lines.length === 0 ? null : lines.join('\n')
}

/** 业务时区下的一条时刻，形如 `2026-09-22 23:59` */
function formatBusinessStamp(tz: BusinessTimeZone, at: Date): string {
  const dt = tz.toBusinessDateTime(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(dt.year)}-${pad(dt.month)}-${pad(dt.day)} ${pad(dt.hour)}:${pad(dt.minute)}`
}

/** 学期在失败条目里的展示：`2026-08-23 ~ 2027-01-17`（业务时区日期） */
function formatTermRange(term: ElearningTerm): string {
  const day = (at: Date | null): string => (at === null ? '?' : at.toISOString().slice(0, 10))
  return `${day(term.startAt)} ~ ${day(term.endAt)}`
}

/** 考试的补充信息（座位号、监考教师、原始时间文本）—— 理由同 `courseDescription` */
function examDescription(exam: FudanExam): string | null {
  const parts: string[] = []
  if (exam.seat !== null) parts.push(`座位号：${exam.seat}`)
  if (exam.teachers.length > 0) parts.push(`监考：${exam.teachers.join('、')}`)
  if (exam.dateRaw.length > 0 || exam.timeRangeRaw.length > 0) {
    parts.push(`原始时间：${exam.dateRaw} ${exam.timeRangeRaw}`.trim())
  }
  return parts.length === 0 ? null : parts.join('；')
}
