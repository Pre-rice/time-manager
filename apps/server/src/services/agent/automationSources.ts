import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { AgentAssignmentSnapshot, AgentAutomationDefinition } from '@tm/shared/contracts'
import type { FudanSession } from '@tm/shared/elearning/fetch'
import { parseAssignmentFileVersion, parseAssignmentSource } from '@tm/shared/elearning/materials'
import { agentAutomationRules, agentAutomationRuns } from '../../db/schema.js'
import { StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { executionTransaction } from './devices.js'
import { withSchoolSession } from './school.js'

type Source = NonNullable<AgentAutomationDefinition['source']>

/** 正文结构和附件版本参与指纹，短期下载地址及提交回执单独处理。 */
export async function readAssignmentSnapshot(session: FudanSession, source: Source, raw?: unknown) {
  const value = parseAssignmentSource(
    raw ??
      (await session.fetchJson(
        `${session.target.baseUrl}/api/v1/courses/${source.courseId}/assignments/${source.assignmentId}?include[]=submission`,
        '核验自动作业的最新要求与提交状态',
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
          '核验自动作业直接附件的版本',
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
    if (!bound?.rule.definition.source || bound.rule.revokedAt) return null
    return withSchoolSession(
      this.deps,
      userId,
      signal,
      () => signal.throwIfAborted(),
      async (session) => {
        const { snapshot } = await readAssignmentSnapshot(session, bound.rule.definition.source!)
        await this.observe(userId, runId, bound.run.latestSnapshot, snapshot)
        return snapshot
      },
    )
  }

  async checkTask(userId: string, taskId: string, signal: AbortSignal) {
    const snapshot = await this.refresh(userId, taskId, signal)
    if (!snapshot) return
    const bound = await this.bound(userId, taskId)
    if (
      !bound?.run.inputSnapshot ||
      !['starting', 'running'].includes(bound.run.status) ||
      bound.run.inputSnapshot.version !== snapshot.version ||
      snapshot.completed ||
      snapshot.lockedForUser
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
  async sync(userId: string) {
    const rows = await this.deps.db
      .select({ id: agentAutomationRuns.id })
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
    for (const row of rows) await this.refresh(userId, row.id)
  }

  async observe(
    userId: string,
    runId: string,
    previous: AgentAssignmentSnapshot | null,
    snapshot: AgentAssignmentSnapshot,
  ) {
    const digest = createHash('sha256').update(`${runId}:${snapshot.version}`).digest('hex')
    const noticeId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
    const notice = `学校作业的正文、附件或要求有变化。已有成果和过程已保留，旧输入的后续执行已停止发放。如有正在运行的步骤，会等待设备确认结束。请告诉我是否按新版继续。\n\n${snapshot.sourceUrl}`
    await executionTransaction(this.deps, userId, [
      sql`
      with observed as (
        update agent_automation_runs ar set latest_snapshot = ${JSON.stringify(snapshot)}::jsonb,
          checked_at = now(),
          ended_at = case when ${snapshot.completed} then coalesce(ar.ended_at,now()) else ar.ended_at end,
          status = case when ar.started_at is not null and
            (ar.input_snapshot->>'version' is distinct from ${snapshot.version} or ar.status = 'source_changed') then 'source_changed'
            when ${snapshot.completed} then 'not_needed' else ar.status end,
          reason = case when ar.started_at is not null and
            (ar.input_snapshot->>'version' is distinct from ${snapshot.version} or ar.status = 'source_changed')
              then '学校作业输入已变化，保留成果并等待用户继续'
            when ${snapshot.completed} then '学校回执表明作业已提交，本次无需自动处理'
            when ${snapshot.lockedForUser} then '学校作业当前锁定，等待可访问' else ar.reason end
        from agent_automation_rules rule
        where ar.id = ${runId}::uuid and ar.user_id = ${userId}::uuid
          and rule.id = ar.rule_id and rule.user_id = ar.user_id and rule.revoked_at is null
          and ar.latest_snapshot is not distinct from ${previous ? sql`${JSON.stringify(previous)}::jsonb` : sql`null::jsonb`}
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
