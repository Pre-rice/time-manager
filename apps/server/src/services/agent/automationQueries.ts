import { and, desc, eq, sql } from 'drizzle-orm'
import { tool } from 'ai'
import { z } from 'zod'
import { agentAutomationRuleSchema, agentAutomationRunSchema } from '@tm/shared/contracts'
import { agentAutomationRules, agentAutomationRuns } from '../../db/schema.js'
import { NotFoundError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { AgentCourseAutomations } from './courseAutomations.js'

const publicRule = (row: typeof agentAutomationRules.$inferSelect) =>
  agentAutomationRuleSchema.parse(JSON.parse(JSON.stringify(row)))
const publicRun = (row: typeof agentAutomationRuns.$inferSelect) =>
  agentAutomationRunSchema.parse(JSON.parse(JSON.stringify(row)))

export async function automationRule(deps: AppDeps, userId: string, id: string) {
  const [row] = await deps.db
    .select()
    .from(agentAutomationRules)
    .where(and(eq(agentAutomationRules.userId, userId), eq(agentAutomationRules.id, id)))
  if (!row) throw new NotFoundError('自动规则', id)
  return row
}

export async function getAutomation(deps: AppDeps, userId: string, id: string) {
  const rule = await automationRule(deps, userId, id)
  const runs = await deps.db
    .select()
    .from(agentAutomationRuns)
    .where(and(eq(agentAutomationRuns.userId, userId), eq(agentAutomationRuns.ruleId, id)))
    .orderBy(desc(agentAutomationRuns.createdAt))
    .limit(20)
  const budget = rule.definition.courseSource?.budget
  let budgetUsage: { startsAt: string; endsAt: string; used: number } | undefined
  if (budget) {
    const width = budget.periodHours * 3_600_000
    const start =
      Date.parse(budget.startsAt) +
      Math.max(0, Math.floor((Date.now() - Date.parse(budget.startsAt)) / width)) * width
    const end = start + width
    if (!Number.isFinite(end) || !Number.isFinite(+new Date(end)))
      throw new ValidationError('预算周期超出有效日期范围', null)
    const [{ used } = { used: 0 }] = await deps.db
      .select({ used: sql<number>`count(*)::int` })
      .from(agentAutomationRuns)
      .where(
        and(
          eq(agentAutomationRuns.userId, userId),
          eq(agentAutomationRuns.familyId, rule.familyId),
          sql`${agentAutomationRuns.startedAt} >= ${new Date(start)} and ${agentAutomationRuns.startedAt} < ${new Date(end)}`,
        ),
      )
    budgetUsage = {
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(end).toISOString(),
      used,
    }
  }
  return {
    rule: publicRule(rule),
    runs: runs.map(publicRun),
    ...(budgetUsage ? { budgetUsage } : {}),
  }
}

export async function listAutomations(deps: AppDeps, userId: string, offset = 0) {
  const rows = await deps.db
    .select()
    .from(agentAutomationRules)
    .where(eq(agentAutomationRules.userId, userId))
    .orderBy(desc(agentAutomationRules.createdAt), desc(agentAutomationRules.id))
    .offset(offset)
    .limit(21)
  return {
    rules: rows.slice(0, 20).map(publicRule),
    nextOffset: rows.length > 20 ? offset + 20 : null,
  }
}

/** 查询不导入运行驱动，避免模型服务与调度器循环初始化，也不在查询时唤起任务。 */
export function createAutomationReadTools(
  deps: AppDeps,
  userId: string,
  read: <T>(work: () => Promise<T>) => Promise<T>,
) {
  const snapshots = new Map<string, { content: string; capturedAt: string }>()
  return {
    get_school_inventory: tool({
      description:
        '为课程持续规则读取完整学校同步保存的存量清单。首次省略termId与inventoryId，读取最近一次完整同步保存的清单；续页必须使用返回的id作为inventoryId并填写nextOffset。规则里的termId使用清单实际返回的eLearning学期编号。completed为true的作业不能纳入存量。查询待交作业使用list_tasks。',
      inputSchema: z.strictObject({
        termId: z.string().min(1).optional(),
        inventoryId: z.uuid().optional(),
        offset: z.number().int().nonnegative().default(0),
      }),
      execute: ({ termId, inventoryId, offset }) =>
        read(() => new AgentCourseAutomations(deps).latest(userId, termId, offset, inventoryId)),
    }),
    list_automations: tool({
      description:
        '分页查看当前账号自动规则的索引。instructionPreview只是摘要，detailsOmitted表示授权、设备和执行状态须用read_automation按真实id续读；nextOffset非空须继续查询。查询不触发执行，旧规则不构成本轮新授权。',
      inputSchema: z.strictObject({ offset: z.number().int().nonnegative().default(0) }),
      execute: ({ offset }) =>
        read(async () => {
          const page = await listAutomations(deps, userId, offset)
          return {
            ...page,
            rules: page.rules.map((rule) => ({
              id: rule.id,
              familyId: rule.familyId,
              previousId: rule.previousId,
              version: rule.version,
              instructionPreview: rule.definition.instruction.slice(0, 160),
              startAt: rule.definition.startAt,
              startBefore: rule.definition.startBefore,
              revokedAt: rule.revokedAt,
              detailsOmitted: true,
            })),
          }
        }),
    }),
    read_automation: tool({
      description:
        '按真实规则id分段读取完整授权、来源和近期20次触发实例的真实状态及等待原因。content是capturedAt时刻的同一份JSON快照，offset首次省略，此后按nextOffset续读；为空才读完。重新从offset=0读取可刷新状态。finished仅代表这轮结束，不等于完成或提交作业。',
      inputSchema: z.strictObject({
        id: z.uuid(),
        offset: z.number().int().nonnegative().default(0),
      }),
      execute: ({ id, offset }) =>
        read(async () => {
          if (offset === 0)
            snapshots.set(id, {
              content: JSON.stringify(await getAutomation(deps, userId, id)),
              capturedAt: new Date().toISOString(),
            })
          const snapshot = snapshots.get(id)
          if (!snapshot)
            throw new ValidationError('请先从起点读取规则，再按返回的nextOffset续读', { id })
          const { content, capturedAt } = snapshot
          if (offset > content.length)
            throw new ValidationError('规则读取位置超过总长度，请从起点重新读取', {
              offset,
              totalCharacters: content.length,
            })
          let end = Math.min(offset + 8_000, content.length)
          const page = () => ({
            id,
            capturedAt,
            offset,
            totalCharacters: content.length,
            nextOffset: end < content.length ? end : null,
            content: content.slice(offset, end),
          })
          while (JSON.stringify(page()).length > 22_000)
            end = offset + Math.floor((end - offset) / 2)
          return page()
        }),
    }),
  }
}
