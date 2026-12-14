import { setTimeout } from 'node:timers/promises'
import { triggerSyncResponseSchema, type TriggerSyncResponse } from '@tm/shared/contracts'
import type { AppDeps } from '../types.js'
import { CredentialsService } from './credentials.js'
import { FudanSyncService } from './fudanSync.js'
import { JobsService, type SchoolSyncScope } from './jobs.js'
import { purgeExpiredLoginAttempts } from './loginRateLimit.js'
import { SemestersService } from './semesters.js'

interface DailySyncOptions {
  listUsers?: () => Promise<string[]>
  dispatch?: (userId: string) => Promise<TriggerSyncResponse>
  stagger?: () => Promise<void>
}

/** 每个用户独立记录结果；eLearning 批次等待来源结果以限制抓取并发。 */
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

  async run(runId: string, scope: 'full' | 'elearning' = 'full') {
    const stats = { users: 0, accepted: 0, alreadyRunning: 0, dispatchFailures: 0 }
    const elearning = scope === 'elearning' ? new FudanSyncService(this.deps) : null
    const semesters = new SemestersService(this.deps)
    let skipped = 0
    let syncFailures = 0
    const runStats = () => ({ ...stats, skipped, ...(elearning && { syncFailures }) })
    try {
      if (!elearning && this.deps.env.NODE_ENV === 'production')
        await purgeExpiredLoginAttempts(this.deps.db)
      const userIds = await this.listUsers()
      stats.users = userIds.length
      for (const [index, userId] of userIds.entries()) {
        if (index > 0) await this.stagger()
        try {
          if (elearning) {
            // 等待该用户抓取结束再进入下一位，控制定时批次的抓取并发。
            const result = await elearning.refreshElearning(userId, 'cron')
            if (!result) {
              skipped++
              continue
            }
            const completed = await this.jobs.readSyncRun(userId, result.id)
            if (completed?.semesterDiscoveryPending) {
              skipped++
              continue
            }
            if (!completed?.elearningSucceeded) {
              await this.jobs.recordFailure(runId, {
                source: 'fudan_elearning',
                stage: 'fetch',
                itemRef: userId,
                expected: '作业来源完整同步',
                actual: `用户同步 ${result.id}：${result.errorSummary ?? result.status}`,
                message: 'eLearning 作业同步失败，详见用户同步记录',
              })
              syncFailures++
            }
            stats.accepted++
          } else {
            if (!(await semesters.isAcademicSyncDue(userId))) {
              skipped++
              continue
            }
            const result = await this.dispatch(userId)
            if (result.alreadyRunning) stats.alreadyRunning++
            else stats.accepted++
          }
        } catch (cause) {
          stats.dispatchFailures++
          await this.recordFailure(runId, userId, cause, scope)
        }
      }
      const status =
        stats.dispatchFailures + syncFailures === 0
          ? 'success'
          : stats.accepted - syncFailures + stats.alreadyRunning > 0
            ? 'partial'
            : 'failed'
      const errorSummary = [
        stats.dispatchFailures > 0 ? `${stats.dispatchFailures} 个用户派发失败` : '',
        syncFailures > 0 ? `${syncFailures} 个用户的 eLearning 同步失败` : '',
      ].filter(Boolean).join('，')
      return await this.jobs.finish(runId, status, {
        stats: runStats(),
        ...(errorSummary ? { errorSummary: `${errorSummary}，详见失败条目` } : {}),
      })
    } catch (cause) {
      await this.recordFailure(runId, null, cause, scope)
      return this.jobs.finish(runId, 'failed', {
        stats: runStats(),
        errorSummary: this.describeError(cause),
      })
    }
  }

  private async dispatchUser(userId: string): Promise<TriggerSyncResponse> {
    if (this.deps.dailySyncInProcess) {
      const lease = await new FudanSyncService(this.deps).start(userId, 'cron', 'academic')
      return {
        jobRunId: lease.run.id,
        status: lease.run.status,
        alreadyRunning: lease.alreadyRunning,
      }
    }

    const secret = this.deps.env.CRON_SECRET
    if (secret === undefined) throw new Error('未配置 CRON_SECRET，不能派发每日同步')
    // 配置决定内部目标，不能把来访 Host 带入携带密钥的请求。
    const target = new URL('/api/cron/fudan', new URL(this.deps.env.PUBLIC_BASE_URL).origin)
    const response = await fetch(target, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userId, scope: 'academic' }),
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

  private recordFailure(runId: string, userId: string | null, cause: unknown, scope: SchoolSyncScope) {
    const label = scope === 'elearning' ? 'eLearning' : '每日同步'
    return this.jobs.recordFailure(runId, {
      source: scope === 'elearning' ? 'fudan_elearning' : 'fudan_course',
      stage: 'fetch',
      itemRef: userId,
      expected: scope === 'elearning' ? '受理作业同步，或按查新条件跳过' : '用户同步任务被受理',
      actual: this.describeError(cause),
      message: `${label}派发失败：${this.describeError(cause)}`,
    })
  }

  private describeError(cause: unknown): string {
    const message = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
    const secret = this.deps.env.CRON_SECRET
    return secret === undefined ? message : message.replaceAll(secret, '[调度密钥已脱敏]')
  }
}
