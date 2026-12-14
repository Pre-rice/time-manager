import { Hono } from 'hono'
import { healthResponseSchema } from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { ok } from './_shared.js'
import { authRoutes } from './auth.js'
import { credentialsRoutes } from './credentials.js'
import { eventsRoutes } from './events.js'
import { tasksRoutes } from './tasks.js'
import { goalsRoutes } from './goals.js'
import { markersRoutes } from './markers.js'
import { semesterRoutes } from './semester.js'
import { syncRoutes } from './sync.js'
import { p3StubRoutes } from './p3-stubs.js'
import { cronRoutes } from './cron.js'
import { agentRoutes } from './agent.js'
import { agentExecutionRoutes } from './agentExecution.js'
import { agentAutomationRoutes } from './agentAutomation.js'
import { agentSchoolRoutes } from './agentSchool.js'
import { feishuRoutes } from './feishu.js'
import type { AppVariables } from '../types.js'

/**
 * 路由组装 —— 全项目**唯一**把各域路由拼起来的地方。
 *
 * ## Hono RPC 的两条硬约束（都要满足，否则客户端推导失效）
 *
 * 1. **每个子路由内部必须链式声明**（`app.get(...).post(...)` 串成一条）。
 *    这条约束在各域文件里各自满足，注释也写在那里。
 * 2. **最终类型必须从一个具名变量推导**：`export type AppRoutes = typeof routes`。
 *    客户端 `hc<AppRoutes>(...)` 就靠它拿到端到端的路径与形状推导。
 *
 * ## 为什么按域拆文件而不是全写在这一个文件里
 *
 * 这个文件原来是 132 行、装下了全部端点；P1-B 加进七组资源后若继续堆在一起
 * 会到六七百行，而它同时是**四条并行线都只读的类型入口** ——
 * 一个文件同时承担「七组路由的实现」与「客户端类型的来源」两件事，
 * 任何人改一行都可能影响另外三端。按域拆开后，这个文件只负责组装。
 *
 * ## 为什么这里可以分成多个 `new Hono()`
 *
 * 约束 2 说的是「从一个具名变量推导」，不是「只能有一个 Hono 实例」。
 * `app.route('/', 子路由)` 会把子路由的类型合并进父实例，
 * 所以 `typeof routes` 仍然是完整的路由表。这条已实测验证
 * （`apps/web` 与 `apps/mobile` 的契约连通性测试会断言推导结果）。
 */
export const routes = new Hono<{ Variables: AppVariables }>()
  // ── 健康检查 ──────────────────────────────────────────────────────────────
  .get('/api/v1/health', (c) => {
    const deps = c.get('deps')
    return ok(
      c,
      healthResponseSchema.parse({
        status: 'ok',
        now: new Date().toISOString(),
        timezone: deps.tz.tzid,
      }),
    )
  })

  /**
   * 业务域路由挂在 `/api/v1` 前缀下。
   *
   * ⚠️ 子路由内部写的是**相对路径**（`/events` 而不是 `/api/v1/events`），
   * 前缀由这一处 `.route()` 统一给。让每个子文件各写一遍完整前缀，
   * 迟早出现一处写成 `/api/events`，而客户端会照着那个错路径生成请求。
   */
  .route('/api/v1', authRoutes)
  .route('/api/v1', credentialsRoutes)
  .route('/api/v1', eventsRoutes)
  .route('/api/v1', tasksRoutes)
  .route('/api/v1', goalsRoutes)
  .route('/api/v1', markersRoutes)
  .route('/api/v1', semesterRoutes)
  .route('/api/v1', syncRoutes)
  .route('/api/v1', p3StubRoutes)
  .route('/api/v1', agentRoutes)
  .route('/api/v1', agentExecutionRoutes)
  .route('/api/v1', agentAutomationRoutes)
  .route('/api/v1', agentSchoolRoutes)
  .route('/api/v1', feishuRoutes)
  .route('/api/cron', cronRoutes)

/**
 * 鉴权中间件在本文件里被 import 但只由子路由使用 —— 这里显式保留一次引用，
 * 让「哪些路由需要鉴权」这件事在组装层看得见。
 */
void requireAuth

/**
 * 供客户端 `hc<AppRoutes>` 使用的类型。
 * 这就是「客户端不再手写请求/响应类型」的落点。
 */
export type AppRoutes = typeof routes
