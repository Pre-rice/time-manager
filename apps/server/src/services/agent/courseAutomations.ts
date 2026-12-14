import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import type { AgentAutomationDefinition, AgentAssignmentSource } from '@tm/shared/contracts'
import type { ElearningAssignment, ElearningCourse } from '@tm/shared/elearning'
import { formatBusinessDateTime } from '@tm/shared/time'
import { agentAutomationRules, agentSchoolInventories } from '../../db/schema.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { executionTransaction } from './devices.js'
import { taskRequirementsGuard } from './dispatch.js'
import { memoryContextGuard } from './context.js'
import { mainConversationNotices } from './works.js'

const key = (value: { courseId: string; assignmentId: string }) =>
  `elearning:${value.courseId}:${value.assignmentId}`

type Inventory = typeof agentSchoolInventories.$inferSelect

/** 只比较同一学期两份完整清单里的来源时间。用户自己改过的待办不能作为改期依据。 */
function assignmentTimeChanges(tz: AppDeps['tz'], previous: Inventory, next: Inventory) {
  const before = new Map(previous.assignments.map((item) => [key(item), item]))
  const courses = new Map(next.courses.map(({ id, name }) => [id, name]))
  const stamp = (value: string) => {
    const time = tz.toBusinessDateTime(new Date(value))
    return (
      formatBusinessDateTime(time) + (time.second ? `:${String(time.second).padStart(2, '0')}` : '')
    )
  }
  const describe = (label: string, from: string | null, to: string | null) => {
    if (to === null)
      return from === null ? `未列出${label}` : `本次未列出${label}（原为 ${stamp(from)}）`
    if (from === null) return `新增${label} ${stamp(to)}`
    if (from === to) return `${label}为 ${stamp(to)}`
    return `${label}从 ${stamp(from)} ${to < from ? '提前' : '推迟'}到 ${stamp(to)}`
  }
  const lines: string[] = []
  for (const item of next.assignments) {
    const old = before.get(key(item))
    if (item.completed || old?.dueAt === undefined || old.lockAt === undefined) continue
    if (item.dueAt === undefined || item.lockAt === undefined) continue
    if (old.dueAt === item.dueAt && old.lockAt === item.lockAt) continue
    const due = describe('应交时间', old.dueAt, item.dueAt)
    const lock = describe('提交入口关闭时间', old.lockAt, item.lockAt)
    const link = item.sourceUrl ? `\n${item.sourceUrl}` : ''
    lines.push(`${courses.get(item.courseId)} · ${item.title}\n${due}，${lock}。${link}`)
  }
  return lines
}

export function validateAutomationRevision(
  previous: AgentAutomationDefinition,
  next: AgentAutomationDefinition,
) {
  if (
    previous.courseSource &&
    next.courseSource &&
    previous.courseSource.termId !== next.courseSource.termId
  )
    throw new ValidationError('跨学期接续请为新课程创建独立规则，并重新确认提交方式', null)
}

