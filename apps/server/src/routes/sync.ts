import { Hono } from 'hono'
import {
  syncStatusResponseSchema,
  triggerSyncResponseSchema,
  CONTRACT_SCHEMA_VERSION,
  type SyncStatusResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { JobsService } from '../services/jobs.js'
import { currentUserId, handleServiceError, ok, serializeRow } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 同步路由。
 *
 * ## ⚠️ P1 阶段 `POST /sync/fudan` **不做真实抓取**，这是刻意的
 *
 * 真实抓取依赖 P1-A 的解析器与 P3 的凭据解密 + 完整 CAS 认证链路。
 * 但**也不能假装成功**（`AGENTS.md` 铁律 2）。所以这里的行为是：
 *
 *   1. 照常抢锁、照常建 `job_runs`（契约要求的 `jobRunId` 是真实的）；
 *   2. 立刻把该次运行**记为 `failed`**，`error_summary` 写明「抓取尚未接入」；
 *   3. 同时在 `ingest_failures` 里落一条 `stage='fetch'` 的失败条目，
 *      这样客户端在同步状态页看到的是**明确的失败原因**，而不是一个永远
 *      停在「运行中」的幽灵任务。
 *
 * 为什么不是直接把整个端点返回 501：契约（`docs/契约基线.md` §2.2）已经
 * 把 `POST /sync/fudan` 定成 200 + `{ jobRunId, status, alreadyRunning }`，
 * 而客户端 C/D 线正在按这个形状写代码。返回 501 会让它们的分支永远走不到，
 * 与 P0 的 login 桩是同一类问题。
 *
 * 为什么不是「只建 running 记录就返回」：那样这行会一直挂在 `running`，
 * 要等 10 分钟租约过期才被回收，期间用户的同步按钮一直点不动 ——
 * 那不是「未实现」，那是**看起来坏了**。
 */
export const syncRoutes = new Hono<{ Variables: AppVariables }>()
  .get('/sync/status', requireAuth, async (c) => {
    try {
      const service = new JobsService(c.get('deps'))
      const result = await service.status(currentUserId(c))

      const body: SyncStatusResponse = syncStatusResponseSchema.parse({
        lastRun: result.lastRun === null ? null : serializeRow(result.lastRun),
        failures: result.failures.map((f) => serializeRow(f)),
        running: result.running,
        cachedAt: new Date().toISOString(),
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      })
      return ok(c, body)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  .post('/sync/fudan', requireAuth, async (c) => {
    try {
      const userId = currentUserId(c)
      const service = new JobsService(c.get('deps'))

      const lease = await service.acquire(userId, 'daily_sync', 'manual')
      if (lease.alreadyRunning) {
        // 已有同 kind 的运行在跑 → 明确告诉用户，**不静默排队、也不假装开始**
        return ok(
          c,
          triggerSyncResponseSchema.parse({
            jobRunId: lease.run.id,
            status: lease.run.status,
            alreadyRunning: true,
          }),
        )
      }

      // ── P1：真实抓取尚未接入，如实落一条失败，不假装成功 ──────────────────
      await service.recordFailure(lease.run.id, {
        source: 'fudan_course',
        stage: 'fetch',
        message:
          '复旦抓取尚未接入：P1 只实现数据层与失败可见性，真实抓取依赖 P1-A 的解析器' +
          '与凭据解密链路（P3）。这次运行没有抓取任何数据。',
        itemRef: null,
        expected: 'P1-A 的 print-data / exam-arrange / var semesters 三个解析器 + CAS 认证',
        actual: null,
      })
      const finished = await service.finish(lease.run.id, 'failed', {
        stats: { coursesCreated: 0, coursesUpdated: 0, examsCreated: 0, failures: 1 },
        errorSummary: '抓取尚未接入（P1 范围内不做真实抓取）',
      })

      return ok(
        c,
        triggerSyncResponseSchema.parse({
          jobRunId: finished.id,
          status: finished.status,
          alreadyRunning: false,
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
