import { access, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  AGENT_RUNNER_TEMPORARY_IMPORT_VERSION,
  agentDeviceCapabilitiesSchema,
  agentExecutionClaimSchema,
  agentRunnerClaimResponseSchema,
  agentRunnerControlSchema,
  agentToolPolicySchema,
  agentDeliveryInputSchema,
  type AgentDeviceCapabilities,
  type AgentExecutionResult,
  type AgentExecutionClaim,
} from '@tm/shared/contracts'
import { RunnerClient, RunnerRequestError, runnerServiceUrl } from './client.js'
import { protectRunnerCredential, readRunnerState } from './storage.js'
import {
  createCommandSandbox,
  executeLocalTool,
  describeToolError,
  LocalToolError,
} from './tools.js'
import { RunnerJournal } from './output.js'
import { listenForReviewFiles } from './reviewFiles.js'
import { setTimeout as delay } from 'node:timers/promises'

export const runnerConfigSchema = z.strictObject({
  version: z.literal(1),
  server: z.string().transform(runnerServiceUrl),
  userId: z.uuid(),
  deviceId: z.uuid(),
  protectedCredential: z.string().min(1),
  workspaces: z.array(z.strictObject({ id: z.uuid(), path: z.string().min(1) })).max(50),
  tools: agentToolPolicySchema.optional(),
  skillRoots: z.array(z.string().min(1)).optional(),
})
export type RunnerConfig = z.infer<typeof runnerConfigSchema>
const claimResponse = z.object({ claim: agentExecutionClaimSchema.nullable() })
const receivedResponse = z.object({ received: z.literal(true) })
const resultResponse = receivedResponse.extend({ accepted: z.boolean() })
const HEARTBEAT_INTERVAL_MS = 5_000

