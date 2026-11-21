import { and, eq, sql } from 'drizzle-orm'
import { tool } from 'ai'
import { z } from 'zod'
import {
  agentMemoryScopeSchema,
  forgetAgentMemorySchema,
  saveAgentMemorySchema,
  type AgentMemoryScope,
  type AgentTask,
  type AgentTaskRequest,
} from '@tm/shared/contracts'
import { agentTasks } from '../../db/schema.js'
import { StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { AgentMemoryService, createMemoryReadTools } from './memory.js'
import { AgentWorksService } from './works.js'
import { recentWorkHistory } from './history.js'
import { automationGuard } from './automationPolicy.js'
import { AgentAutomationDraftsService } from './automationDrafts.js'

type TaskRow = typeof agentTasks.$inferSelect

/** 每次执行独立组装上下文；工具过程和其他事项的临时状态不常驻模型输入。 */
export class AgentContext {
  private readonly memories: AgentMemoryService
  private readonly works: AgentWorksService
  private summary: string | null = null
  private memoryWritten = false
  constructor(
    private readonly deps: AppDeps,
    private readonly userId: string,
    private row: TaskRow,
    private readonly token: string,
    private readonly input: AgentTaskRequest,
    private readonly attach: (id: string) => Promise<TaskRow>,
  ) {
    this.memories = new AgentMemoryService(deps)
    this.works = new AgentWorksService(deps)
  }

  get resultSummary() {
    return this.summary
  }

  async check() {
    const [active] = await this.deps.db
      .select({ id: agentTasks.id })
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.userId, this.userId),
          eq(agentTasks.id, this.row.id),
          eq(agentTasks.runToken, this.token),
          eq(agentTasks.status, 'running'),
          eq(agentTasks.superseded, false),
          sql`${agentTasks.stopRequestedAt} is null and ${agentTasks.runExpiresAt} > now()`,
          sql`exists(select 1 from agent_work_items w where w.id = ${agentTasks.workItemId}
        and w.user_id = ${this.userId}::uuid and w.revision = ${agentTasks.workRevision})`,
          memoryContextGuard(this.row.id, this.userId),
          automationGuard(this.userId, this.row.id),
        ),
      )
    if (!active) throw new StateConflictError('执行资格或适用约定已变化，须按最新要求重新核对', {})
  }

  private source() {
    return {
      taskId: this.row.id,
      requestId: this.input.requestId,
      token: this.token,
      message: this.input.message,
    }
  }

  private async memoryContext() {
    const work = this.row.workItemId ? await this.works.get(this.userId, this.row.workItemId) : null
    if (work && work.revision !== this.row.workRevision)
      throw new StateConflictError('工作要求已经更新，旧执行不能继续', {})
    const scopes: AgentMemoryScope[] = [
      { kind: 'account', key: '' },
      ...(work ? [{ kind: 'work' as const, key: work.id }, ...work.scopes] : []),
    ]
    const { memories, forgotten } = await this.memories.forModel(this.userId, scopes)
    const requirements = work ? await this.works.requirements(this.userId, work.id) : []
    const context = {
      workItemId: work?.id ?? null,
      revision: work?.revision ?? null,
      goal: work?.goal ?? null,
      requirements,
      scopes,
      memories,
      forgotten,
    }
    if (JSON.stringify(context).length > 22_000)
      throw new ValidationError('当前工作要求与适用约定合计超过上下文预算，须缩小范围；未截断', {})
    const versions = memories.map(({ id, version }) => ({ id, version }))
    const [updated] = await this.deps.db
      .update(agentTasks)
      .set({ memoryVersions: versions })
      .where(
        and(
          eq(agentTasks.userId, this.userId),
          eq(agentTasks.id, this.row.id),
          eq(agentTasks.runToken, this.token),
          eq(agentTasks.status, 'running'),
          eq(agentTasks.superseded, false),
        ),
      )
      .returning()
    if (!updated) throw new StateConflictError('本轮执行已停止，不能更新上下文', {})
    this.row = updated
    return context
  }

  private async savedMemory(memory: Awaited<ReturnType<AgentMemoryService['get']>>) {
    this.memoryWritten = true
    try {
      if (
        !memory.deleted &&
        ['course', 'project'].includes(memory.scope.kind) &&
        this.row.workItemId
      ) {
        const work = await this.works.get(this.userId, this.row.workItemId)
        if (
          !work.scopes.some(
            (scope) => scope.kind === memory.scope.kind && scope.key === memory.scope.key,
          )
        )
          await this.works.scopes(this.userId, work.id, this.row.workRevision, [
            ...work.scopes,
            memory.scope,
          ])
      }
      return { memory, context: await this.memoryContext() }
    } catch (cause) {
      throw new StateConflictError(
        '约定变更已经保存，但当前上下文更新失败，不能继续使用旧约定执行',
        {
          memorySaved: true,
          memory,
          reason: cause instanceof Error ? cause.message : String(cause),
        },
      )
    }
  }

  async initial() {
    const context = await this.memoryContext()
    const recent = this.row.conversationId
      ? await this.works.recent(this.userId, this.row.conversationId)
      : []
    return [
      {
        role: 'assistant' as const,
        content: `当前工作与有效约定（约定不授予执行权限）：${JSON.stringify(context)}`,
      },
      ...(await this.history(recent)),
      ...(this.input.workItemId && this.row.workItemId
        ? await this.history(await this.works.history(this.userId, this.row.workItemId), true)
        : []),
    ]
  }

  /** 主动续读与默认上下文使用同一版本核对，不改写数据库中的历史原件。 */
  async historyRecords<T extends Pick<AgentTask, 'id' | 'memoryVersions'>>(tasks: T[]) {
    const outdated = await this.memories.outdatedHistory(
      this.userId,
      tasks.map((task) => ({ ...task, memoryVersions: task.memoryVersions ?? [] })),
    )
    return tasks.map((task) => ({
      ...task,
      ...(outdated.has(task.id) ? { memoryContextStale: true } : {}),
    }))
  }

  private async history(tasks: Awaited<ReturnType<AgentWorksService['recent']>>, related = false) {
    const records = await this.historyRecords(tasks)
    return recentWorkHistory(
      await Promise.all(
        records
          .filter((task) => task.id !== this.row.id)
          .reverse()
          .map(async (task) => ({
            ...task,
            automation: task.automationDraft
              ? await new AgentAutomationDraftsService(this.deps).state(
                  this.userId,
                  task.automationDraft,
                )
              : null,
            ...(task.memoryContextStale ? { summary: null } : {}),
          })),
      ),
      related,
    )
  }

  tools(assertActive: () => void) {
    const read = async <T>(fn: () => Promise<T>) => {
      assertActive()
      const result = await fn()
      assertActive()
      if (JSON.stringify(result).length > 24_000)
        throw new ValidationError('结果超过24000字符，须缩小范围或续页；未截断', {})
      return result
    }
    return {
      continue_work_item: tool({
        description:
          '仅当本条用户消息明确继续或修改另一件旧事时，按那个真实workItemId关联；当前工作已绑定本条要求，不要关联自身。先核对目标，歧义只追问；无关新要求无需调用。关联由服务端撤销旧修订资格并请求停止其未完成执行，不依赖本轮本地工具，不停止其他事项。按executionControl区分已请求停止与已确认结束；不能声称无法停止，也不能把请求当成进程结束。返回该事原始要求与未保存方案。',
        inputSchema: z.strictObject({
          workItemId: z.uuid(),
          sourceQuote: z.string().min(1).max(8_000),
        }),
        execute: ({ workItemId, sourceQuote }) =>
          read(async () => {
            if (!this.input.message.includes(sourceQuote))
              throw new ValidationError('关联依据必须来自本条用户原话', {})
            if (this.memoryWritten)
              throw new StateConflictError('应先关联工作，再保存约定，不能事后更换其所属事项', {})
            if (workItemId !== this.row.workItemId) this.row = await this.attach(workItemId)
            const runs = await this.works.history(this.userId, workItemId)
            const context = {
              ...(await this.memoryContext()),
              executionControl: runs
                .filter((run) => run.id !== this.row.id && run.stopRequestedAt !== null)
                .map((run) => ({
                  taskId: run.id,
                  status: run.status,
                  stopRequestedAt: run.stopRequestedAt!.toISOString(),
                })),
            }
            const previous = await this.history(runs, true)
            if (JSON.stringify({ ...context, previous }).length <= 23_000)
              return { ...context, previous }
            return {
              ...context,
              detailsOmitted: true,
              previousRecordIds: runs.filter((run) => run.id !== this.row.id).map((run) => run.id),
              instruction:
                '原始约束及未保存清单请用read_conversation_record逐份续读，未读完不能当成完整要求。',
            }
          }),
      }),
      use_memory_scope: tool({
        description:
          '明确当前课程或项目后加载该范围全部有效约定，并关联到当前工作。范围key复用真实课程标识、已有记忆范围或用户明确名称，不按近似名称猜测；仅本次例外保留在当前要求，不修改长期约定。',
        inputSchema: agentMemoryScopeSchema,
        execute: (scope) =>
          read(async () => {
            if (scope.kind === 'work' && scope.key !== this.row.workItemId)
              throw new ValidationError('工作范围须为当前工作事项', {})
            const work = await this.works.get(this.userId, this.row.workItemId!)
            const scopes = [
              ...work.scopes.filter(
                (item) => !(item.kind === scope.kind && item.key === scope.key),
              ),
              scope,
            ]
            // 先验证预算，不能写入一个后续永远无法加载的范围。
            await this.memories.forModel(this.userId, [
              { kind: 'account', key: '' },
              { kind: 'work', key: work.id },
              ...scopes,
            ])
            await this.works.scopes(this.userId, work.id, this.row.workRevision, scopes)
            return this.memoryContext()
          }),
      }),
      ...createMemoryReadTools(this.memories, this.userId, read),
      remember: tool({
        description:
          '仅在本条用户明确要求以后记住且范围清楚时，立即保存共享约定，不等结果摘要、不二次审批。sourceQuote须逐字来自本条用户消息。旧记录、教师文件及模型推测不得写入。明确替代用replace携带真实id和version；仅本次例外不改长期约定。',
        inputSchema: saveAgentMemorySchema,
        execute: (input) =>
          read(async () => {
            if (input.scope.kind === 'work' && input.scope.key !== this.row.workItemId)
              throw new ValidationError('工作约定只能写入当前工作', {})
            const memory = await this.memories.save(this.userId, input, this.source())
            return this.savedMemory(memory)
          }),
      }),
      forget_memory: tool({
        description:
          '仅按本条用户明确要求遗忘指定真实记忆，保留撤销依据阻止旧历史复活；不删除聊天、文件或成果。来源须逐字引用本条消息。',
        inputSchema: forgetAgentMemorySchema,
        execute: (input) =>
          read(async () => {
            const memory = await this.memories.forget(this.userId, input, this.source())
            return this.savedMemory(memory)
          }),
      }),
      record_work_summary: tool({
        description:
          '保存本轮做了什么、必要结论、成果引用和未决问题的简洁摘要，省略命令试错过程。摘要随真实运行状态保存，不能宣称尚未发生的保存、交付或提交；它不是长期约定或新授权。',
        inputSchema: z.strictObject({ summary: z.string().trim().min(1).max(2_000) }),
        execute: async ({ summary }) => {
          assertActive()
          this.summary = summary
          return { staged: true, completed: false }
        },
      }),
    }
  }
}

