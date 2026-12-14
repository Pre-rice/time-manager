import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import { tool } from 'ai'
import { z } from 'zod'
import {
  agentAutomationDefinitionSchema,
  agentAutomationDraftSchema,
  type AgentAutomationDraft,
  type ReviseAgentAutomationDraft,
} from '@tm/shared/contracts'
import { agentAutomationRules, agentTasks } from '../../db/schema.js'
import { NotFoundError, StateConflictError } from '../../lib/errors.js'
import type { AppDeps, AgentToolTarget } from '../../types.js'
import { resolveToolTarget } from './localTools.js'
import { automationRule, getAutomation } from './automationQueries.js'
import { taskRequirementsGuard } from './dispatch.js'
import { memoryContextGuard } from './context.js'

export const automationControlsSchema = z.object({ ruleId: z.uuid() })

export async function existingAutomationDraft(deps: AppDeps, userId: string, id: string) {
  const rule = await automationRule(deps, userId, id)
  return agentAutomationDraftSchema.parse({
    id: rule.id,
    ...(rule.previousId ? { previousId: rule.previousId } : {}),
    definition: rule.definition,
    target: rule.target,
  })
}

/** 模型只能提出未来规则，开启入口只接受用户所见的持久草稿。 */
export function createAutomationDraftTools(
  deps: AppDeps,
  userId: string,
  sourceText: string,
  target: AgentToolTarget | null,
  assertActive: () => void,
  taskId?: string,
) {
  return {
    ...(taskId
      ? {
          show_automation_controls: tool({
            description:
              '用户要求查看、编辑或停止一条已有自动规则时，在本轮回答下显示它的管理面板。先查实际规则及其唯一范围；如果多个教学班或规则都可能匹配，先问用户。面板沿用原来的编辑、撤销操作，本工具只显示，不改规则也不停止任务。',
            inputSchema: automationControlsSchema,
            execute: async ({ ruleId }) => {
              assertActive()
              await automationRule(deps, userId, ruleId)
              assertActive()
              return { ruleId }
            },
          }),
          resolve_course_assignment_owner: tool({
            description:
              '用户明确指定某作业归属哪条现有课程规则时使用；先read_automation核对真实规则、作业及冲突。本工具只调整未开工归属并关闭其他待开工实例，不创建新规则、不重做已开始或完成作业、不修改预算和学校提交权限。不能自行替用户决定。',
            inputSchema: z.strictObject({
              source: agentAutomationDefinitionSchema.shape.source.unwrap(),
              ruleId: z.uuid(),
            }),
            execute: async ({ source, ruleId }) => {
              assertActive()
              const { AgentCourseAutomations } = await import('./courseAutomations.js')
              const result = await new AgentCourseAutomations(deps).resolveOwner(
                userId,
                source,
                ruleId,
                taskId,
              )
              assertActive()
              return result
            },
          }),
        }
      : {}),
    set_automation_draft: tool({
      description:
        '生成单次或持续课程规则草稿，绝不登记或立即执行。须先明确时间窗口、处理要求、输出位置及每份模型步骤额度。课程规则先用get_school_inventory读取真实学期、课程与完整存量，courseSource须给出精确范围、用户选定的存量、周期额度和学校提交方式；缺一先追问，不能默认自动提交。设备目录和权限固定为本轮选择。修改旧规则先查真实id，previousId只用于明确修订。草稿在回答下核对，由用户点击开启。',
      inputSchema: z.strictObject({
        instruction: agentAutomationDefinitionSchema.shape.instruction,
        outputPath: z.string().trim().min(1).max(4_000),
        startAt: z.iso.datetime({ offset: true }),
        startBefore: z.iso.datetime({ offset: true }).nullable(),
        modelSteps: z.number().int().positive().safe(),
        source: agentAutomationDefinitionSchema.shape.source,
        courseSource: agentAutomationDefinitionSchema.shape.courseSource,
        previousId: z.uuid().optional(),
      }),
      execute: async ({ previousId, ...value }) => {
        assertActive()
        if (!target) throw new StateConflictError('请先选择自动处理的设备与工作区', {})
        await resolveToolTarget(deps, userId, undefined, target)
        const definition = agentAutomationDefinitionSchema.parse({
          ...value,
          sourceText,
          allowedAction: 'prepare_local',
          executionTarget: { deviceId: target.deviceId, workspaceId: target.workspaceId },
        })
        const { AgentCourseAutomations, validateAutomationRevision } =
          await import('./courseAutomations.js')
        if (previousId) {
          const previous = await automationRule(deps, userId, previousId)
          validateAutomationRevision(previous.definition, definition)
        }
        await new AgentCourseAutomations(deps).validate(userId, definition)
        assertActive()
        return agentAutomationDraftSchema.parse({
          id: randomUUID(),
          ...(previousId ? { previousId } : {}),
          definition,
          target,
        })
      },
    }),
  }
}

