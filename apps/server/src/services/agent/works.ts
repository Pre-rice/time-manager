import { randomUUID } from 'node:crypto'
import { and, desc, eq, getTableColumns, sql, type SQL } from 'drizzle-orm'
import type {
  AgentAssignmentSource,
  AgentMemoryScope,
  AgentTaskRequest,
} from '@tm/shared/contracts'
import { agentConversations, agentTasks, agentWorkItems } from '../../db/schema.js'
import { NotFoundError, StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { executionTransaction } from './devices.js'
import { hasStaleMemoryVersions } from './memory.js'

/** 将同一事务中的主动汇报写进主对话。查询每行提供 id、text、summary。 */
export function mainConversationNotices(userId: string, notices: SQL, includesIntake = false) {
  return sql`
    with notices as materialized (${notices}), main as (
      insert into agent_conversations(id,user_id,title,is_main)
      select gen_random_uuid(),${userId}::uuid,'主对话',true where exists(select 1 from notices)
      on conflict (user_id) where is_main=true do update set is_main=true returning id
    )
    insert into agent_tasks(id,user_id,conversation_id,status,mode,messages,summary,school_intake)
    select notices.id,${userId}::uuid,main.id,'verified','preview',
      jsonb_build_array(jsonb_build_object('requestId',notices.id::text,'role','assistant','text',notices.text)),
      notices.summary,${includesIntake ? sql`notices.intake` : sql`null`}
    from notices cross join main
  `
}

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

  /** 优先沿用唯一可靠的旧事项；一条旧事项处理过多份作业时保留其历史。 */
  async archiveSchool(
    userId: string,
    taskId: string,
    token: string,
    source: AgentAssignmentSource,
  ) {
    const { courseId, assignmentId } = source
    const [, result] = await executionTransaction(this.deps, userId, [
      sql`
      with current_work as materialized (
        select t.work_item_id from agent_tasks t
        where t.id = ${taskId}::uuid and t.user_id = ${userId}::uuid
          and t.run_token = ${token}::uuid and t.status = 'running' and not t.superseded
          and t.stop_requested_at is null and t.run_expires_at > now()
          and not exists(select 1 from agent_school_work_items bound where bound.work_item_id = t.work_item_id
            and (bound.course_id, bound.assignment_id) <> (${courseId}, ${assignmentId}))
      ), archived as (
        select work_item_id from agent_school_work_items
        where user_id = ${userId}::uuid and course_id = ${courseId} and assignment_id = ${assignmentId}
      ), observed as (
        select t.work_item_id, m.detail->>'courseId' as course_id, m.detail->>'assignmentId' as assignment_id
        from agent_materials m join agent_tasks t on t.id = m.task_id and t.user_id = m.user_id
        where m.user_id = ${userId}::uuid and m.task_id <> ${taskId}::uuid
          and exists(select 1 from agent_executions e join agent_artifacts a
            on a.execution_id = e.id and a.user_id = e.user_id and a.run_token = e.attempt_id
            where e.user_id = t.user_id and e.work_item_id = t.work_item_id and e.work_revision = t.work_revision
              and e.status = 'succeeded' and e.spec->'operation'->>'type' = 'publish_file' and a.state = 'saved')
          and not exists(select 1 from agent_automation_runs automatic where automatic.id = t.id and automatic.user_id = t.user_id)
        union
        select t.work_item_id, s.definition->'source'->>'courseId', s.definition->'source'->>'assignmentId'
        from agent_school_submissions s join agent_tasks t on t.id = s.task_id and t.user_id = s.user_id
        where s.user_id = ${userId}::uuid and s.task_id <> ${taskId}::uuid
          and not exists(select 1 from agent_automation_runs automatic where automatic.id = t.id and automatic.user_id = t.user_id)
      ), legacy as (
        select observed.work_item_id from observed
        where observed.work_item_id is not null and not exists(select 1 from archived)
          and not exists(select 1 from agent_school_work_items s where s.work_item_id = observed.work_item_id)
        group by observed.work_item_id
        having count(*) = 1 and bool_and(observed.course_id = ${courseId} and observed.assignment_id = ${assignmentId})
      ), inserted as (
        insert into agent_school_work_items (user_id, course_id, assignment_id, work_item_id)
        select ${userId}::uuid, ${courseId}, ${assignmentId},
          coalesce((select (array_agg(work_item_id))[1] from legacy having count(*) = 1), current_work.work_item_id)
        from current_work where not exists(select 1 from archived)
        returning work_item_id
      )
      select work_item_id from inserted
      union all
      select work_item_id from archived where exists(select 1 from current_work)
    `,
    ])
    const workId = result?.rows[0]?.['work_item_id'] as string | undefined
    if (!workId) throw new StateConflictError('本轮执行已变化或已绑定另一份学校作业', {})
    return workId
  }

  async attach(userId: string, taskId: string, token: string, workId: string, school = false) {
    const work = await this.get(userId, workId)
    const [, result] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.deps.db.execute(sql`
      with current_run as materialized (
        select id, conversation_id from agent_tasks
        where id = ${taskId}::uuid and user_id = ${userId}::uuid and run_token = ${token}::uuid
          and status = 'running' and committed_at is null and stop_requested_at is null
          and run_expires_at > now() and work_item_id is distinct from ${workId}::uuid
          and (conversation_id = ${work.conversationId}::uuid or (${school}
            and exists(select 1 from agent_school_work_items s where s.work_item_id = ${workId}::uuid and s.user_id = ${userId}::uuid)))
          and (${school} or not exists(select 1 from agent_school_work_items s where s.work_item_id = ${workId}::uuid))
          and not exists(select 1 from agent_school_work_items origin where origin.work_item_id = agent_tasks.work_item_id)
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

  async recent(userId: string, conversationId: string | null, workItemId?: string) {
    const rows = await this.deps.db
      .select({
        id: agentTasks.id,
        conversationId: agentTasks.conversationId,
        workItemId: agentTasks.workItemId,
        workRevision: agentTasks.workRevision,
        source: agentTasks.source,
        status: agentTasks.status,
        superseded: agentTasks.superseded,
        committedAt: agentTasks.committedAt,
        stopRequestedAt: agentTasks.stopRequestedAt,
        messages: agentTasks.messages,
        summary: agentTasks.summary,
        memoryVersions: agentTasks.memoryVersions,
        plan: sql<typeof agentTasks.$inferSelect.plan>`case when ${agentTasks.status} = 'preview'
          then ${agentTasks.plan} end`,
        changedEventIds: sql<
          string[]
        >`coalesce((select jsonb_agg(item.value->'after'->>'id' order by item.position)
          from jsonb_array_elements(${agentTasks.changes}) with ordinality item(value, position)), '[]'::jsonb)`,
        automationDraft: workItemId ? agentTasks.automationDraft : sql<null>`null`,
        automationIndex: sql<{ draftId: string; ruleId: string | null } | null>`case
          when ${agentTasks.automationDraft} is not null then jsonb_build_object(
            'draftId', ${agentTasks.automationDraft}->>'id',
            'ruleId', (select r.id from agent_automation_rules r where r.user_id = ${agentTasks.userId}
              and r.id = (${agentTasks.automationDraft}->>'id')::uuid)) end`,
        schoolAssignment: sql<AgentAssignmentSource | null>`(select jsonb_build_object(
          'kind', 'elearning_assignment', 'courseId', s.course_id, 'assignmentId', s.assignment_id)
          from agent_school_work_items s
          where s.work_item_id = ${agentTasks.workItemId} and s.user_id = ${agentTasks.userId})`,
      })
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.userId, userId),
          conversationId ? eq(agentTasks.conversationId, conversationId) : undefined,
          workItemId ? eq(agentTasks.workItemId, workItemId) : undefined,
        ),
      )
      .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
      .limit(20)
    return rows.map((row) => ({
      ...row,
      committedAt: row.committedAt?.toISOString() ?? null,
    }))
  }

  async history(userId: string, workItemId: string) {
    await this.get(userId, workItemId)
    return this.recent(userId, null, workItemId)
  }

  async schoolState(userId: string, workId: string, taskId: string, source: AgentAssignmentSource) {
    const { courseId, assignmentId } = source
    const result = await this.deps.db.execute(sql`
      with previous as (
        select id, work_revision from agent_tasks
        where user_id = ${userId}::uuid and work_item_id = ${workId}::uuid and id <> ${taskId}::uuid
      ), submissions as (
        select s.* from agent_school_submissions s join previous t on t.id = s.task_id
        where s.user_id = ${userId}::uuid and s.definition->'source'->>'courseId' = ${courseId}
          and s.definition->'source'->>'assignmentId' = ${assignmentId}
      ), files as (
        select a.id, a.created_at, a.name, e.device_id, e.spec, e.work_revision
        from agent_artifacts a join agent_executions e
          on e.id = a.execution_id and e.user_id = a.user_id and e.attempt_id = a.run_token
        where a.user_id = ${userId}::uuid and e.work_item_id = ${workId}::uuid and a.state = 'saved'
          and e.status = 'succeeded' and e.spec->'operation'->>'type' = 'publish_file'
          and e.work_revision in (select work_revision from previous)
      ), processed_versions as (
        select s.id, s.created_at, s.definition->'inputSnapshot'->>'version' as version from submissions s
        union all
        select m.id, m.created_at, m.detail->'inputSnapshot'->>'version'
        from agent_materials m join previous t on t.id = m.task_id
        where m.user_id = ${userId}::uuid and m.deleted_at is null
          and m.detail->>'courseId' = ${courseId} and m.detail->>'assignmentId' = ${assignmentId}
          and exists(select 1 from files f where f.work_revision = t.work_revision and f.created_at >= m.created_at)
      )
      select
        (select version from processed_versions where version is not null
          order by created_at desc, id desc limit 1) as "previousInputVersion",
        (select jsonb_build_object('taskId', t.id, 'summary', t.summary, 'status', t.status)
          from agent_tasks t join previous p on p.id = t.id
          where t.status in ('verified', 'needs_input') and t.summary is not null
            and not ${hasStaleMemoryVersions(sql`t.memory_versions`, sql`t.user_id`)}
          order by t.created_at desc, t.id desc limit 1) as "priorResult",
        (select jsonb_build_object('id', s.id, 'status', s.status, 'updatedAt', s.updated_at, 'inputVersion', s.definition->'inputSnapshot'->>'version', 'files', (
          select jsonb_agg(f->>'name') from jsonb_array_elements(s.files) f
        )) from submissions s
          order by s.created_at desc, s.id desc limit 1) as "previousSubmission",
        coalesce((select jsonb_agg(item order by created_at desc, id desc) from (
          select f.created_at, f.id, jsonb_build_object('artifactId', f.id, 'name', f.name, 'path', f.spec->'operation'->>'path',
            'workspace', f.spec->'workspace'->>'path', 'deviceId', f.device_id) as item
          from files f order by f.created_at desc, f.id desc limit 3
        ) recent_files), '[]'::jsonb) as "previousFiles"
    `)
    return result.rows[0]!
  }

  /** 最近要求优先，超出预算的原话可继续按页读取。 */
  async requirements(userId: string, workItemId: string, offset: number, budget: number) {
    type Requirement = { taskId: string; requestId: string; text: string }
    const result = await this.deps.db.execute(sql`
      select "taskId", "requestId", text from (
        select distinct on (m.value->>'requestId') t.id as "taskId", m.value->>'requestId' as "requestId",
          m.value->>'text' as text, t.created_at, m.ordinality
        from agent_tasks t cross join lateral jsonb_array_elements(t.messages) with ordinality m
        where t.user_id = ${userId}::uuid and t.work_item_id = ${workItemId}::uuid and m.value->>'role' = 'user'
        order by m.value->>'requestId', t.created_at, t.id, m.ordinality
      ) originals order by created_at desc, "taskId" desc, ordinality desc
      limit 33 offset ${offset}
    `)
    const rows = result.rows as Requirement[]
    const requirements: (Requirement | (Omit<Requirement, 'text'> & { detailsOmitted: true }))[] =
      []
    let remaining = budget - 2
    for (const row of rows.slice(0, 32)) {
      const { text, ...ids } = row
      const entry =
        JSON.stringify(row).length > 20_000 ? { ...ids, detailsOmitted: true as const } : row
      const size = JSON.stringify(entry).length + 1
      if (size > remaining) break
      requirements.push(entry)
      remaining -= size
    }
    return {
      requirements: requirements.reverse(),
      nextRequirementsOffset:
        rows.length > requirements.length ? offset + requirements.length : null,
    }
  }
}