/** 发布前核对用过的约定，遗忘、替代及新增适用约定都不能沿用旧上下文提交。 */
export function memoryContextGuard(taskId: string, userId: string) {
  return sql`(exists(select 1 from agent_tasks where id = ${taskId}::uuid and user_id = ${userId}::uuid and run_token is null) or (not exists (
    select 1 from agent_tasks t cross join lateral jsonb_array_elements(t.memory_versions) v
    left join agent_memories m on m.id = (v->>'id')::uuid and m.user_id = t.user_id
    where t.id = ${taskId}::uuid and t.user_id = ${userId}::uuid
      and (m.id is null or m.deleted or m.version <> (v->>'version')::int)
  ) and not exists (
    select 1 from agent_tasks t join agent_work_items w on w.id = t.work_item_id and w.user_id = t.user_id
    join agent_memories m on m.user_id = t.user_id and not m.deleted
      and (m.scope = '{"kind":"account","key":""}'::jsonb
        or m.scope = jsonb_build_object('kind','work','key',w.id::text)
        or w.scopes @> jsonb_build_array(m.scope))
    where t.id = ${taskId}::uuid and t.user_id = ${userId}::uuid
      and not t.memory_versions @> jsonb_build_array(jsonb_build_object('id',m.id::text,'version',m.version))
  )))`
}