function sameInventoryEntries<T>(left: readonly T[], right: readonly T[], keyOf: (entry: T) => string) {
  const byKey = (entries: readonly T[]) =>
    new Map(entries.map((entry) => [keyOf(entry), entry] as const))
  return isDeepStrictEqual(byKey(left), byKey(right))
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
  async latest(userId: string, termId?: string, offset = 0, inventoryId?: string) {
    if (inventoryId) {
      const row = await this.inventory(userId, inventoryId)
      if (termId !== undefined && row.termId !== termId)
        throw new ValidationError('清单不属于指定 eLearning 学期', null)
      return this.page(row, offset)
    }
    const row = await this.findLatest(userId, termId)
    if (!row)
      throw new StateConflictError(
        termId === undefined
          ? '请先完整同步学校课程和作业，再选择存量范围'
          : '没有指定 eLearning 学期的完整清单。首次读取可省略 termId，教务学期编号不适用。',
        {},
      )
    return this.page(row, offset)
  }
  private async findLatest(userId: string, termId?: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentSchoolInventories)
      .where(
        and(
          eq(agentSchoolInventories.userId, userId),
          termId === undefined ? undefined : eq(agentSchoolInventories.termId, termId),
        ),
      )
      .orderBy(desc(agentSchoolInventories.createdAt), desc(agentSchoolInventories.id))
      .limit(1)
    return row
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
  /** 清单与所有发现实例共用事务；同步调用方一并提交 eLearning 来源成功状态。 */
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
        dueAt: item.dueAt?.toISOString() ?? null,
        lockAt: item.lockAt?.toISOString() ?? null,
      })),
    }
    // 学校接口可能改变排列顺序。内容相同时保留清单 ID 以及既有分页顺序。
    const latest = await this.findLatest(userId)
    const unchanged =
      latest?.termId === termId &&
      sameInventoryEntries(row.courses, latest.courses, (course) => course.id) &&
      sameInventoryEntries(row.assignments, latest.assignments, key)
    const inventory = unchanged ? latest : row
    const statements: SQL[] = []
    if (!unchanged) {
      statements.push(sql`
        insert into agent_school_inventories(id,user_id,term_id,courses,assignments)
        values(${row.id}::uuid,${userId}::uuid,${termId},${JSON.stringify(row.courses)}::jsonb,${JSON.stringify(row.assignments)}::jsonb)
      `)
    }
    statements.push(this.discover(userId, inventory.id))
    if (!unchanged) {
      const known = new Set(latest?.termId === termId ? latest.assignments.map(key) : [])
      const candidates = row.assignments.filter((item) => !item.completed && !known.has(key(item)))
      if (candidates.length > 0)
        statements.push(this.newAssignmentsNotice(row, candidates))
      if (latest?.termId === termId) {
        const changes = assignmentTimeChanges(this.deps.tz, latest, row)
        if (changes.length) {
          const summary = 'eLearning 作业时间有变化'
          const text = [summary, ...changes].join('\n\n')
          statements.push(
            mainConversationNotices(
              userId,
              sql`
            select gen_random_uuid() as id, ${summary}::text as summary, ${text}::text as text
          `,
            ),
          )
        }
      }
      if (latest && latest.termId !== termId) {
        const termName = courses.find((course) => course.term?.id === termId)?.term?.name
        statements.push(this.courseRuleSuggestions(row, termName ?? `eLearning 学期 ${termId}`))
      }
    }
    return { id: inventory.id, statements }
  }

  private courseRuleSuggestions(
    inventory: typeof agentSchoolInventories.$inferSelect,
    termName: string,
  ) {
    const { userId, termId, id } = inventory
    return mainConversationNotices(userId, sql`
      with catalog as (
        select c.id, c.name, count(*) over (partition by c.name) as same_label
        from agent_school_inventories current_term
        cross join lateral jsonb_to_recordset(current_term.courses) as c(id text, name text)
        where current_term.id=${id}::uuid and current_term.user_id=${userId}::uuid
          and not exists(select 1 from agent_school_inventories seen
            where seen.user_id=current_term.user_id and seen.term_id=current_term.term_id
              and seen.id<>current_term.id)
      ), past as (
        select old.term_id, rule.id as rule_id, course.id, course.name,
          left(regexp_replace(rule.definition->>'instruction', '[[:space:]]+', ' ', 'g'), 160) as instruction
        from agent_automation_rules rule
        join agent_school_inventories old
          on old.user_id=rule.user_id and old.id=(rule.definition->'courseSource'->>'inventoryId')::uuid
        cross join lateral jsonb_to_recordset(old.courses) as course(id text, name text)
        where rule.user_id=${userId}::uuid and rule.revoked_at is null and old.term_id<>${termId}
          and (rule.definition->'courseSource'->'courseIds') ? course.id
      ), suggestions as (
        select past.rule_id, past.id, past.name, past.term_id, past.instruction,
          count(*) as matches,
          string_agg(catalog.name || case when catalog.same_label > 1
            then '（课程编号 '||catalog.id||'）' else '' end, '、' order by catalog.name, catalog.id) as candidates
        from past join catalog on
          btrim(regexp_replace(btrim(past.name), '^[A-Za-z]{2,}[0-9]+[.][0-9]+[[:space:]]+', '')) =
          btrim(regexp_replace(btrim(catalog.name), '^[A-Za-z]{2,}[0-9]+[.][0-9]+[[:space:]]+', ''))
        group by past.rule_id, past.id, past.name, past.term_id, past.instruction
      )
      select gen_random_uuid() as id, '新学期课程规则建议' as summary,
        '已同步 '||${termName}||' 的课程。下面这些课可以接续以前的作业规则。'||E'\n\n'||
        string_agg('- '||name||' → '||candidates||
          case when matches>1 then '（请选教学班）' else '' end||
          '。可沿用的约定：'||instruction, E'\n' order by name, term_id, rule_id, id)||
        E'\n\n'||
        '可以在这里告诉我哪些课要沿用、作业做完怎么交。我会把新规则放在回复下供你确认。' as text
      from suggestions having count(*)>0
    `)
  }

  private newAssignmentsNotice(
    inventory: typeof agentSchoolInventories.$inferSelect,
    assignments: (typeof agentSchoolInventories.$inferSelect)['assignments'],
  ) {
    const { userId, termId, id, courses } = inventory
    const courseNames = new Map(courses.map((course) => [course.id, course.name]))
    const entries = assignments.map(({ courseId, assignmentId, title, sourceUrl }) => ({
      course_id: courseId,
      assignment_id: assignmentId,
      course_name: courseNames.get(courseId),
      title,
      source_url: sourceUrl,
      target_key: key({ courseId, assignmentId }),
    }))
    return mainConversationNotices(userId, sql`
      with history as (
        select assignments from agent_school_inventories
        where user_id=${userId}::uuid and term_id=${termId} and id<>${id}::uuid
      ), known as (
        select distinct previous->>'courseId' as course_id, previous->>'assignmentId' as assignment_id
        from history cross join lateral jsonb_array_elements(history.assignments) previous
      )
        select gen_random_uuid() as id, item.course_name||'有新作业' as summary,
          item.course_name||'有新作业：'||E'\n\n'||
          string_agg('- '||item.title||coalesce(' · '||item.source_url, ''), E'\n' order by item.title, item.assignment_id) as text
        from jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) as item(
          course_id text, assignment_id text, course_name text, title text, source_url text, target_key text
        )
        where exists(select 1 from history)
          and not exists(select 1 from known where known.course_id=item.course_id and known.assignment_id=item.assignment_id)
          and not exists(select 1 from agent_automation_runs run
            where run.user_id=${userId}::uuid and run.target_key=item.target_key)
        group by item.course_id, item.course_name
    `)
  }
  async initialize(userId: string, ruleId: string) {
    const [rule] = await this.deps.db
      .select()
      .from(agentAutomationRules)
      .where(and(eq(agentAutomationRules.userId, userId), eq(agentAutomationRules.id, ruleId)))
    if (!rule?.definition.courseSource || rule.revokedAt) return
    // 开启时只纳入精确批准的存量；下一次完整同步再接纳新作业。
    await executionTransaction(this.deps, userId, [
      this.discover(userId, rule.definition.courseSource.inventoryId, ruleId),
    ])
  }
  private discover(userId: string, inventoryId: string, ruleId?: string) {
    // 在持有账号锁时读取有效规则，覆盖同步取数期间的规则启用、换版和撤销。
    return sql`
      with inventory as (
        select term_id,assignments from agent_school_inventories
        where id=${inventoryId}::uuid and user_id=${userId}::uuid
      ), items as (
        select inventory.term_id, item.title, item."sourceUrl" as source_url, item."courseId" as course_id,
          'elearning:'||item."courseId"||':'||item."assignmentId" as target_key,
          jsonb_build_object('courseId',item."courseId",'assignmentId',item."assignmentId") as identity
        from inventory cross join lateral jsonb_to_recordset(inventory.assignments)
          as item("courseId" text,"assignmentId" text,title text,completed boolean,"sourceUrl" text)
        where not item.completed
      ), candidates as (
        select live.id as rule_id,live.family_id,live.conversation_id,
          item.target_key,item.title,item.source_url,item.identity,gen_random_uuid() as notice_id,
          row_number() over (partition by item.target_key order by live.created_at,live.id) as position
        from agent_automation_rules live
        cross join lateral (select live.definition->'courseSource' as source) settings
        join items item on item.term_id=settings.source->>'termId'
          and (settings.source->'courseIds') ? item.course_id
        join agent_school_inventories baseline on baseline.id=(settings.source->>'inventoryId')::uuid
          and baseline.user_id=live.user_id
        where live.user_id=${userId}::uuid and live.revoked_at is null
          ${ruleId ? sql`and live.id=${ruleId}::uuid` : sql``}
          and (not (baseline.assignments @> jsonb_build_array(item.identity))
            or settings.source->'includeExisting' @> jsonb_build_array(item.identity))
          and not exists(select 1 from agent_automation_runs existing
            where existing.user_id=live.user_id and existing.family_id=live.family_id
              and existing.target_key=item.target_key)
      ), ranked as (
        select item.*, item.position>1 or exists(select 1 from agent_automation_runs other
          where other.user_id=${userId}::uuid and other.target_key=item.target_key
            and other.family_id<>item.family_id) as has_owner
        from candidates item
      ), inserted as (
        insert into agent_automation_runs(id,user_id,rule_id,family_id,target_key,source,status,reason)
        select gen_random_uuid(),${userId}::uuid,item.rule_id,item.family_id,item.target_key,
          item.identity||'{"kind":"elearning_assignment"}'::jsonb,
          case when item.has_owner then 'source_changed' else 'waiting' end,
          case when item.has_owner then '同一作业已归属另一规则，等待用户决定，未重复开工' else '新作业已纳入，等待指定设备与开始条件' end
        from ranked item
        on conflict do nothing returning user_id,rule_id,target_key,status,reason
      ) insert into agent_tasks(id,user_id,conversation_id,status,mode,messages,summary)
        select item.notice_id,inserted.user_id,item.conversation_id,'needs_input','preview',
          jsonb_build_array(jsonb_build_object('requestId',item.notice_id::text,'role','assistant','text',
            item.title||E'\n\n'||inserted.reason||E'\n\n'||coalesce(item.source_url,''))),
          case when inserted.status='source_changed' then '自动作业归属冲突，等待用户决定' else '发现新作业，等待开工条件' end
        from inserted join candidates item using (rule_id,target_key)
        on conflict do nothing
    `
  }
}