/** 只核验明确登记目录；不列目录、读文件内容或调用外部程序。 */
export async function inspectRunnerEnvironment(
  workspaces: RunnerConfig['workspaces'],
  policy?: RunnerConfig['tools'],
): Promise<AgentDeviceCapabilities> {
  const platform = z.enum(['win32', 'linux', 'darwin']).parse(process.platform)
  if (policy && platform !== 'win32')
    throw new Error('此系统的本地工具执行适配尚不可用，不能报告Windows Job权限与停止能力')
  const availableWorkspaces = []
  for (const workspace of workspaces) {
    try {
      const path = await realpath(workspace.path)
      if (!(await stat(path)).isDirectory()) throw new Error('指定工作区不是目录')
      await access(path, constants.R_OK)
      availableWorkspaces.push({ ...workspace, path, available: true, reason: null })
    } catch (cause) {
      availableWorkspaces.push({
        ...workspace,
        available: false,
        reason: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }
  return agentDeviceCapabilitiesSchema.parse({
    protocolVersion: 1,
    platform,
    runnerVersion: AGENT_RUNNER_TEMPORARY_IMPORT_VERSION,
    ...(platform === 'win32' && policy ? { opensReviewFiles: true } : {}),
    ...(policy
      ? {
          tools: {
            ...policy,
            executor: 'windows-job',
            enforcement: policy.fileAccess === 'full-access' ? 'unrestricted' : 'partial',
          },
        }
      : {}),
    programs: [{ name: 'node', version: process.version, path: process.execPath }],
    workspaces: availableWorkspaces,
  })
}

export class LocalAgentRunner {
  private readonly client: RunnerClient
  private readonly journalPath: string
  private bindingVerified = false
  private needsRecovery = true
  private stopReview?: () => void
  private lastHeartbeat?: { capabilities: AgentDeviceCapabilities; sentAt: number }
  private readonly temporary = new Map<
    string,
    { executionId: string; sandbox: Awaited<ReturnType<typeof createCommandSandbox>> }
  >()
  constructor(
    private readonly config: RunnerConfig,
    token: string,
    configPath: string,
    private readonly readPolicy = async () => config.tools,
    private readonly bundledSkillRoot?: string,
  ) {
    this.client = new RunnerClient(config.server, token)
    this.journalPath = join(dirname(configPath), 'execution.json')
  }

  static async open(configPath: string, bundledSkillRoot?: string) {
    const config = runnerConfigSchema.parse(await readRunnerState(configPath))
    const token = await protectRunnerCredential(config.protectedCredential, 'unprotect')
    if (!/^tm_runner_[0-9a-f]{64}$/.test(token)) throw new Error('解密后的设备凭据格式无效')
    const readPolicy = async () => {
      const saved = runnerConfigSchema.parse(await readRunnerState(configPath))
      if (
        saved.userId !== config.userId ||
        saved.deviceId !== config.deviceId ||
        saved.server !== config.server
      )
        throw new Error('本机执行器绑定已变更，请重新连接工作目录')
      return saved.tools
    }
    return new LocalAgentRunner(config, token, configPath, readPolicy, bundledSkillRoot)
  }

  get bindingKey() {
    return JSON.stringify([
      this.config.server,
      this.config.userId.toLowerCase(),
      this.config.deviceId.toLowerCase(),
    ])
  }

  private async sandboxFor(execution: AgentExecutionClaim['execution']) {
    const workspace = execution.spec.workspace!
    const key = JSON.stringify([
      execution.workItemId,
      execution.workRevision,
      workspace.id,
      workspace.path,
    ])
    let scope = this.temporary.get(key)
    if (!scope) {
      scope = {
        executionId: execution.id,
        sandbox: await createCommandSandbox(workspace.path, 'workspace-write', randomUUID()),
      }
      this.temporary.set(key, scope)
    }
    scope.executionId = execution.id
    return scope.sandbox
  }

  async dispose(retainTemporaryExecutions: string[] = []) {
    const retained = new Set(retainTemporaryExecutions)
    for (const [key, scope] of this.temporary) {
      if (retained.has(scope.executionId)) continue
      this.temporary.delete(key)
      await scope.sandbox.dispose()
    }
  }

  async close() {
    this.stopReview?.()
    try {
      await this.dispose()
    } finally {
      await this.client.close()
    }
  }

  private async sendResult(
    claim: { execution: { id: string }; attemptId: string },
    result: AgentExecutionResult,
    signal?: AbortSignal,
  ) {
    const journal = await RunnerJournal.read(this.journalPath)
    if (
      !journal ||
      journal.value.executionId !== claim.execution.id ||
      journal.value.attemptId !== claim.attemptId
    )
      throw new Error('本机步骤记录与待回送结果不一致，拒绝覆盖')
    journal.value.result = result
    journal.value.acknowledged = false
    await journal.save()
    if (
      result.outcome === 'succeeded' &&
      ['publish_file', 'read_image'].includes(result.toolResult?.type ?? '')
    ) {
      try {
        const input = agentDeliveryInputSchema.parse({
          ...Object.fromEntries(
            Object.entries(result.toolResult!.value as object).filter(([key]) =>
              ['name', 'contentType', 'size', 'sha256'].includes(key),
            ),
          ),
          attemptId: claim.attemptId,
        })
        await this.client.uploadArtifact(
          claim.execution.id,
          input,
          join(journal.directory, 'artifact'),
          signal,
        )
      } catch (cause) {
        if (cause instanceof RunnerRequestError && cause.retryable && !signal?.aborted) throw cause
        result = {
          ...result,
          outcome: 'unknown',
          message: `交付未获确认：${describeToolError(cause)}`.slice(0, 2_000),
        }
        journal.value.result = result
        await journal.save()
      }
    }
    const receipt = await this.client.request(
      'POST',
      `/agent/runner/executions/${claim.execution.id}/result`,
      resultResponse,
      result,
    )
    journal.value.acknowledged = true
    await journal.save()
    if (receipt.accepted && journal.value.output.pending === null) this.needsRecovery = false
    return receipt
  }

  /** 先回送已保存结果；重启发现未完成步骤时报告未知，不重做该步骤。 */
  private async recover(hostSignal?: AbortSignal) {
    const journal = await RunnerJournal.read(this.journalPath)
    hostSignal?.throwIfAborted()
    const { claim } = await this.client.request('GET', '/agent/runner/active', claimResponse)
    hostSignal?.throwIfAborted()
    const finished = new AbortController()
    const control = new AbortController()
    const signal = hostSignal ? AbortSignal.any([hostSignal, control.signal]) : control.signal
    let deadline = claim ? Date.parse(claim.leaseExpiresAt) : 0
    const renewing = (async () => {
      if (
        !claim ||
        claim.execution.status !== 'running' ||
        claim.execution.id !== journal?.value.executionId
      )
        return
      while (!finished.signal.aborted) {
        while (!finished.signal.aborted) {
          const remaining = deadline - Date.now() - 1_000
          if (remaining <= 0) throw new Error('恢复传输期间设备租约过期，未重新取得执行资格')
          try {
            const next = await this.client.request(
              'POST',
              `/agent/runner/executions/${claim.execution.id}/renew`,
              agentRunnerControlSchema,
              { attemptId: claim.attemptId },
              AbortSignal.timeout(remaining),
            )
            if (next.control !== 'continue')
              throw new Error(`恢复传输期间执行资格变为${next.control}`)
            deadline = Date.parse(next.leaseExpiresAt!)
            break
          } catch (cause) {
            if (!(cause instanceof RunnerRequestError) || !cause.retryable) throw cause
            await delay(Math.min(500, Math.max(0, deadline - Date.now() - 1_000)))
          }
        }
        try {
          await delay(5_000, undefined, { signal: finished.signal })
        } catch (cause) {
          if (finished.signal.aborted) return
          throw cause
        }
      }
    })().catch((cause: unknown) => {
      control.abort(cause)
    })
    try {
      if (journal) {
        while (
          await journal.upload((input) =>
            this.client.request(
              'POST',
              `/agent/runner/executions/${journal.value.executionId}/output`,
              receivedResponse,
              input,
              signal,
            ),
          )
        ) {
          /* 结束后仍可补回原步骤的日志事实。 */
        }
      }
      if (journal?.value.result && !journal.value.acknowledged) {
        return await this.sendResult(
          { execution: { id: journal.value.executionId }, attemptId: journal.value.attemptId },
          journal.value.result,
          signal,
        )
      }
      if (!claim && (!journal || journal.value.result)) return null
      const unfinished = claim ?? {
        execution: { id: journal!.value.executionId, status: 'unknown' },
        attemptId: journal!.value.attemptId,
      }
      if (
        !journal ||
        journal.value.executionId !== unfinished.execution.id ||
        journal.value.attemptId !== unfinished.attemptId
      )
        await new RunnerJournal(this.journalPath, {
          executionId: unfinished.execution.id,
          attemptId: unfinished.attemptId,
          result: null,
          acknowledged: false,
          output: { stdout: 0, stderr: 0, pending: null },
        }).save()
      // 命令的原生Job由旧宿主独占，宿主退出会关闭最后句柄并终止全部成员。
      // 重启仍不重放：文件及外部副作用可能已经发生。
      return await this.sendResult(
        unfinished,
        {
          receiptId: randomUUID(),
          attemptId: unfinished.attemptId,
          outcome: unfinished.execution.status === 'stop_requested' ? 'stopped' : 'unknown',
          processesEnded: true,
          message: 'runner 重启后发现未完成步骤；未重放，已发生的影响与结果待核对',
          report: null,
          logBytes: journal ? await journal.logBytes() : { stdout: 0, stderr: 0 },
        },
        signal,
      )
    } finally {
      finished.abort()
      await renewing
    }
  }

  async cycle(hostSignal?: AbortSignal, onHeartbeat?: () => void) {
    hostSignal?.throwIfAborted()
    if (!this.bindingVerified) {
      // 只比对一次固定配置与凭据所属身份，后续请求仍由服务端逐个鉴权。
      const identity = await this.client.request(
        'GET',
        '/agent/runner/identity',
        z.object({
          userId: z.literal(this.config.userId),
          deviceId: z.literal(this.config.deviceId),
          localReviewKey: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        }),
      )
      if (identity.localReviewKey && process.platform === 'win32') {
        const origin = new URL(this.config.server).origin
        const localWeb = process.env['TIME_MANAGER_LOCAL_WEB_ORIGIN']
        const origins =
          localWeb && new URL(origin).protocol === 'http:' ? [origin, localWeb] : [origin]
        try {
          this.stopReview = await listenForReviewFiles(
            this.config.deviceId,
            origins,
            identity.localReviewKey,
            async ({ workspace, path, size, sha256 }) => {
              const policy = await this.readPolicy()
              const bound = this.config.workspaces.find(({ id }) => id === workspace.id)
              if (!policy || !bound || (await realpath(bound.path)) !== workspace.path)
                throw new Error('发布这份 PDF 的本机工作区已变化')
              await executeLocalTool(
                {
                  policy,
                  workspace: workspace.path,
                  stateDirectory: dirname(this.journalPath),
                  skillRoots: [],
                },
                {
                  kind: 'local_tool',
                  workspace,
                  policy,
                  requiredPrograms: [],
                  operation: { type: 'open_review_file', path, size, sha256 },
                },
                hostSignal ?? new AbortController().signal,
              )
            },
          )
        } catch (cause) {
          console.error(`本机 PDF 入口启动失败：${describeToolError(cause)}`)
        }
      }
      this.bindingVerified = true
    }
    hostSignal?.throwIfAborted()
    if (this.needsRecovery) {
      const recovery = await this.recover(hostSignal)
      if (recovery) return { state: 'recovered' as const, ...recovery }
      this.needsRecovery = false
    }
    const capabilities = await inspectRunnerEnvironment(
      this.config.workspaces,
      await this.readPolicy(),
    )
    hostSignal?.throwIfAborted()
    const now = performance.now()
    if (
      !this.lastHeartbeat ||
      now - this.lastHeartbeat.sentAt >= HEARTBEAT_INTERVAL_MS ||
      !isDeepStrictEqual(this.lastHeartbeat.capabilities, capabilities)
    ) {
      await this.client.request('POST', '/agent/runner/heartbeat', receivedResponse, capabilities)
      this.lastHeartbeat = { capabilities, sentAt: now }
      onHeartbeat?.()
    }
    hostSignal?.throwIfAborted()
    // 领取可能在服务端成功但未收到响应。收到空领取或完成回执之前保留核对资格。
    this.needsRecovery = true
    const { claim, retainTemporaryExecutions } = await this.client.request(
      'POST',
      '/agent/runner/claim',
      agentRunnerClaimResponseSchema,
      capabilities.tools?.fileAccess === 'workspace-write'
        ? { temporaryExecutions: Array.from(this.temporary.values(), (scope) => scope.executionId) }
        : undefined,
    )
    await this.dispose(retainTemporaryExecutions)
    if (!claim) {
      this.needsRecovery = false
      return { state: 'idle' as const }
    }
    const journal = new RunnerJournal(this.journalPath, {
      executionId: claim.execution.id,
      attemptId: claim.attemptId,
      result: null,
      acknowledged: false,
      output: { stdout: 0, stderr: 0, pending: null },
    })
    await journal.save()
    let leaseDeadline = Date.parse(claim.leaseExpiresAt)
    let lastConnectionMessage: string | undefined
    const retryWithinLease = async <T>(
      operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      while (true) {
        hostSignal?.throwIfAborted()
        const remaining = leaseDeadline - Date.now() - 1_000
        if (remaining <= 0)
          throw new RunnerRequestError('设备租约即将过期，停止命令并保留未知结果；未自动重跑', true)
        try {
          const timeout = AbortSignal.timeout(remaining)
          return await operation(hostSignal ? AbortSignal.any([hostSignal, timeout]) : timeout)
        } catch (cause) {
          hostSignal?.throwIfAborted()
          if (!(cause instanceof RunnerRequestError) || !cause.retryable) throw cause
          if (lastConnectionMessage !== cause.message) {
            console.error(
              JSON.stringify({
                state: 'reconnecting',
                executionId: claim.execution.id,
                error: cause.message,
              }),
            )
            lastConnectionMessage = cause.message
          }
          await delay(Math.min(500, Math.max(0, leaseDeadline - Date.now() - 1_000)))
        }
      }
    }
    const control = await retryWithinLease((signal) =>
      this.client.request(
        'POST',
        `/agent/runner/executions/${claim.execution.id}/renew`,
        agentRunnerControlSchema,
        { attemptId: claim.attemptId },
        signal,
      ),
    )
    if (control.control !== 'continue') {
      return {
        state: 'controlled' as const,
        ...(await this.sendResult(claim, {
          receiptId: randomUUID(),
          attemptId: claim.attemptId,
          outcome: control.control === 'stop' ? 'stopped' : 'unknown',
          processesEnded: true,
          message: '执行资格已撤销，环境核验未开始',
          report: null,
        })),
      }
    }
    leaseDeadline = Date.parse(control.leaseExpiresAt!)
    await retryWithinLease((signal) =>
      this.client.request(
        'POST',
        `/agent/runner/executions/${claim.execution.id}/checkpoint`,
        receivedResponse,
        {
          attemptId: claim.attemptId,
          sequence: 1,
          checkpoint: {
            phase: claim.execution.spec.kind === 'local_tool' ? 'executing' : 'inspecting',
            message:
              claim.execution.spec.kind === 'local_tool'
                ? '在固定工作区执行工具，日志按游标保存'
                : '核验当前运行时和指定工作区可达性',
          },
        },
        signal,
      ),
    )
    const policy = await this.readPolicy()
    const report = await inspectRunnerEnvironment(this.config.workspaces, policy)
    const workspaceReady =
      claim.execution.spec.workspace === null ||
      report.workspaces.some(
        (w) =>
          w.id === claim.execution.spec.workspace!.id &&
          w.path === claim.execution.spec.workspace!.path &&
          w.available,
      )
    const programsReady = claim.execution.spec.requiredPrograms.every((required) =>
      report.programs.some(
        (p) =>
          p.name === required.name && (required.version === null || p.version === required.version),
      ),
    )
    if (claim.execution.spec.kind === 'local_tool') {
      const spec = claim.execution.spec
      const controller = new AbortController()
      const signal = hostSignal
        ? AbortSignal.any([hostSignal, controller.signal])
        : controller.signal
      let stopped = false
      let uncertain = false
      let connectionError: unknown
      const stateDirectory = journal.directory
      let result: Awaited<ReturnType<typeof executeLocalTool>> | undefined
      let failure: unknown
      let done = false
      const transfersDone = new AbortController()
      const upload = () =>
        journal.upload((input) =>
          retryWithinLease((requestSignal) =>
            this.client.request(
              'POST',
              `/agent/runner/executions/${claim.execution.id}/output`,
              receivedResponse,
              input,
              requestSignal,
            ),
          ),
        )
      const local = (async () => {
        if (!workspaceReady || !programsReady || !policy)
          throw new Error('本机工具授权、工作区或程序不满足固定步骤')
        return executeLocalTool(
          {
            policy,
            workspace: spec.workspace.path,
            stateDirectory,
            skillRoots: this.config.skillRoots ?? [],
            ...(this.bundledSkillRoot ? { bundledSkillRoot: this.bundledSkillRoot } : {}),
            ...(retainTemporaryExecutions === undefined
              ? {}
              : { commandSandbox: () => this.sandboxFor(claim.execution) }),
            receiveArtifact: (requestSignal) =>
              this.client.downloadArtifact(claim.execution.id, claim.attemptId, requestSignal),
          },
          spec,
          signal,
        )
      })()
        .then(
          (value) => {
            result = value
          },
          (cause: unknown) => {
            failure = cause
          },
        )
        .finally(() => {
          done = true
        })
      const renewing = (async () => {
        while (!transfersDone.signal.aborted) {
          try {
            await delay(5_000, undefined, { signal: transfersDone.signal })
          } catch (cause) {
            if (transfersDone.signal.aborted) break
            throw cause
          }
          if (transfersDone.signal.aborted) break
          const next = await retryWithinLease((requestSignal) =>
            this.client.request(
              'POST',
              `/agent/runner/executions/${claim.execution.id}/renew`,
              agentRunnerControlSchema,
              { attemptId: claim.attemptId },
              requestSignal,
            ),
          )
          if (next.control !== 'continue') {
            stopped = next.control === 'stop'
            uncertain = !stopped
            controller.abort(new Error(stopped ? '用户要求停止' : '步骤执行资格未知'))
            break
          }
          leaseDeadline = Date.parse(next.leaseExpiresAt!)
        }
      })().catch((cause: unknown) => {
        connectionError = cause
        uncertain = true
        controller.abort(cause)
      })
      try {
        while (!done) {
          await Promise.race([local, delay(500)])
          if (!(await upload()) && !done) await Promise.race([local, delay(500)])
        }
        // 日志传输与续租分开；大量输出不会占住控制通道。
        while (await upload()) {
          /* 按页回传，不设日志总量门槛。 */
        }
      } catch (cause) {
        connectionError = cause
        uncertain = true
        controller.abort(cause)
      }
      await local
      const commandFailed =
        result?.type === 'run_command' && (result.value as { exitCode: number }).exitCode !== 0
      const processesEnded = !(failure instanceof LocalToolError) || failure.processesEnded
      const outcome =
        !processesEnded ||
        uncertain ||
        (failure instanceof LocalToolError && failure.errorKind === 'uncertain')
          ? 'unknown'
          : stopped || hostSignal?.aborted
            ? 'stopped'
            : failure || commandFailed
              ? 'failed'
              : 'succeeded'
      try {
        return {
          state: 'executed' as const,
          ...(await this.sendResult(
            claim,
            {
              receiptId: randomUUID(),
              attemptId: claim.attemptId,
              outcome,
              processesEnded,
              message:
                failure || connectionError
                  ? describeToolError(failure ?? connectionError).slice(0, 2_000)
                  : commandFailed
                    ? '命令非零退出，诊断与完整日志已保存'
                    : '工具执行完成',
              report,
              toolResult: result ?? {
                type: spec.operation.type,
                value: {
                  error: describeToolError(failure ?? connectionError),
                  ...(failure instanceof LocalToolError
                    ? {
                        errorKind: failure.errorKind,
                        ...(failure.permissionScope
                          ? { permissionScope: failure.permissionScope }
                          : {}),
                      }
                    : {}),
                },
              },
              logBytes: await journal.logBytes(),
            },
            signal,
          )),
        }
      } finally {
        transfersDone.abort()
        await renewing
      }
    }
    return {
      state: 'executed' as const,
      ...(await this.sendResult(claim, {
        receiptId: randomUUID(),
        attemptId: claim.attemptId,
        outcome: workspaceReady && programsReady ? 'succeeded' : 'failed',
        processesEnded: true,
        message:
          workspaceReady && programsReady
            ? '环境核验完成'
            : '领取后实际环境发生变化，所需程序或工作区不可用',
        report,
      })),
    }
  }
}
