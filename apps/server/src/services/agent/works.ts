import { randomUUID } from 'node:crypto'
import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm'
import type { AgentMemoryScope, AgentTaskRequest } from '@tm/shared/contracts'
import { agentConversations, agentTasks, agentWorkItems } from '../../db/schema.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'

export class AgentWorksService {
  constructor(private readonly deps: AppDeps) {}

  async main(userId: string) {
    await this.deps.db
      .insert(agentConversations)
      .values({
        id: randomUUID(),
        userId,
        title: '主对话',
        isMain: true,
      })
      .onConflictDoNothing()
    const [row] = await this.deps.db
      .select()
      .from(agentConversations)
      .where(and(eq(agentConversations.userId, userId), eq(agentConversations.isMain, true)))
    if (!row) throw new Error('主对话创建后无法回读')
    return row
  }

  async conversation(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentConversations)
      .where(and(eq(agentConversations.userId, userId), eq(agentConversations.id, id)))
    if (!row) throw new NotFoundError('会话', id)
    return row
  }

  async conversations(userId: string) {
    await this.main(userId)
    return this.deps.db
      .select({
        ...getTableColumns(agentConversations),
        active: sql<boolean>`exists(select 1 from agent_tasks t
          where t.user_id = ${userId}::uuid and t.conversation_id = agent_conversations.id
            and t.status in ('running', 'verification_pending'))
          or exists(select 1 from agent_automation_runs r join agent_automation_rules a on a.id = r.rule_id
            where a.user_id = ${userId}::uuid and a.conversation_id = agent_conversations.id
              and r.status in ('waiting', 'starting', 'running', 'stop_requested'))`,
      })
      .from(agentConversations)
      .where(eq(agentConversations.userId, userId))
      .orderBy(
        desc(agentConversations.isMain),
        desc(agentConversations.createdAt),
        desc(agentConversations.id),
      )
  }

  async createConversation(userId: string, title: string, requestId: string = randomUUID()) {
    const [row] = await this.deps.db
      .insert(agentConversations)
      .values({ id: requestId, userId, title })
      .onConflictDoNothing()
      .returning()
    if (row) return row
    const existing = await this.conversation(userId, requestId)
    if (existing.isMain || existing.title !== title)
      throw new StateConflictError('本次创建标识已用于不同的会话，请重新新建', {})
    return existing
  }

  async get(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentWorkItems)
      .where(and(eq(agentWorkItems.userId, userId), eq(agentWorkItems.id, id)))
    if (!row) throw new NotFoundError('工作事项', id)
    return row
  }

  /** 请求重试复用同一事项；新消息默认独立，明确关联时才替代原事项。 */
  async open(userId: string, input: AgentTaskRequest) {
    const target = input.workItemId ? await this.get(userId, input.workItemId) : null
    const conversation = await (input.conversationId
      ? this.conversation(userId, input.conversationId)
      : target
        ? this.conversation(userId, target.conversationId)
        : this.main(userId))
    if (target && target.conversationId !== conversation.id)
      throw new StateConflictError('工作事项不属于所选会话', {})
    await this.deps.db
      .insert(agentWorkItems)
      .values({
        id: input.requestId,
        userId,
        conversationId: conversation.id,
        goal: input.message,
      })
      .onConflictDoNothing()
    return this.get(userId, input.requestId)
  }

  async attach(userId: string, taskId: string, token: string, workId: string) {
    const work = await this.get(userId, workId)
    const [, result] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.deps.db.execute(sql`
      with current_run as materialized (
        select id, conversation_id from agent_tasks
        where id = ${taskId}::uuid and user_id = ${userId}::uuid and run_token = ${token}::uuid
          and status = 'running' and committed_at is null and stop_requested_at is null
          and run_expires_at > now() and work_item_id is distinct from ${workId}::uuid
          and conversation_id = ${work.conversationId}::uuid
        for update
      ), bumped as (
        update agent_work_items set revision = revision + 1
        where id = ${workId}::uuid and user_id = ${userId}::uuid
          and exists(select 1 from current_run)
        returning id, revision
      ), moved as (
        update agent_tasks set work_item_id = bumped.id, work_revision = bumped.revision
        from bumped where agent_tasks.id = ${taskId}::uuid
        returning agent_tasks.id
      ), superseded as (
        update agent_tasks set superseded = true,
          status = case when status = 'running' and committed_at is null
            and jsonb_array_length(coalesce(model_state->'pending','[]'::jsonb)) = 0 then 'stopped' else status end,
          stop_requested_at = case when status = 'running' and committed_at is null then now() else stop_requested_at end,
          activity = case when status = 'running' and committed_at is null then activity || jsonb_build_array(
            jsonb_build_object('id', ${randomUUID()}::text, 'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'kind', case when jsonb_array_length(coalesce(model_state->'pending','[]'::jsonb)) > 0 then 'started' else 'stopped' end,
              'label', case when jsonb_array_length(coalesce(model_state->'pending','[]'::jsonb)) > 0 then '该事项已有新要求，等待旧工具确认结束' else '该工作事项已有新的要求，旧执行已停止' end)) else activity end
        where user_id = ${userId}::uuid and work_item_id = ${workId}::uuid and id <> ${taskId}::uuid
          and exists(select 1 from moved)
        returning id
      ) select moved.id, (select jsonb_agg(id) from superseded) as previous from moved
    `),
    ])
    if (!result.rows[0]) throw new StateConflictError('本轮状态已变化，不能关联或替代工作事项', {})
    return {
      work: await this.get(userId, workId),
      previous: result.rows[0]['previous'] as string[] | null,
    }
  }

  async scopes(userId: string, workId: string, revision: number, scopes: AgentMemoryScope[]) {
    const [, rows] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.deps.db
        .update(agentWorkItems)
        .set({ scopes })
        .where(
          and(
            eq(agentWorkItems.userId, userId),
            eq(agentWorkItems.id, workId),
            eq(agentWorkItems.revision, revision),
          ),
        )
        .returning(),
    ])
    const row = rows[0]
    if (!row) throw new StateConflictError('工作要求已经变化，请按最新要求继续', {})
    return row
  }

  async recent(userId: string, conversationId: string, workItemId?: string) {
    const rows = await this.deps.db
      .select()
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.userId, userId),
          eq(agentTasks.conversationId, conversationId),
          workItemId ? eq(agentTasks.workItemId, workItemId) : undefined,
        ),
      )
      .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
      .limit(20)
    return rows.map((row) => ({
      ...row,
      committedAt: row.committedAt?.toISOString() ?? null,
      changedEventIds: row.changes?.map((change) => change.after.id) ?? [],
    }))
  }

  async history(userId: string, workItemId: string) {
    const work = await this.get(userId, workItemId)
    return this.recent(userId, work.conversationId, workItemId)
  }

  /** 关键用户要求不依赖摘要或最近若干条的裁剪。 */
  async requirements(userId: string, workItemId: string) {
    await this.get(userId, workItemId)
    const rows = await this.deps.db
      .select({ id: agentTasks.id, messages: agentTasks.messages })
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, userId), eq(agentTasks.workItemId, workItemId)))
      .orderBy(agentTasks.createdAt, agentTasks.id)
    const seen = new Set<string>()
    const requirements = rows.flatMap((row) =>
      row.messages
        .filter((message) => {
          if (message.role !== 'user' || seen.has(message.requestId)) return false
          seen.add(message.requestId)
          return true
        })
        .map((message) => ({ taskId: row.id, requestId: message.requestId, text: message.text })),
    )
    if (JSON.stringify(requirements).length > 20_000)
      throw new ValidationError(
        '当前事项原始要求超过上下文预算，须拆分工作范围；未用摘要替代或截断',
        { workItemId },
      )
    return requirements
  }
}
