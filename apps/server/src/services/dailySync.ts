import { setTimeout } from 'node:timers/promises'
import { triggerSyncResponseSchema, type TriggerSyncResponse } from '@tm/shared/contracts'
import type { AppDeps } from '../types.js'
import { CredentialsService } from './credentials.js'
import { JobsService } from './jobs.js'
import { purgeExpiredLoginAttempts } from './loginRateLimit.js'

interface DailySyncOptions {
  listUsers?: () => Promise<string[]>
  dispatch?: (userId: string) => Promise<TriggerSyncResponse>
  stagger?: () => Promise<void>
}

/** 全局运行只负责派发；每个用户的抓取由独立请求和运行记录承载。 */
export class DailySyncService {
  private readonly jobs: JobsService
  private readonly listUsers: () => Promise<string[]>
  private readonly dispatch: (userId: string) => Promise<TriggerSyncResponse>
  private readonly stagger: () => Promise<void>

  constructor(
    private readonly deps: AppDeps,
    options: DailySyncOptions = {},
  ) {
    this.jobs = new JobsService(deps)
    this.listUsers = options.listUsers ?? (() => new CredentialsService(deps).listFudanUserIds())
    this.dispatch = options.dispatch ?? ((userId) => this.dispatchUser(userId))
    this.stagger = options.stagger ?? (() => setTimeout(1000))
  }

  async run(runId: string) {
    const stats = { users: 0, accepted: 0, alreadyRunning: 0, dispatchFailures: 0 }
    try {
      if (this.deps.env.NODE_ENV === 'production') await purgeExpiredLoginAttempts(this.deps.db)
      const userIds = await this.listUsers()
      stats.users = userIds.length
      for (const [index, userId] of userIds.entries()) {
        if (index > 0) await this.stagger()
        try {
          const result = await this.dispatch(userId)
          if (result.alreadyRunning) stats.alreadyRunning++
          else stats.accepted++
        } catch (cause) {
          stats.dispatchFailures++
          await this.recordFailure(runId, userId, cause)
        }
      }
      const status =
        stats.dispatchFailures === 0
          ? 'success'
          : stats.accepted + stats.alreadyRunning > 0
            ? 'partial'
            : 'failed'
      return await this.jobs.finish(runId, status, {
        stats,
        ...(stats.dispatchFailures > 0
          ? { errorSummary: `${stats.dispatchFailures} 个用户派发失败，详见失败条目` }
          : {}),
      })
    } catch (cause) {
      await this.recordFailure(runId, null, cause)
      return this.jobs.finish(runId, 'failed', {
        stats,
        errorSummary: this.describeError(cause),
      })
    }
  }

  private async dispatchUser(userId: string): Promise<TriggerSyncResponse> {
    const secret = this.deps.env.CRON_SECRET
    if (secret === undefined) throw new Error('未配置 CRON_SECRET，不能派发每日同步')
    // 配置决定内部目标，不能把来访 Host 带入携带密钥的请求。
    const target = new URL('/api/cron/fudan', new URL(this.deps.env.PUBLIC_BASE_URL).origin)
    const response = await fetch(target, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`每日用户任务返回 HTTP ${response.status}：${raw}`)
    try {
      const result = triggerSyncResponseSchema.parse(JSON.parse(raw))
      if (result.status !== 'running')
        throw new Error(`接受状态必须为 running，实际为 ${result.status}`)
      return result
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`每日用户任务接受响应不符合约定：${detail}\n原始响应：${raw}`)
    }
  }

  private recordFailure(runId: string, userId: string | null, cause: unknown) {
    return this.jobs.recordFailure(runId, {
      source: 'fudan_course',
      stage: 'fetch',
      itemRef: userId,
      expected: '受保护的用户同步入口接受任务，返回运行 ID 与 running 状态',
      actual: this.describeError(cause),
      message: `每日同步派发失败：${this.describeError(cause)}`,
    })
  }

  private describeError(cause: unknown): string {
    const message = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
    const secret = this.deps.env.CRON_SECRET
    return secret === undefined ? message : message.replaceAll(secret, '[调度密钥已脱敏]')
  }
}
