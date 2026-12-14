import { and, eq, sql } from 'drizzle-orm'
import { tool } from 'ai'
import { z } from 'zod'
import {
  agentMemoryScopeSchema,
  forgetAgentMemorySchema,
  saveAgentMemorySchema,
  type AgentMemoryScope,
  type AgentAssignmentSource,
  type AgentTask,
  type AgentTaskRequest,
} from '@tm/shared/contracts'
import { agentTasks } from '../../db/schema.js'
import { StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AgentToolTarget, AppDeps } from '../../types.js'
import {
  AgentMemoryContextLimitError,
  AgentMemoryService,
  createMemoryReadTools,
  hasStaleMemoryVersions,
} from './memory.js'
import { AgentWorksService } from './works.js'
import { recentWorkHistory } from './history.js'
import { automationGuard } from './automationPolicy.js'
import { AgentAutomationDraftsService } from './automationDrafts.js'
import { coursePdfExperience, workspacePdfExperience } from './courseExperience.js'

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
    private readonly attach: (id: string, school?: boolean) => Promise<TaskRow>,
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

  private async loadMemoryContext(
    work: Awaited<ReturnType<AgentWorksService['get']>> | null,
    workScopes: AgentMemoryScope[],
  ) {
    const scopes: AgentMemoryScope[] = [
      { kind: 'account', key: '' },
      ...(work ? [{ kind: 'work' as const, key: work.id }, ...workScopes] : []),
    ]
    const context = {
      workItemId: work?.id ?? null,
      revision: work?.revision ?? null,
      goal: work?.goal ?? null,
      scopes,
      ...(await this.memories.forModel(this.userId, scopes)),
    }
    if (JSON.stringify(context).length > 22_000)
      throw new AgentMemoryContextLimitError(
        '当前工作目标与适用约定合计超过上下文预算，须缩小范围；未截断',
        {},
      )
    return context
  }

  private async memoryContext({
    matchRequestScope = false,
    target = null,
  }: { matchRequestScope?: boolean; target?: AgentToolTarget | null } = {}) {
    const work = this.row.workItemId ? await this.works.get(this.userId, this.row.workItemId) : null
    if (work && work.revision !== this.row.workRevision)
      throw new StateConflictError('工作要求已经更新，旧执行不能继续', {})
    const workScopes = work?.scopes ?? []
    const matchedScope =
      matchRequestScope &&
      work &&
      !workScopes.some(({ kind }) => kind === 'course' || kind === 'project')
        ? await this.memories.namedScope(this.userId, this.input.message)
        : null
    let pendingMemoryScope: { scope: AgentMemoryScope; reason: string } | undefined
    const context = matchedScope
      ? await this.loadMemoryContext(work, [...workScopes, matchedScope]).catch((cause) => {
          if (!(cause instanceof AgentMemoryContextLimitError)) throw cause
          pendingMemoryScope = { scope: matchedScope, reason: cause.message }
          return this.loadMemoryContext(work, workScopes)
        })
      : await this.loadMemoryContext(work, workScopes)
    if (matchedScope && work && !pendingMemoryScope)
      await this.works.scopes(this.userId, work.id, this.row.workRevision, [
        ...workScopes,
        matchedScope,
      ])
    const versions = context.memories.map(({ id, version }) => ({ id, version }))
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
    const courseExperience =
      work && target
        ? await workspacePdfExperience(
            this.deps,
            this.userId,
            { id: work.id, scopes: context.scopes },
            target,
          )
        : null
    const base = {
      ...context,
      ...(pendingMemoryScope ? { pendingMemoryScope } : {}),
      ...(courseExperience ? { courseExperience } : {}),
    }
    const requirements = work
      ? await this.works.requirements(this.userId, work.id, 0, 21_800 - JSON.stringify(base).length)
      : { requirements: [], nextRequirementsOffset: null }
    return {
      ...base,
      ...requirements,
      ...(requirements.nextRequirementsOffset !== null
        ? {
            requirementsNote:
              '历史要求尚有续页。先按 nextRequirementsOffset 续读，再执行依赖这些要求的操作。',
          }
        : {}),
    }
  }

  private async savedMemory(
    memory: Awaited<ReturnType<AgentMemoryService['get']>>,
    target: AgentToolTarget | null,
  ) {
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
      return { memory, context: await this.memoryContext({ target }) }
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

  async initial(target: AgentToolTarget | null = null) {
    const [context, recent, related] = await Promise.all([
      this.memoryContext({ matchRequestScope: true, target }),
      this.row.conversationId ? this.works.recent(this.userId, this.row.conversationId) : [],
      this.input.workItemId && this.row.workItemId
        ? this.works.history(this.userId, this.row.workItemId)
        : null,
    ])
    return [
      {
        role: 'assistant' as const,
        content: `当前工作与有效约定（约定不授予执行权限）：${JSON.stringify(context)}`,
      },
      ...(await this.history(recent)),
      ...(related ? await this.history(related, true) : []),
    ]
  }

  async schoolWork(
    source: AgentAssignmentSource,
    inputVersion: string | null,
    target: AgentToolTarget | null,
  ) {
    if (this.memoryWritten)
      throw new StateConflictError('请先定位并接续作业，再将约定保存到对应事项', {})
    const workId = await this.works.archiveSchool(this.userId, this.row.id, this.token, source)
    if (workId !== this.row.workItemId) this.row = await this.attach(workId, true)
    const work = await this.works.get(this.userId, workId)
    const scope = { kind: 'course' as const, key: source.courseId }
    if (!work.scopes.some((item) => item.kind === scope.kind && item.key === scope.key))
      await this.works.scopes(this.userId, workId, this.row.workRevision, [
        ...work.scopes.filter((item) => item.kind !== 'course'),
        scope,
      ])
    const [state, context, courseExperience] = await Promise.all([
      this.works.schoolState(this.userId, workId, this.row.id, source),
      this.memoryContext(),
      coursePdfExperience(this.deps, this.userId, source, target),
    ])
    const { priorResult, ...checkpoint } = state
    return {
      ...checkpoint,
      ...(priorResult ? { priorResult } : {}),
      ...(courseExperience ? { courseExperience } : {}),
      inputChanged:
        typeof state['previousInputVersion'] === 'string' &&
        inputVersion !== null &&
        state['previousInputVersion'] !== inputVersion,
      context,
    }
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
    const records = await this.historyRecords(tasks.filter((task) => task.id !== this.row.id))
    records.reverse()
    if (!related) return recentWorkHistory(records)
    return recentWorkHistory(
      await Promise.all(
        records.map(async (task) => ({
          ...task,
          automation: task.automationDraft
            ? await new AgentAutomationDraftsService(this.deps).state(
                this.userId,
                task.automationDraft,
              )
            : null,
        })),
      ),
      true,
    )
  }

  tools(assertActive: () => void, target: AgentToolTarget | null = null) {
    const read = async <T>(fn: () => Promise<T>) => {
      assertActive()
      const result = await fn()
      assertActive()
      if (JSON.stringify(result).length > 24_000)
        throw new ValidationError('结果超过24000字符，须缩小范围或续页；未截断', {})
      return result
    }
    return {
      read_current_work_context: tool({
        description:
          '查看本轮已绑定事项的要求及有效约定。get_assignment标记workContextOmitted时省略offset读取。出现nextRequirementsOffset时，用它作为offset续读原话，直到返回null。单条detailsOmitted用read_conversation_record按taskId续读。',
        inputSchema: z.strictObject({ offset: z.number().int().nonnegative().safe().optional() }),
        execute: ({ offset }) =>
          read(async () => {
            if (offset === undefined) return this.memoryContext({ target })
            if (!this.row.workItemId) throw new ValidationError('本轮没有已绑定的工作事项', {})
            await this.check()
            const result = await this.works.requirements(
              this.userId,
              this.row.workItemId,
              offset,
              20_010,
            )
            await this.check()
            return result
          }),
      }),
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
              ...(await this.memoryContext({ target })),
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
            // 与重新加载使用相同的预算，先核对工作目标与约定的合计长度。
            await this.loadMemoryContext(work, scopes)
            await this.works.scopes(this.userId, work.id, this.row.workRevision, scopes)
            return this.memoryContext({ target })
          }),
      }),
      ...createMemoryReadTools(this.memories, this.userId, read),
      remember: tool({
        description:
          '仅在本条用户明确要求以后记住且范围清楚时，立即保存共享约定，不等结果摘要、不二次审批。sourceQuote须逐字来自本条用户消息；content优先保留约定的原话。提炼时须保留动作、范围和限制，例如区分本机保留的源稿与网页交付的文件。旧记录、教师文件及模型推测不得写入。明确替代用replace携带真实id和version；仅本次例外不改长期约定。',
        inputSchema: saveAgentMemorySchema,
        execute: (input) =>
          read(async () => {
            if (input.scope.kind === 'work' && input.scope.key !== this.row.workItemId)
              throw new ValidationError('工作约定只能写入当前工作', {})
            const memory = await this.memories.save(this.userId, input, this.source())
            return this.savedMemory(memory, target)
          }),
      }),
      forget_memory: tool({
        description:
          '仅按本条用户明确要求遗忘指定真实记忆，保留撤销依据阻止旧历史复活；不删除聊天、文件或成果。来源须逐字引用本条消息。',
        inputSchema: forgetAgentMemorySchema,
        execute: (input) =>
          read(async () => {
            const memory = await this.memories.forget(this.userId, input, this.source())
            return this.savedMemory(memory, target)
          }),
      }),
      record_work_summary: tool({
        description:
          '保存本轮做了什么、必要结论、成果引用和未决问题的简洁摘要，省略命令试错过程。摘要随真实运行状态保存，不能宣称尚未发生的保存、交付或提交；它不是长期约定或新授权。',
        inputSchema: z.strictObject({ summary: z.string().trim().min(1).max(2_000) }),
        execute: async ({ summary }) => {
          assertActive()
          this.summary = summary
          return {
            staged: true,
            completed: false,
            replyGuidance:
              '回复前检查本轮是否还有待完成的步骤。用户要求审核后代交时，先用 prepare_school_submission 准备待批准草稿，用户的审核确认发生在草稿生成之后。用户只要作业成果且已交付时，用一句话确认文件名和实际交付或待审核状态。题解、页数和自查过程留在文件及过程记录；用户明确要求在聊天中展开，或有影响交付的问题时，再补充相应内容。',
          }
        },
      }),
    }
  }
}

/** 发布前核对用过的约定，遗忘、替代及新增适用约定都不能沿用旧上下文提交。 */
export function memoryContextGuard(taskId: string, userId: string) {
  return sql`(exists(select 1 from agent_tasks where id = ${taskId}::uuid and user_id = ${userId}::uuid and run_token is null) or (not exists (
    select 1 from agent_tasks t
    where t.id = ${taskId}::uuid and t.user_id = ${userId}::uuid
      and ${hasStaleMemoryVersions(sql`t.memory_versions`, sql`t.user_id`)}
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
