import { randomUUID } from 'node:crypto'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { ModelMessage } from 'ai'
import type { AgentQueryResponse, AgentPermission } from '@tm/shared/contracts'
import { agentTasks } from '../../db/schema.js'
import type { AppDeps, AgentModelState, AgentPendingCall } from '../../types.js'
import { StateConflictError, ValidationError } from '../../lib/errors.js'
import { runInBackground } from '../../lib/background.js'
import { FudanSyncService } from '../fudanSync.js'
import { JobsService, LEASE_MS as SYNC_LEASE_MS, type SchoolSyncScope } from '../jobs.js'
import { AgentExecutionsService } from './executions.js'
import { memoryContextGuard } from './context.js'
import { automationGuard } from './automationPolicy.js'
import { AgentMaterialDispatch } from './materialDispatch.js'
import { schoolTurn } from './schoolTurn.js'

type TaskRow = typeof agentTasks.$inferSelect

function toolNameOf(call: AgentPendingCall) {
  if (call.spec.kind === 'material_download') return 'download_assignment_file'
  return call.spec.kind === 'sync_fudan' ? 'sync_fudan' : 'local_tool'
}

/** 只比较程序报告的错误正文，避免把位置、Shell 包装或普通输出当成新诊断。 */
function commandDiagnostic(output: unknown) {
  const value = output as {
    outcome?: string
    result?: { type: string; value?: { exitCode?: number } }
    logs?: { stderr?: { text?: string }; stdout?: { text?: string } }
  } | null
  if (
    value?.outcome !== 'failed' ||
    value.result?.type !== 'run_command' ||
    !value.result.value?.exitCode
  )
    return null
  for (const log of [value.logs?.stderr?.text, value.logs?.stdout?.text]) {
    if (!log) continue
    // Python 和 Node 的异常末行使用 TypeError 等具体类型。保留类型，忽略堆栈位置。
    const exception = log.match(/^(?:[\w.]+)?(?:Error|Exception):[ \t]+[^\r\n]+$/gm)?.at(-1)
    if (exception) return exception.trim()
    const message = /(?:^|[ \t:])error:[ \t]*([^\r\n]+)/im.exec(log)?.[1]?.trim()
    if (message) return message
  }
  return null
}

export function taskRequirementsGuard(userId: string, id: string, allowFinishedAutomation = false) {
  return sql`exists(select 1 from agent_tasks t join agent_work_items w
    on w.id = t.work_item_id and w.user_id = t.user_id and w.revision = t.work_revision
    where t.id = ${id}::uuid and t.user_id = ${userId}::uuid and not t.superseded)
    and ${memoryContextGuard(id, userId)} and ${automationGuard(userId, id, allowFinishedAutomation)}`
}

export function addUsage(a: AgentQueryResponse['usage'], b: AgentQueryResponse['usage']) {
  const add = (x: number | null, y: number | null) => (x === null || y === null ? null : x + y)
  return {
    inputTokens: add(a.inputTokens, b.inputTokens),
    outputTokens: add(a.outputTokens, b.outputTokens),
    totalTokens: add(a.totalTokens, b.totalTokens),
  }
}

/** 外部工具前后只有数据库事实能驱动续接；网页断开不会重发命令。 */
export class AgentToolDispatch {
  private readonly executions: AgentExecutionsService
  constructor(private readonly deps: AppDeps) {
    this.executions = new AgentExecutionsService(deps)
  }

  private owned(row: TaskRow) {
    return and(eq(agentTasks.id, row.id), eq(agentTasks.userId, row.userId))!
  }

