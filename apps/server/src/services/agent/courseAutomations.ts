import { createHash, randomUUID } from 'node:crypto'
import { and, desc, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { AgentAutomationDefinition, AgentAssignmentSource } from '@tm/shared/contracts'
import type { ElearningAssignment, ElearningCourse } from '@tm/shared/elearning'
import { agentAutomationRules, agentSchoolInventories } from '../../db/schema.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { executionTransaction } from './devices.js'
import { taskRequirementsGuard } from './dispatch.js'
import { memoryContextGuard } from './context.js'

const key = (value: { courseId: string; assignmentId: string }) =>
  `elearning:${value.courseId}:${value.assignmentId}`
const noticeId = (text: string) => {
  const hash = createHash('sha256').update(text).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/** 复用规则与运行实例；这里只接纳完整同步事实，不另建调度器或调用模型。 */
export class AgentCourseAutomations {
  constructor(private readonly deps: AppDeps) {}
  async inventory(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentSchoolInventories)
      .where(and(eq(agentSchoolInventories.userId, userId), eq(agentSchoolInventories.id, id)))
    if (!row) throw new NotFoundError('学校作业存量清单', id)
    return row
  }
  async latest(userId: string, termId: string, offset = 0, inventoryId?: string) {
    if (inventoryId) {
      const row = await this.inventory(userId, inventoryId)
      if (row.termId !== termId) throw new ValidationError('清单不属于指定学期', null)
      return this.page(row, offset)
    }
    const [row] = await this.deps.db
      .select()
      .from(agentSchoolInventories)
      .where(
        and(eq(agentSchoolInventories.userId, userId), eq(agentSchoolInventories.termId, termId)),
      )
      .orderBy(desc(agentSchoolInventories.createdAt), desc(agentSchoolInventories.id))
      .limit(1)
    if (!row) throw new StateConflictError('请先完整同步学校课程和作业，再选择存量范围', {})
    return this.page(row, offset)
  }
  private page(row: typeof agentSchoolInventories.$inferSelect, offset: number) {
    return {
      id: row.id,
      termId: row.termId,
      courses: row.courses,
      createdAt: row.createdAt.toISOString(),
      assignments: row.assignments.slice(offset, offset + 20),
      total: row.assignments.length,
      nextOffset: offset + 20 < row.assignments.length ? offset + 20 : null,
    }
  }
  async validate(userId: string, definition: AgentAutomationDefinition) {
    const source = definition.courseSource
    if (!source) return
    const inventory = await this.inventory(userId, source.inventoryId)
    if (
      inventory.termId !== source.termId ||
      source.courseIds.some((id) => !inventory.courses.some((course) => course.id === id))
    )
      throw new ValidationError('持续规则的学期或课程不属于选定清单', null)
    if (
      new Set(source.includeExisting.map(key)).size !== source.includeExisting.length ||
      source.includeExisting.some(
        (item) =>
          !source.courseIds.includes(item.courseId) ||
          !inventory.assignments.some((entry) => key(entry) === key(item) && !entry.completed),
      )
    )
      throw new ValidationError('存量选择包含重复、已提交或清单以外的作业', null)
  }
  /** 仅按用户本轮选择解决未开工作业的归属，不重做已开始的实例。 */
  async resolveOwner(
    userId: string,
    source: AgentAssignmentSource,
    ruleId: string,
    taskId?: string,
  ) {
    const targetKey = key(source)
    const [, result] = await executionTransaction(this.deps, userId, [
      sql`
      with chosen as materialized (
        select ar.id,ar.family_id,ar.started_at,ar.reason from agent_automation_runs ar
        join agent_automation_rules rule on rule.id=ar.rule_id and rule.user_id=ar.user_id
        where ar.user_id=${userId}::uuid and ar.rule_id=${ruleId}::uuid and ar.target_key=${targetKey}
          and rule.revoked_at is null
          and (ar.started_at is not null or ar.status='waiting' or
            (ar.status='source_changed' and ar.reason='同一作业已归属另一规则，等待用户决定，未重复开工'))
          and not exists(select 1 from agent_automation_runs other where other.user_id=ar.user_id
            and other.target_key=ar.target_key and other.family_id<>ar.family_id and
              (other.started_at is not null or exists(select 1 from agent_tasks t where t.id=other.id and t.user_id=other.user_id)))
          and ${taskId ? sql`${taskRequirementsGuard(userId, taskId)} and ${memoryContextGuard(taskId, userId)} and exists(select 1 from agent_tasks current_task where current_task.id=${taskId}::uuid and current_task.user_id=${userId}::uuid and current_task.status='running' and current_task.stop_requested_at is null)` : sql`true`}
      ), released as (
        update agent_automation_runs ar set status='revoked',ended_at=now(),checked_at=now(),
          reason='用户已选择另一规则处理此作业，保留记录且不重复开工'
        where ar.user_id=${userId}::uuid and ar.target_key=${targetKey} and ar.started_at is null
          and ar.status in ('waiting','starting','source_changed')
          and exists(select 1 from chosen where chosen.family_id<>ar.family_id)
        returning ar.id,ar.rule_id
      ), selected as (
        update agent_automation_runs ar set status=case when ar.started_at is null then 'waiting' else ar.status end,
          reason=case when ar.started_at is null then '用户已确定规则归属，等待指定设备与开始条件' else ar.reason end,
          checked_at=null
        where ar.user_id=${userId}::uuid and exists(select 1 from chosen where chosen.id=ar.id)
        returning ar.id,ar.rule_id,ar.status
      ), notices as (
        insert into agent_tasks(id,user_id,conversation_id,status,mode,messages,summary)
        select gen_random_uuid(),${userId}::uuid,rule.conversation_id,'needs_input','preview',
          jsonb_build_array(jsonb_build_object('requestId',gen_random_uuid()::text,'role','assistant','text',
            '作业归属已按本轮选择调整；另一规则的待开工实例已撤销，没有重复处理。')),
          '作业归属已确定'
        from agent_automation_rules rule where rule.user_id=${userId}::uuid
          and rule.id in (select rule_id from released union select rule_id from selected)
          and (exists(select 1 from released) or exists(select 1 from chosen where started_at is null
            and reason is distinct from '用户已确定规则归属，等待指定设备与开始条件'))
        returning id
      ) select selected.* from selected cross join (select count(*) from notices) barrier
    `,
    ])
    const selected = result!.rows[0]
    if (!selected)
      throw new StateConflictError(
        '未调整作业归属：规则不适用、已撤销、另一规则已开工或本轮要求已变化；已有成果保留',
        {},
      )
    return selected
  }
  async record(
    userId: string,
    termId: string,
    courses: readonly ElearningCourse[],
    assignments: readonly ElearningAssignment[],
  ) {
    const { id, statements } = await this.prepareRecord(userId, termId, courses, assignments)
    await executionTransaction(this.deps, userId, statements)
    return this.inventory(userId, id)
  }
  /** 清单与所有发现实例共用事务；同步调用方将这些语句与success状态一并提交。 */
  async prepareRecord(
    userId: string,
    termId: string,
    courses: readonly ElearningCourse[],
    assignments: readonly ElearningAssignment[],
  ) {
    if (
      new Set(courses.map((course) => course.id)).size !== courses.length ||
      new Set(assignments.map((item) => `${item.courseId}:${item.id}`)).size !==
        assignments.length ||
      assignments.some((item) => !courses.some((course) => course.id === item.courseId))
    )
      throw new ValidationError('学校同步清单存在重复作业或课程归属缺失，未启动发现', null)
    const row = {
      id: randomUUID(),
      userId,
      termId,
      createdAt: new Date(),
      courses: courses.map(({ id, name }) => ({ id, name })),
      assignments: assignments.map((item) => ({
        courseId: item.courseId,
        assignmentId: item.id,
        title: item.title,
        completed: item.completed,
        sourceUrl: item.htmlUrl,
      })),
    }
    return {
      id: row.id,
      statements: [
        sql`
      insert into agent_school_inventories(id,user_id,term_id,courses,assignments)
      values(${row.id}::uuid,${userId}::uuid,${termId},${JSON.stringify(row.courses)}::jsonb,${JSON.stringify(row.assignments)}::jsonb)
    `,
        ...(await this.discoveryStatements(userId, row)),
      ],
    }
  }
  async initialize(userId: string, ruleId: string) {
    const [rule] = await this.deps.db
      .select()
      .from(agentAutomationRules)
      .where(and(eq(agentAutomationRules.userId, userId), eq(agentAutomationRules.id, ruleId)))
    if (!rule?.definition.courseSource || rule.revokedAt) return
    // 开启时只纳入精确批准的存量；下一次完整同步再接纳新作业。
    await executionTransaction(
      this.deps,
      userId,
      await this.discoveryStatements(
        userId,
        await this.inventory(userId, rule.definition.courseSource.inventoryId),
        ruleId,
      ),
    )
  }
  private async discoveryStatements(
    userId: string,
    inventory: typeof agentSchoolInventories.$inferSelect,
    ruleId?: string,
  ) {
    const statements: SQL[] = []
    const rules = await this.deps.db
      .select()
      .from(agentAutomationRules)
      .where(
        and(
          eq(agentAutomationRules.userId, userId),
          isNull(agentAutomationRules.revokedAt),
          ...(ruleId ? [eq(agentAutomationRules.id, ruleId)] : []),
          sql`${agentAutomationRules.definition}->'courseSource'->>'termId'=${inventory.termId}`,
        ),
      )
    for (const rule of rules) {
      const source = rule.definition.courseSource!
      const baseline = await this.inventory(userId, source.inventoryId)
      const known = new Set(baseline.assignments.map(key)),
        selected = new Set(source.includeExisting.map(key))
      for (const item of inventory.assignments) {
        const targetKey = key(item)
        if (
          !source.courseIds.includes(item.courseId) ||
          item.completed ||
          (known.has(targetKey) && !selected.has(targetKey))
        )
          continue
        const runId = randomUUID(),
          sourceValue = {
            kind: 'elearning_assignment',
            courseId: item.courseId,
            assignmentId: item.assignmentId,
          }
        const notice = noticeId(`${rule.familyId}:${targetKey}`)
        statements.push(sql`
          with inserted as (
            insert into agent_automation_runs(id,user_id,rule_id,family_id,target_key,source,status,reason)
            select ${runId}::uuid,${userId}::uuid,${rule.id}::uuid,${rule.familyId}::uuid,${targetKey},${JSON.stringify(sourceValue)}::jsonb,
              case when conflict.found then 'source_changed' else 'waiting' end,
              case when conflict.found then '同一作业已归属另一规则，等待用户决定，未重复开工' else '新作业已纳入，等待指定设备与开始条件' end
            from (select exists(select 1 from agent_automation_runs other
              join agent_automation_rules owner on owner.id=other.rule_id and owner.user_id=other.user_id
              where other.user_id=${userId}::uuid and other.target_key=${targetKey}
                and owner.family_id<>${rule.familyId}::uuid) as found) conflict
            where exists(select 1 from agent_automation_rules live where live.id=${rule.id}::uuid
              and live.user_id=${userId}::uuid and live.revoked_at is null)
            on conflict do nothing returning *
          ) insert into agent_tasks(id,user_id,conversation_id,status,mode,messages,summary)
            select ${notice}::uuid,user_id,${rule.conversationId}::uuid,'needs_input','preview',
              jsonb_build_array(jsonb_build_object('requestId',${notice}::text,'role','assistant','text',
                ${item.title}||E'\n\n'||reason||E'\n\n'||${item.sourceUrl ?? ''})),
              case when status='source_changed' then '自动作业归属冲突，等待用户决定' else '发现新作业，等待开工条件' end
            from inserted on conflict do nothing
        `)
      }
    }
    return statements
  }
}
