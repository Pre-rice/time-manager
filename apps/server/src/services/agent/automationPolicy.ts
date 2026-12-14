import { and, eq, sql } from 'drizzle-orm'
import type { AgentAutomationDefinition } from '@tm/shared/contracts'
import { agentAutomationRules, agentAutomationRuns } from '../../db/schema.js'
import { StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'

/** 调度结果已过时；主动请求仍收到正常的状态冲突响应。 */
export class AutomaticStartConflict extends StateConflictError {
  constructor() {
    super('自动运行标识只接受已到期且有效的原规则要求', {})
  }
}

/** 调度与请求校验共用同一份原规则要求，输出位置同样属于用户授权。 */
export function automaticInstruction(definition: AgentAutomationDefinition) {
  return (
    definition.instruction + (definition.outputPath ? `\n输出位置：${definition.outputPath}` : '')
  )
}

/** 手动任务不受规则约束；自动任务必须始终拥有原规则资格。 */
export function automationGuard(userId: string, taskId: string, allowFinished = false) {
  return sql`(not exists(select 1 from agent_automation_runs ar where ar.id = ${taskId}::uuid and ar.user_id = ${userId}::uuid)
    or exists(select 1 from agent_automation_runs ar join agent_automation_rules rule on rule.id = ar.rule_id and rule.user_id = ar.user_id
      where ar.id = ${taskId}::uuid and ar.user_id = ${userId}::uuid and rule.revoked_at is null
        and (ar.status in ('starting','running') or (${allowFinished} and ar.status='finished')) and ar.started_at is not null
        and ((rule.definition->'source' is null and ar.source is null) or (ar.input_snapshot is not null
          and ar.input_snapshot->>'version' = ar.latest_snapshot->>'version'
          and ar.latest_snapshot->>'completed' = 'false' and ar.latest_snapshot->>'lockedForUser' = 'false'))))`
}

export async function automaticPolicy(deps: AppDeps, userId: string, taskId: string) {
  const [row] = await deps.db
    .select({ rule: agentAutomationRules, source: agentAutomationRuns.source })
    .from(agentAutomationRuns)
    .innerJoin(
      agentAutomationRules,
      and(
        eq(agentAutomationRules.id, agentAutomationRuns.ruleId),
        eq(agentAutomationRules.userId, agentAutomationRuns.userId),
      ),
    )
    .where(and(eq(agentAutomationRuns.id, taskId), eq(agentAutomationRuns.userId, userId)))
  return row
    ? {
        ...row.rule,
        definition: { ...row.rule.definition, ...(row.source ? { source: row.source } : {}) },
      }
    : null
}

/** 允许动作决定工具可见性，不仅靠提示词禁止写业务数据或扩大自动授权。 */
export function automaticTools<T extends Record<string, unknown>>(tools: T, courseRule = false) {
  const forbidden = new Set([
    'continue_work_item',
    'remember',
    'forget_memory',
    'set_event_plan',
    'set_automation_draft',
    'show_automation_controls',
    'resolve_course_assignment_owner',
    'prepare_school_submission',
    'delete_assignment_material',
  ])
  if (courseRule) forbidden.delete('prepare_school_submission')
  return Object.fromEntries(Object.entries(tools).filter(([key]) => !forbidden.has(key))) as T
}