  async suspend(row: TaskRow, token: string, state: AgentModelState) {
    const starts = state.pending.map((call) => ({
      id: call.id,
      at: call.at,
      kind: 'tool_started',
      label: toolNameOf(call),
      toolCallId: call.toolCallId,
      step: state.stepOffset - 1,
      details: {
        input:
          call.spec.kind === 'local_tool'
            ? call.spec.operation
            : call.spec.kind === 'material_download'
              ? { materialId: call.spec.materialId, fileId: call.spec.fileId }
              : call.spec,
        ...(call.spec.kind === 'sync_fudan' ? {} : { executionId: call.id }),
      },
    }))
    const [, updated] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${row.userId}::uuid for update`),
      this.deps.db
        .update(agentTasks)
        .set({
          modelState: state,
          runExpiresAt: null,
          activity: sql`${agentTasks.activity} || ${JSON.stringify(starts)}::jsonb`,
        })
        .where(
          and(
            this.owned(row),
            eq(agentTasks.runToken, token),
            eq(agentTasks.status, 'running'),
            isNull(agentTasks.stopRequestedAt),
            sql`${agentTasks.runExpiresAt} > now()`,
            taskRequirementsGuard(row.userId, row.id),
          ),
        )
        .returning(),
    ])
    if (!updated[0]) throw new StateConflictError('执行已停止或要求变化，工具未派发', {})
    return updated[0]
  }

  /** 返回resumed时调用方才可启动新模型；CAS保证多个轮询和回执只唤醒一次。 */
  async advance(row: TaskRow, leaseMs: number): Promise<{ row: TaskRow; resumed: boolean }> {
    const state = row.modelState
    if (!state?.pending.length || row.status !== 'running' || row.runExpiresAt !== null)
      return { row, resumed: false }
    const [eligible] = await this.deps.db
      .select({ id: agentTasks.id })
      .from(agentTasks)
      .where(
        and(
          this.owned(row),
          isNull(agentTasks.stopRequestedAt),
          taskRequirementsGuard(row.userId, row.id),
        ),
      )
    const results = []
    let failures = state.consecutiveFailures
    let batchFailure: { value: unknown } | null = null
    let terminal: string | null = null
    const school = schoolTurn(row)
    const messages: ModelMessage[] = [...state.messages]
    const trace = [...state.trace]
    let plan = state.plan
    let intent = state.intent
    for (const call of state.pending) {
      const downloads = new AgentMaterialDispatch(this.deps)
      const requirements = taskRequirementsGuard(row.userId, row.id)
      const toolName = toolNameOf(call)
      const input =
        call.spec.kind === 'local_tool'
          ? call.spec.operation
          : call.spec.kind === 'material_download'
            ? { materialId: call.spec.materialId, fileId: call.spec.fileId }
            : call.spec
      const [known] = await this.deps.db
        .select({ id: agentTasks.id })
        .from(agentTasks)
        .where(
          and(
            this.owned(row),
            eq(agentTasks.runToken, row.runToken!),
            eq(agentTasks.status, 'running'),
          ),
        )
      if (!known) return this.current(row)
      // 重启后可能遇到旧版本留下的调用。取租约前复核，已在传输的附件走现有停止协议。
      if (
        eligible &&
        !terminal &&
        ((call.spec.kind === 'sync_fudan' &&
          school.sync !== 'tool' &&
          school.sync !== (call.spec.scope ?? 'full')) ||
          (call.spec.kind === 'material_download' && school.storedOnly))
      ) {
        terminal = '本轮学校读取范围不允许这项操作，已停止后续派发。'
        results.push({
          id: randomUUID(),
          at: new Date().toISOString(),
          kind: 'tool_failed',
          label: toolName,
          toolCallId: call.toolCallId,
          step: state.stepOffset - 1,
          details: { error: terminal },
        })
      }
      if (!eligible || terminal) {
        // 同步租约可能由手动入口或调度共用，停止对话仅取消后续处理。
        if (call.spec.kind === 'sync_fudan') continue
        if (call.spec.kind === 'material_download') {
          const stopped = await downloads.poll(
            row,
            { ...call, spec: call.spec },
            requirements,
            false,
          )
          if (stopped.status === 'waiting') return this.waiting(row, stopped.reason)
          continue
        }
        // 尚未派发的步骤无需创建；已有步骤则保留停止待确认。
        const execution = await this.existing(row.userId, call.id)
        if (
          execution &&
          !execution.endedAt &&
          !['invalidated', 'stopped'].includes(execution.status)
        ) {
          const stopping = await this.executions.stop(row.userId, call.id)
          if (!stopping.endedAt) return this.waiting(row, '已请求停止，等待设备确认进程范围结束')
        }
        continue
      }
      const guard = sql`exists(select 1 from agent_tasks t where t.id = ${row.id}::uuid and t.user_id = ${row.userId}::uuid
        and t.run_token = ${row.runToken}::uuid and t.status = 'running' and t.stop_requested_at is null and t.run_expires_at is null)
        and ${taskRequirementsGuard(row.userId, row.id)}`
      let value: unknown
      let modelValue: unknown
      let failed: boolean
      if (call.permission?.status === 'pending') return this.waiting(row, '等待本次操作授权')
      if (call.permission?.status === 'denied') {
        failed = true
        value = {
          error: '用户拒绝本次操作。此操作没有执行，不得换工具绕过；可以继续处理其他已授权事项。',
        }
      } else if (call.spec.kind === 'sync_fudan') {
        const scope = call.spec.scope ?? 'full'
        if (
          trace.some(
            ({ name, output }) =>
              name === toolName && output && typeof output === 'object' && 'status' in output,
          )
        ) {
          failed = true
          value = {
            error: '本条用户消息已尝试同步，不能重复派发。请根据前一次结果继续或报告原因。',
          }
        } else if (!call.syncRunId) {
          await this.linkSync(row, state, call, guard, scope)
          return this.current(row)
        } else {
          const jobs = new JobsService(this.deps)
          let run = await jobs.readSyncRun(row.userId, call.syncRunId)
          if (
            run?.status === 'running' &&
            Date.parse(run.startedAt) + SYNC_LEASE_MS <= Date.now()
          ) {
            await jobs.reapExpiredLeases(row.userId, 'daily_sync')
            run = await jobs.readSyncRun(row.userId, call.syncRunId)
          }
          if (run?.status === 'running') return this.current(row)
          if (
            run?.scope === 'academic' ||
            run?.semesterDiscoveryPending ||
            (scope === 'full' && run?.scope === 'elearning')
          ) {
            await this.linkSync(row, state, call, guard, scope)
            return this.current(row)
          }
          failed = scope === 'elearning' ? !run?.elearningSucceeded : run?.status !== 'success'
          let reasons =
            failed && run
              ? await jobs.syncFailureReasons(
                  run.id,
                  scope === 'elearning' ? 'fudan_elearning' : undefined,
                )
              : []
          if (failed && run?.scope === 'full' && scope === 'elearning' && reasons.length === 0)
            reasons = await jobs.syncFailureReasons(run.id)
          const status = run?.status ?? 'unknown'
          value = {
            scope,
            status: failed ? (status === 'success' ? 'failed' : status) : 'success',
            ...(status === 'partial' && !failed ? { overallStatus: status } : {}),
            finishedAt: run?.finishedAt ?? null,
            stats: run?.stats ?? null,
            ...(failed
              ? {
                  error: run?.errorSummary ?? '未取得本次同步的成功结果。',
                  reasons,
                }
              : {}),
          }
        }
      } else if (call.spec.kind === 'material_download') {
        const downloaded = await downloads.poll(
          row,
          { ...call, spec: call.spec },
          requirements,
          true,
        )
        if (downloaded.status === 'waiting') return this.waiting(row, downloaded.reason)
        if (downloaded.status === 'interrupted') {
          terminal = downloaded.reason
          continue
        }
        if (downloaded.status === 'stopped') {
          terminal = '附件下载已停止，未继续本轮'
          continue
        }
        failed = downloaded.status === 'failed'
        value = downloaded.status === 'succeeded' ? downloaded.value : { error: downloaded.error }
        if (downloaded.status === 'succeeded') {
          const { id, name, contentType, size, sha256, state, downloadUrl } = downloaded.value
          // 模型只接收可直接用于导入的文件标识，执行记录保留原始回执。
          modelValue = { artifactId: id, name, contentType, size, sha256, state, downloadUrl }
        }
        if (downloaded.status === 'failed' && downloaded.terminal)
          terminal = JSON.stringify(downloaded.error)
      } else {
        if (!state.target) throw new StateConflictError('本地工具缺少已保存的目标设备，未派发', {})
        if (
          call.spec.kind === 'local_tool' &&
          call.spec.operation.type === 'run_command' &&
          call.spec.policy.approval === 'ask' &&
          !call.spec.approval
        ) {
          return this.permission(
            row,
            call.id,
            `command:${call.spec.policy.fileAccess}`,
            '此工作区要求命令逐次批准',
          )
        }
        let execution
        try {
          execution = await this.executions.create(
            row.userId,
            {
              id: call.id,
              workItemId: row.workItemId!,
              workRevision: row.workRevision,
              deviceId: state.target.deviceId,
              toolCallId:
                call.spec.kind === 'local_tool' && call.spec.approval
                  ? call.spec.approval.id
                  : call.toolCallId,
              spec: call.spec,
            },
            guard,
          )
        } catch (cause) {
          if (cause instanceof StateConflictError) {
            const current = await this.current(row)
            if (current.row.stopRequestedAt || current.row.superseded)
              return this.advance(current.row, leaseMs)
          }
          throw cause
        }
        if (
          ['queued', 'running', 'stop_requested'].includes(execution.status) ||
          (execution.status === 'unknown' && !execution.endedAt)
        )
          return this.waiting(row, execution.reason ?? null)
        if (!['succeeded', 'failed'].includes(execution.status) || !execution.result) {
          terminal = execution.reason ?? '工具结果未知或已失效，未自动重跑；需核对实际影响'
          continue
        }
        const result = execution.result
        const logs: Record<string, unknown> = {}
        if (result.toolResult?.type === 'run_command') {
          for (const stream of ['stdout', 'stderr'] as const) {
            try {
              logs[stream] = await this.executions.textOutput(
                row.userId,
                execution.id,
                stream,
                0,
                4_000,
              )
            } catch (cause) {
              if (!(cause instanceof ValidationError)) throw cause
              logs[stream] = {
                executionId: execution.id,
                stream,
                offset: 0,
                complete: false,
                error: cause.message,
              }
            }
          }
        }
        value = {
          executionId: execution.id,
          outcome: result.outcome,
          message: result.message,
          result: result.toolResult,
          ...(result.toolResult?.type === 'run_command' ? { logs } : {}),
          ...(execution.status === 'succeeded' && result.toolResult?.type === 'publish_file'
            ? { downloadUrl: `/api/v1/agent/artifacts/${execution.id}/download` }
            : {}),
        }
        failed = execution.status === 'failed'
        const errorKind = (result.toolResult?.value as { errorKind?: string } | undefined)
          ?.errorKind
        const scope = (result.toolResult?.value as { permissionScope?: string } | undefined)
          ?.permissionScope
        if (
          errorKind === 'permission' &&
          scope &&
          call.spec.kind === 'local_tool' &&
          call.spec.policy.approval === 'ask' &&
          call.spec.approval?.scope !== scope
        )
          return this.permission(row, call.id, scope, result.message, true)
        if (errorKind === 'permission' || errorKind === 'uncertain') terminal = result.message
      }
      if (failed) {
        plan = null
        intent = 'preview'
        batchFailure = { value }
      } else {
        failures = 0
        batchFailure = null
      }
      // 查询前由服务端发起的同步只写过程和结果，不生成虚假的模型工具消息。
      if (state.messages.length > 0 || call.spec.kind !== 'sync_fudan') {
        messages.push({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: call.toolCallId,
              toolName: call.modelToolName ?? toolName,
              output: {
                type: failed ? 'error-json' : 'json',
                value: JSON.parse(JSON.stringify(modelValue ?? value)),
              },
            },
          ],
        })
      }
      trace.push({
        name: toolName,
        input,
        output: value,
      })
      results.push({
        id: randomUUID(),
        at: new Date().toISOString(),
        kind: failed ? 'tool_failed' : 'tool_completed',
        label: toolName,
        toolCallId: call.toolCallId,
        step: state.stepOffset - 1,
        details: failed ? value : { output: value },
      })
    }
    // 同一响应的多个工具回执收齐后，模型才第一次有机会修正。
    if (!terminal && batchFailure) {
      const diagnostic = commandDiagnostic(batchFailure.value)
      if (diagnostic) {
        const previousSteps = new Set<number>()
        for (let index = row.activity.length - 1; index >= 0; index--) {
          const entry = row.activity[index]!
          if (!entry.toolCallId || entry.step === undefined) continue
          if (entry.kind === 'tool_completed') break
          if (entry.kind !== 'tool_failed') continue
          const previous = commandDiagnostic(entry.details)
          if (previous === diagnostic) previousSteps.add(entry.step)
        }
        // 有明确诊断的命令单独计数，后续工具参数错误不应继承这个计数。
        failures = 0
        if (previousSteps.size >= 2)
          terminal = `同一命令诊断已出现3次，已停止本轮：${diagnostic.slice(0, 400)}`
      } else failures++
      if (failures >= 3)
        terminal = `工具连续失败3次，已停止；最后错误：${JSON.stringify(batchFailure.value)}`
    }
    if (!eligible || terminal) {
      await this.deps.db
        .update(agentTasks)
        .set({
          // 停止可发生在本次读取之后，终态按写入时的数据库事实计算。
          status: sql`case when ${agentTasks.stopRequestedAt} is not null or ${agentTasks.superseded} then 'stopped' else 'interrupted' end`,
          runToken: null,
          modelState: null,
          error:
            terminal ??
            sql`case when ${agentTasks.stopRequestedAt} is not null or ${agentTasks.superseded}
              then '已确认工具结束；已发生的文件或外部影响须按实际结果核对。'
              else '要求或适用约定已变化，旧执行没有继续。' end`,
          activity: sql`${agentTasks.activity} || ${JSON.stringify(results)}::jsonb`,
        })
        .where(
          and(
            this.owned(row),
            eq(agentTasks.runToken, row.runToken!),
            eq(agentTasks.status, 'running'),
            isNull(agentTasks.runExpiresAt),
            eq(agentTasks.modelState, state),
          ),
        )
      return this.current(row)
    }
    const next: AgentModelState = {
      ...state,
      messages,
      pending: [],
      trace,
      plan,
      intent,
      consecutiveFailures: failures,
    }
    const [, claimed] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${row.userId}::uuid for update`),
      this.deps.db
        .update(agentTasks)
        .set({
          modelState: next,
          runToken: randomUUID(),
          runExpiresAt: new Date(Date.now() + leaseMs),
          error: null,
          activity: sql`${agentTasks.activity} || ${JSON.stringify(results)}::jsonb`,
        })
        .where(
          and(
            this.owned(row),
            eq(agentTasks.runToken, row.runToken!),
            eq(agentTasks.status, 'running'),
            isNull(agentTasks.runExpiresAt),
            isNull(agentTasks.stopRequestedAt),
            taskRequirementsGuard(row.userId, row.id),
            eq(agentTasks.modelState, state),
          ),
        )
        .returning(),
    ])
    return claimed[0] ? { row: claimed[0], resumed: true } : this.current(row)
  }

  /** 取得租约和写入该次运行的 ID 同事务完成，刷新或并发扫描不会重新发起同步。 */
  private async linkSync(
    row: TaskRow,
    state: AgentModelState,
    call: AgentPendingCall,
    guard: SQL,
    scope: SchoolSyncScope,
  ) {
    await new JobsService(this.deps).reapExpiredLeases(row.userId, 'daily_sync')
    const index = state.pending.indexOf(call)
    const [, claim] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${row.userId}::uuid for update`),
      this.deps.db.execute<{ run_id: string; created: boolean }>(sql`
        with eligible as materialized (
          select id from agent_tasks where ${this.owned(row)}
            and ${eq(agentTasks.modelState, state)} and ${guard} for update
        ), active as materialized (
          select r.id from job_runs r, eligible
          where r.user_id = ${row.userId}::uuid and r.kind = 'daily_sync' and r.status = 'running'
        ), started as (
          insert into job_runs (user_id, kind, trigger, status, detail)
          select ${row.userId}::uuid, 'daily_sync', 'manual', 'running',
            jsonb_build_object('scope', ${scope}::text)
          from eligible where not exists (select 1 from active)
          on conflict do nothing returning id
        ), chosen as (
          select id, true as created from started
          union all select id, false from active
        )
        update agent_tasks t
        set model_state = jsonb_set(t.model_state, array['pending', ${String(index)}, 'syncRunId'], to_jsonb(chosen.id::text))
        from eligible, chosen where t.id = eligible.id
        returning chosen.id as run_id, chosen.created
      `),
    ])
    const linked = claim.rows[0]
    if (linked?.created)
      runInBackground(this.deps, new FudanSyncService(this.deps).run(row.userId, linked.run_id, scope))
  }

  private async permission(
    row: TaskRow,
    callId: string,
    scope: string,
    reason: string,
    retry = false,
  ) {
    const state = row.modelState!
    const call = state.pending.find((item) => item.id === callId)!
    if (
      call.spec.kind !== 'local_tool' ||
      call.spec.operation.type === 'open_review_file' ||
      !state.target
    )
      throw new StateConflictError('授权步骤不匹配', {})
    const permission: AgentPermission = {
      id: randomUUID(),
      deviceId: state.target.deviceId,
      workspace: call.spec.workspace.path,
      operation: call.spec.operation,
      scope,
      reason,
      status: 'pending',
    }
    const pending = state.pending.map((item) =>
      item.id === callId ? { ...item, id: retry ? randomUUID() : item.id, permission } : item,
    )
    await this.deps.db
      .update(agentTasks)
      .set({ modelState: { ...state, pending }, error: null })
      .where(
        and(
          this.owned(row),
          eq(agentTasks.status, 'running'),
          eq(agentTasks.runToken, row.runToken!),
          eq(agentTasks.modelState, state),
          isNull(agentTasks.stopRequestedAt),
          taskRequirementsGuard(row.userId, row.id),
        ),
      )
    return this.current(row)
  }

  private async existing(userId: string, id: string) {
    const { agentExecutions } = await import('../../db/schema.js')
    const [row] = await this.deps.db
      .select()
      .from(agentExecutions)
      .where(and(eq(agentExecutions.userId, userId), eq(agentExecutions.id, id)))
    return row ?? null
  }

  private async waiting(row: TaskRow, error: string | null) {
    if (row.error !== error)
      await this.deps.db
        .update(agentTasks)
        .set({ error })
        .where(
          and(
            this.owned(row),
            eq(agentTasks.runToken, row.runToken!),
            eq(agentTasks.status, 'running'),
            isNull(agentTasks.runExpiresAt),
          ),
        )
    return this.current(row)
  }

  private async current(row: TaskRow) {
    const [current] = await this.deps.db.select().from(agentTasks).where(this.owned(row))
    if (!current) throw new StateConflictError('任务已不存在，不能继续执行', {})
    return { row: current, resumed: false }
  }
}
