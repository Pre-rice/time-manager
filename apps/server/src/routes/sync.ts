import { Hono } from 'hono'
import {
  syncStatusResponseSchema,
  triggerSyncResponseSchema,
  CONTRACT_SCHEMA_VERSION,
  type SyncStatusResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { JobsService } from '../services/jobs.js'
import { FudanSyncService } from '../services/fudanSync.js'
import { currentUserId, handleServiceError, ok, serializeRow } from './_shared.js'
import type { AppDeps, AppVariables } from '../types.js'

/**
 * 同步路由。
 *
 * ## `POST /sync/fudan` 的语义：**已被接受**，不是**已完成**
 *
 * 契约（`packages/shared/src/contracts/index.ts`）把它的响应定成
 * `{ jobRunId, status, alreadyRunning }`，客户端据此立刻拿到一个 `jobRunId`，
 * 然后去轮询 `GET /sync/status` 看「上次什么时候、成没成、为什么没成」。
 *
 * 所以这个端点的 handler **不等抓取跑完**：
 *
 *   1. 照常抢锁（带租约的幂等锁，`JobsService.acquire`）；
 *   2. 已有同 kind 的运行在跑 → 原样告诉用户 `alreadyRunning: true`，
 *      **不静默排队、也不假装开始**（这条一直如此，本次没有改动）；
 *   3. 抢到锁 → 把真实抓取丢进后台跑，立刻返回 `status: 'running'`。
 *
 * 为什么不等它跑完再返回：一次完整抓取是**几十秒**（6 步 CAS 认证 + 三个页面），
 * 挂在请求上会让同步按钮转半天，而且 Serverless 上随时可能撞上函数时限。
 * 抓取的结果全部落在 `job_runs` / `ingest_failures` 里，客户端轮询即可看到 ——
 * 「返回 200」只表示**收到请求并开始了**，从不表示数据已经进来了。
 *
 * ⚠️ **P1 阶段这里原来是个「租约桩」**：抢锁后立刻把运行记成 `failed`，
 * 并写一条「抓取尚未接入」的失败条目。那段代码已经删掉 —— 现在这条链路
 * （解密凭据 → CAS 认证 → 抓取 → 解析 → 落库）是**真的**。
 */

/**
 * 把后台任务交给运行时。
 *
 * - 依赖容器里给了 `background`（测试、或将来注入 Serverless 的 `waitUntil`）→ 用它；
 * - 没给 → 就地 fire-and-forget。**常驻服务器（`serve.ts`）上这是有效的**；
 *   Serverless 上响应返回后进程可能被冻结，长任务会被中断 —— 那条路需要
 *   入口层注入 `waitUntil`，**当前没有接**（见 `AppDeps.background` 的注释）。
 *
 * 这里必须挂 `catch`：后台任务的异常没人接就是一条 unhandled rejection，
 * 而它连日志都不会留下。日志里只打错误的 name/message —— 抓取服务
 * 已经保证自己抛出的信息里不含凭据（见 `services/fudanSync.ts`）。
 */
function runInBackground(deps: AppDeps, task: Promise<unknown>): void {
  if (deps.background !== undefined) {
    deps.background(task)
    return
  }
  void task.catch((cause: unknown) => {
    const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
    console.error('[sync] 后台抓取意外失败（失败详情应已在 /sync/status 里）：', detail)
  })
}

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
      const deps = c.get('deps')
      const service = new JobsService(deps)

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

      // 真抓取丢后台：这个响应只表示「已接受」，结果去 /sync/status 看
      runInBackground(deps, new FudanSyncService(deps).run(userId, lease.run.id))

      return ok(
        c,
        triggerSyncResponseSchema.parse({
          jobRunId: lease.run.id,
          status: lease.run.status,
          alreadyRunning: false,
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