export class AgentAutomationDraftsService {
  constructor(private readonly deps: AppDeps) {}

  private async row(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, userId), eq(agentTasks.id, id)))
    if (!row?.automationDraft) throw new NotFoundError('自动规则草稿', id)
    return row
  }

  async state(userId: string, draft: AgentAutomationDraft) {
    const [saved] = await this.deps.db
      .select({ id: agentAutomationRules.id })
      .from(agentAutomationRules)
      .where(and(eq(agentAutomationRules.userId, userId), eq(agentAutomationRules.id, draft.id)))
    return { draft, saved: saved ? await getAutomation(this.deps, userId, saved.id) : null }
  }

  async revise(userId: string, taskId: string, input: ReviseAgentAutomationDraft) {
    const row = await this.row(userId, taskId)
    const old = row.automationDraft!
    if (old.id === input.id) {
      if (!isDeepStrictEqual(old.definition, input.definition))
        throw new StateConflictError('同一草稿标识不能用于不同修改', {})
      return
    }
    if (
      input.definition.sourceText !== old.definition.sourceText ||
      !isDeepStrictEqual(input.definition.source, old.definition.source) ||
      !isDeepStrictEqual(
        input.definition.courseSource && {
          termId: input.definition.courseSource.termId,
          courseIds: input.definition.courseSource.courseIds,
          inventoryId: input.definition.courseSource.inventoryId,
        },
        old.definition.courseSource && {
          termId: old.definition.courseSource.termId,
          courseIds: old.definition.courseSource.courseIds,
          inventoryId: old.definition.courseSource.inventoryId,
        },
      ) ||
      !isDeepStrictEqual(input.definition.executionTarget, old.definition.executionTarget)
    )
      throw new StateConflictError('来源与设备不能通过草稿编辑替换，请继续对话', {})
    await resolveToolTarget(this.deps, userId, undefined, old.target)
    const { AgentCourseAutomations } = await import('./courseAutomations.js')
    await new AgentCourseAutomations(this.deps).validate(userId, input.definition)
    const saved = (await this.state(userId, old)).saved
    const draft: AgentAutomationDraft = {
      ...old,
      id: input.id,
      definition: input.definition,
      ...(saved ? { previousId: saved.rule.id } : {}),
    }
    const [, updated] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.deps.db
        .update(agentTasks)
        .set({
          automationDraft: draft,
          activity: sql`${agentTasks.activity} || ${JSON.stringify([
            {
              id: randomUUID(),
              at: new Date().toISOString(),
              kind: 'completed',
              label: '自动规则草稿已修订',
              details: { previous: old, draft },
            },
          ])}::jsonb`,
        })
        .where(
          and(
            eq(agentTasks.userId, userId),
            eq(agentTasks.id, taskId),
            sql`date_trunc('milliseconds', ${agentTasks.updatedAt}) = ${input.clientUpdatedAt}::timestamptz`,
            eq(agentTasks.automationDraft, old),
            sql`${agentTasks.status} in ('needs_input','preview','verified')`,
            taskRequirementsGuard(userId, taskId),
            memoryContextGuard(taskId, userId),
          ),
        )
        .returning({ id: agentTasks.id }),
    ])
    if (!updated.length)
      throw new StateConflictError('规则草稿、要求或适用约定已变化，请继续对话重新核对', {})
  }

  async confirm(userId: string, taskId: string, draftId: string) {
    const row = await this.row(userId, taskId)
    const draft = row.automationDraft!
    if (draft.id !== draftId) throw new StateConflictError('草稿已修订，未开启旧版本', {})
    const { AgentAutomationsService } = await import('./automations.js')
    const service = new AgentAutomationsService(this.deps)
    await service.create(
      userId,
      {
        id: draft.id,
        ...(draft.previousId ? { previousId: draft.previousId } : {}),
        ...(row.conversationId ? { conversationId: row.conversationId } : {}),
        definition: draft.definition,
      },
      { taskId, draft },
    )
    return service
  }
}
