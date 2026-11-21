import { randomUUID } from 'node:crypto'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { AgentArtifact } from '@tm/shared/contracts'
import { agentTasks } from '../../db/schema.js'
import type { AppDeps, AgentPendingCall } from '../../types.js'
import { runInBackground } from '../../lib/background.js'
import { AgentMaterialsService } from './materials.js'

type TaskRow = typeof agentTasks.$inferSelect
type DownloadCall = AgentPendingCall & {
  spec: { kind: 'material_download'; materialId: string; fileId: string }
}
type DownloadState = NonNullable<AgentPendingCall['download']>
type DownloadResult =
  | { status: 'waiting'; reason: string }
  | { status: 'succeeded'; value: AgentArtifact }
  | { status: 'failed'; error: DownloadState['error']; terminal: boolean }
  | { status: 'interrupted'; reason: string }
  | { status: 'stopped' }

const LEASE_MS = 30_000
const HEARTBEAT_MS = 5_000
const activeDownloads = new Map<string, AbortController>()

/** 附件等待与模型预算分开，领取和结果存于原调用记录，未知领取不自动重发。 */
export class AgentMaterialDispatch {
  constructor(private readonly deps: AppDeps) {}

  private owned(row: TaskRow) {
    return and(
      eq(agentTasks.id, row.id),
      eq(agentTasks.userId, row.userId),
      eq(agentTasks.runToken, row.runToken!),
      eq(agentTasks.status, 'running'),
      isNull(agentTasks.runExpiresAt),
    )!
  }

  private position(row: TaskRow, call: DownloadCall, leaf?: string) {
    const index = row.modelState!.pending.findIndex((item) => item.id === call.id)
    if (index < 0) throw new Error('附件调用不属于当前等待记录')
    return `{${['pending', String(index), 'download', ...(leaf ? [leaf] : [])].join(',')}}`
  }

  private claimGuard(call: DownloadCall, token: string) {
    return sql`exists(select 1 from jsonb_array_elements(${agentTasks.modelState}->'pending') p
      where p->>'id' = ${call.id} and p->'download'->>'token' = ${token}
        and p->'download'->>'status' = 'running'
        and (p->'download'->>'expiresAt')::timestamptz > now())`
  }

  async poll(
    row: TaskRow,
    call: DownloadCall,
    requirements: SQL,
    eligible: boolean,
  ): Promise<DownloadResult> {
    const current = call.download
    if (!eligible) {
      activeDownloads.get(call.id)?.abort(new Error('下载已停止或适用要求已变化'))
      return current?.status === 'running' && Date.parse(current.expiresAt) > Date.now()
        ? { status: 'waiting', reason: '已请求停止，等待附件传输结束' }
        : { status: 'stopped' }
    }
    if (current?.status === 'succeeded') {
      if (!current.result) throw new Error('下载完成记录缺少已核验文件')
      return { status: 'succeeded', value: current.result }
    }
    if (current?.status === 'failed')
      return { status: 'failed', error: current.error, terminal: current.terminal }
    if (current) {
      if (Date.parse(current.expiresAt) <= Date.now()) {
        activeDownloads.get(call.id)?.abort(new Error('附件下载领取已过期'))
        return {
          status: 'interrupted',
          reason: '附件下载进程中断或失联，未自动重发；请核对文件后继续。',
        }
      }
      return { status: 'waiting', reason: '正在下载并核验附件' }
    }
    const token = randomUUID()
    const claimed: DownloadState = {
      token,
      expiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
      status: 'running',
      result: null,
      error: null,
      terminal: false,
    }
    const path = this.position(row, call)
    const [updated] = await this.deps.db
      .update(agentTasks)
      .set({
        modelState: sql`jsonb_set(${agentTasks.modelState}, ${path}::text[], ${JSON.stringify(claimed)}::jsonb)`,
      })
      .where(
        and(
          this.owned(row),
          isNull(agentTasks.stopRequestedAt),
          requirements,
          sql`(${agentTasks.modelState} #> ${path}::text[]) is null`,
        ),
      )
      .returning({ id: agentTasks.id })
    if (updated) runInBackground(this.deps, this.run(row, call, claimed, requirements))
    return { status: 'waiting', reason: '正在下载并核验附件' }
  }

  private async run(row: TaskRow, call: DownloadCall, claimed: DownloadState, requirements: SQL) {
    const controller = new AbortController()
    activeDownloads.set(call.id, controller)
    const path = this.position(row, call)
    const authorization = and(
      isNull(agentTasks.stopRequestedAt),
      requirements,
      this.claimGuard(call, claimed.token),
    )!
    let heartbeat = Promise.resolve()
    let renewing = false
    const timer = setInterval(() => {
      if (renewing || controller.signal.aborted) return
      renewing = true
      heartbeat = (async () => {
        const [renewed] = await this.deps.db
          .update(agentTasks)
          .set({
            modelState: sql`jsonb_set(${agentTasks.modelState}, ${this.position(row, call, 'expiresAt')}::text[],
            to_jsonb((now() + interval '30 seconds')::text))`,
          })
          .where(and(this.owned(row), authorization))
          .returning({ id: agentTasks.id })
        if (!renewed) throw new Error('附件下载已停止或失去领取资格')
      })()
        .catch((cause: unknown) => {
          controller.abort(cause)
        })
        .finally(() => {
          renewing = false
        })
    }, HEARTBEAT_MS)
    timer.unref()
    let finished: DownloadState
    try {
      const result = await new AgentMaterialsService(this.deps).download(
        row.userId,
        call.spec.materialId,
        call.spec.fileId,
        {
          taskId: row.id,
          token: row.runToken!,
          signal: controller.signal,
          assertActive: () => controller.signal.throwIfAborted(),
          authorization,
        },
      )
      finished = { ...claimed, status: 'succeeded', result }
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      const details = (error as Error & { details?: unknown }).details
      const diagnostic = JSON.stringify({ name: error.name, message: error.message, details })
      const redacted = [
        this.deps.env.DATABASE_URL,
        this.deps.env.CREDENTIAL_MASTER_KEY,
        this.deps.env.SESSION_SECRET,
      ].reduce(
        (text, secret) => (secret ? text.replaceAll(secret, '[已隐藏凭据]') : text),
        diagnostic,
      )
      finished = {
        ...claimed,
        status: 'failed',
        error: JSON.parse(redacted),
        terminal: controller.signal.aborted || error.name !== 'NotFoundError',
      }
    } finally {
      clearInterval(timer)
      await heartbeat
      if (activeDownloads.get(call.id) === controller) activeDownloads.delete(call.id)
    }
    // 结束回执可在用户停止后保存，发布仍由资料服务中的当前授权单独控制。
    await this.deps.db
      .update(agentTasks)
      .set({
        modelState: sql`jsonb_set(${agentTasks.modelState}, ${path}::text[], ${JSON.stringify(finished)}::jsonb)`,
      })
      .where(
        and(
          this.owned(row),
          sql`${agentTasks.modelState} #>> ${this.position(row, call, 'token')}::text[] = ${claimed.token}`,
        ),
      )
    const { AgentTasksService } = await import('./tasks.js')
    await new AgentTasksService(this.deps).get(row.userId, row.id)
  }
}
