import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { AgentAssignmentSnapshot, AgentAutomationDefinition } from '@tm/shared/contracts'
import type { FudanSession } from '@tm/shared/elearning/fetch'
import { parseAssignmentFileVersion, parseAssignmentSource } from '@tm/shared/elearning/materials'
import { FudanFetchError } from '@tm/shared/fudan'
import { agentAutomationRules, agentAutomationRuns } from '../../db/schema.js'
import { StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { failureOf, type PendingFailure } from '../fudanSync/redact.js'
import { lockRunningJob } from '../jobs.js'
import { executionTransaction } from './devices.js'
import { withSchoolSession } from './school.js'

type Source = NonNullable<AgentAutomationDefinition['source']>
const snapshotRetryDelays = [250, 500]

/** 正文结构和附件版本参与指纹，短期下载地址及提交回执单独处理。 */
export async function readAssignmentSnapshot(session: FudanSession, source: Source, raw?: unknown) {
  const value = parseAssignmentSource(
    raw ??
      (await session.fetchJson(
        `${session.target.baseUrl}/api/v1/courses/${source.courseId}/assignments/${source.assignmentId}?include[]=submission`,
        '核验作业的最新要求与提交状态',
      )),
    { ...source, baseUrl: session.target.baseUrl },
  )
  const files = []
  for (const reference of [...value.parsed.detail.files].sort((a, b) =>
    a.fileId.localeCompare(b.fileId),
  )) {
    files.push(
      parseAssignmentFileVersion(
        await session.fetchJson(
          `${session.target.baseUrl}/api/v1/files/${reference.fileId}`,
          '核验作业直接附件的版本',
        ),
        reference.fileId,
      ),
    )
  }
  const snapshot: AgentAssignmentSnapshot = {
    version: createHash('sha256')
      .update(JSON.stringify({ ...value.input, files }))
      .digest('hex'),
    checkedAt: new Date().toISOString(),
    teacherUpdatedAt: value.teacherUpdatedAt,
    sourceUrl: value.parsed.detail.sourceUrl,
    submissionState: value.submissionState,
    submittedAt: value.submittedAt,
    completed: value.completed,
    lockedForUser: value.lockedForUser,
    fileVersions: files,
  }
  return { snapshot, parsed: value.parsed }
}

function canRetrySnapshot(error: unknown) {
  if (!(error instanceof FudanFetchError)) return false
  if (error.status !== null) return error.status === 408 || error.status >= 500
  if (!(error.cause instanceof Error)) return false
  if (error.cause.name === 'TimeoutError') return true
  const network = error.cause.cause
  return (
    network instanceof Error &&
    'code' in network &&
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'EAI_AGAIN',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(String(network.code))
  )
}

/** 来源核验不调用模型。输入失效与原对话通知同事务，旧成果及过程保留。 */
export class AgentAutomationSources {
  constructor(private readonly deps: AppDeps) {}

  private async bound(userId: string, runId: string) {
    const [row] = await this.deps.db
      .select({ run: agentAutomationRuns, rule: agentAutomationRules })
      .from(agentAutomationRuns)
      .innerJoin(
        agentAutomationRules,
        and(
          eq(agentAutomationRules.id, agentAutomationRuns.ruleId),
          eq(agentAutomationRules.userId, agentAutomationRuns.userId),
        ),
      )
      .where(and(eq(agentAutomationRuns.userId, userId), eq(agentAutomationRuns.id, runId)))
    if(row?.run.source)row.rule.definition={...row.rule.definition,source:row.run.source}
    return row
  }

  async refresh(userId: string, runId: string, signal: AbortSignal = new AbortController().signal) {
    const bound = await this.bound(userId, runId)
    const source = bound?.rule.definition.source
    if (!source || bound.rule.revokedAt) return null
    return withSchoolSession(
      this.deps,
      userId,
      signal,
      () => signal.throwIfAborted(),
      async (session) => {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted()
          let result
          try {
            result = await readAssignmentSnapshot(session, source)
          } catch (error) {
            const wait = snapshotRetryDelays[attempt]
            if (wait === undefined || !canRetrySnapshot(error)) throw error
            await delay(wait, undefined, { signal })
            continue
          }
          await this.observe(userId, runId, bound.run.latestSnapshot, result.snapshot)
          return result.snapshot
        }
      },
    )
  }

  async checkTask(userId: string, taskId: string, signal: AbortSignal) {
    const snapshot = await this.refresh(userId, taskId, signal)
    if (!snapshot) return
    const bound = await this.bound(userId, taskId)
    // 并发同步可能先写入更新的学校状态，旧请求的结果失去更新资格。
    const current = bound?.run.latestSnapshot
    if (
      !bound?.run.inputSnapshot ||
      bound.rule.revokedAt ||
      !['starting', 'running'].includes(bound.run.status) ||
      bound.run.inputSnapshot.version !== snapshot.version ||
      snapshot.completed ||
      snapshot.lockedForUser ||
      current?.version !== snapshot.version ||
      current.completed ||
      current.lockedForUser
    )
      throw new StateConflictError('学校作业要求、提交状态或开工资格已变化，请核对原记录后继续', {})
  }

  async checkMaterial(userId: string, taskId: string, session: FudanSession, raw: unknown) {
    const bound = await this.bound(userId, taskId)
    if (!bound?.rule.definition.source) return
    const { snapshot } = await readAssignmentSnapshot(session, bound.rule.definition.source, raw)
    await this.observe(userId, taskId, bound.run.latestSnapshot, snapshot)
    if (
      snapshot.version !== bound.run.inputSnapshot?.version ||
      snapshot.completed ||
      snapshot.lockedForUser
    )
      throw new StateConflictError('实际取得的作业资料与开工输入不同，保留已有成果并等待继续', {})
    return snapshot
  }

  async checkFile(
    userId: string,
    taskId: string,
    fileId: string,
    readMetadata: () => Promise<unknown>,
    signal: AbortSignal,
  ) {
    const bound = await this.bound(userId, taskId)
    if (!bound?.rule.definition.source) return
    const raw = await readMetadata()
    const expected = bound.run.inputSnapshot?.fileVersions.find((file) => file.id === fileId)
    if (!isDeepStrictEqual(expected, parseAssignmentFileVersion(raw, fileId))) {
      await this.checkTask(userId, taskId, signal)
      throw new StateConflictError('附件版本与开工输入不同，未发布该附件，请核对后继续', {})
    }
  }

  /** 同步钩子包含已结束的实例；撤销规则不再监测教师变化。 */
  async sync(
    userId: string,
    school?: { session: FudanSession; scrub: (text: string) => string },
    syncRunId?: string,
  ): Promise<PendingFailure[]> {
    const rows = await this.deps.db
      .select({
        id: agentAutomationRuns.id,
        source: agentAutomationRuns.source,
        latestSnapshot: agentAutomationRuns.latestSnapshot,
        ruleSource: sql<Source | null>`${agentAutomationRules.definition}->'source'`,
      })
      .from(agentAutomationRuns)
      .innerJoin(agentAutomationRules, eq(agentAutomationRules.id, agentAutomationRuns.ruleId))
      .where(
        and(
          eq(agentAutomationRuns.userId, userId),
          eq(agentAutomationRules.userId, userId),
          isNull(agentAutomationRules.revokedAt),
          sql`(${agentAutomationRules.definition}->'source' is not null or ${agentAutomationRuns.source} is not null)`,
        ),
      )
    if (rows.length === 0) return []
    const byAssignment = new Map<string, { source: Source; instances: typeof rows }>()
    for (const row of rows) {
      const source = row.source ?? row.ruleSource
      if (!source) continue
      const key = `${source.courseId}/${source.assignmentId}`
      const tracked = byAssignment.get(key)
      if (tracked) tracked.instances.push(row)
      else byAssignment.set(key, { source, instances: [row] })
    }
    const check = async (session: FudanSession, scrub: (text: string) => string) => {
      const failures: PendingFailure[] = []
      for (const [key, { source, instances }] of byAssignment) {
        let current: Awaited<ReturnType<typeof readAssignmentSnapshot>>
        try {
          current = await readAssignmentSnapshot(session, source)
        } catch (cause) {
          const failure = failureOf(cause, { source: 'fudan_elearning', itemRef: null })
          failures.push({
            ...failure,
            itemRef: key,
            message: scrub(failure.message),
            expected: failure.expected === null ? null : scrub(failure.expected),
            actual: failure.actual === null ? null : scrub(failure.actual),
          })
          continue
        }
        for (const row of instances) {
          await this.observe(userId, row.id, row.latestSnapshot, current.snapshot, syncRunId)
        }
      }
      return failures
    }
    if (school) return check(school.session, school.scrub)
    return withSchoolSession(this.deps, userId, new AbortController().signal, () => {}, check)
  }

  async observe(
    userId: string,
    runId: string,
    previous: AgentAssignmentSnapshot | null,
    snapshot: AgentAssignmentSnapshot,
    syncRunId?: string,
  ) {
    const digest = createHash('sha256').update(`${runId}:${snapshot.version}`).digest('hex')
    const noticeId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
    const notice = `学校作业的正文、附件或要求有变化。已有成果和过程已保留，旧输入的后续执行已停止发放。如有正在运行的步骤，会等待设备确认结束。请告诉我是否按新版继续。\n\n${snapshot.sourceUrl}`
    // 任务可能先结束，调度在下一轮才会同步自动实例的状态。
    const unfinished = sql`ar.status in ('waiting','starting','running')
      and not exists(select 1 from agent_tasks t where t.id = ar.id and t.user_id = ar.user_id
        and t.status not in ('running','verification_pending'))`
    const noLongerNeeded = sql`${snapshot.completed} and ${unfinished}`
    // 已占用名额但尚未登记任务时，可以在下次开工检查中采用新版。
    const startedWithChangedInput = sql`ar.started_at is not null
      and (ar.status <> 'starting' or exists(select 1 from agent_tasks t
        where t.id = ar.id and t.user_id = ar.user_id))
      and (ar.input_snapshot->>'version' is distinct from ${snapshot.version} or ar.status = 'source_changed')`
    await executionTransaction(this.deps, userId, [
      sql`
      with observed as (
        update agent_automation_runs ar set latest_snapshot = ${JSON.stringify(snapshot)}::jsonb,
          checked_at = now(),
          ended_at = case when ${noLongerNeeded} then coalesce(ar.ended_at,now()) else ar.ended_at end,
          status = case when ${startedWithChangedInput} then 'source_changed'
            when ${noLongerNeeded} then 'not_needed' else ar.status end,
          reason = case when ${startedWithChangedInput}
              then '学校作业输入已变化，保留成果并等待用户继续'
            when ${noLongerNeeded} then '学校回执表明作业已提交，本次无需自动处理'
            when ${snapshot.lockedForUser} and ${unfinished}
              then '学校作业当前锁定，等待可访问' else ar.reason end
        from agent_automation_rules rule
        where ar.id = ${runId}::uuid and ar.user_id = ${userId}::uuid
          and rule.id = ar.rule_id and rule.user_id = ar.user_id and rule.revoked_at is null
          and ar.latest_snapshot is not distinct from ${previous ? sql`${JSON.stringify(previous)}::jsonb` : sql`null::jsonb`}
          ${syncRunId ? sql`and ${lockRunningJob(syncRunId)}` : sql``}
        returning ar.*, rule.conversation_id
      ), stopped as (
        update agent_tasks t set stop_requested_at = coalesce(t.stop_requested_at,now()),
          error = o.reason
        from observed o where t.id = o.id and t.user_id = o.user_id and t.status = 'running'
          and o.status in ('source_changed','not_needed') returning t.id
      ) insert into agent_tasks(id,user_id,conversation_id,work_item_id,work_revision,status,mode,messages,summary)
        select ${noticeId}::uuid,o.user_id,o.conversation_id,t.work_item_id,coalesce(t.work_revision,1),
          'needs_input','preview',${JSON.stringify([{ requestId: randomUUID(), role: 'assistant', text: notice }])}::jsonb,
          '学校作业输入变化，保留已有成果，等待用户继续'
        from observed o left join agent_tasks t on t.id = o.id and t.user_id = o.user_id
        cross join (select count(*) from stopped) barrier
        where o.status = 'source_changed' and o.input_snapshot->>'version' is distinct from ${snapshot.version}
        on conflict do nothing
    `,
    ])
  }
}
