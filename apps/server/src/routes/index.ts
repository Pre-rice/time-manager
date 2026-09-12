import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import type { Context } from 'hono'
import {
  healthResponseSchema,
  loginRequestSchema,
  registerRequestSchema,
  type ApiError,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import type { AppVariables } from '../types.js'

/**
 * 路由组装。
 *
 * ⚠️ **链式声明是硬约束**：Hono RPC 要从这条链推导类型，必须
 * `app.get(...).post(...)` 串成一条，且最终 `export type AppRoutes = typeof routes`。
 * 拆开写会导致客户端 `hc<AppRoutes>` 推导不出路由（见 ARCHITECTURE.md 客户端节）。
 *
 * 路径统一带 `/api/v1` 前缀（版本前缀已定）。
 */
export const routes = new Hono<{ Variables: AppVariables }>()
  // ── 健康检查 ──────────────────────────────────────────────────────────────
  .get('/api/v1/health', (c) => {
    const deps = c.get('deps')
    const body = healthResponseSchema.parse({
      status: 'ok',
      now: new Date().toISOString(),
      timezone: deps.tz.tzid,
    })
    return c.json(body)
  })

  // ── 鉴权：注册 ────────────────────────────────────────────────────────────
  .post(
    '/api/v1/auth/register',
    zValidator('json', registerRequestSchema, (result, c) => {
      return checkValidation(result, c)
    }),
    (c) => {
      // P0 只定契约，实现留给 P4（D8：限流与多用户流程在 P4）
      return c.json(
        { error: { code: 'not_implemented', message: '注册流程将在 P4 实现' } } satisfies ApiError,
        501,
      )
    },
  )

  // ── 鉴权：登录 ────────────────────────────────────────────────────────────
  .post(
    '/api/v1/auth/login',
    zValidator('json', loginRequestSchema, (result, c) => {
      return checkValidation(result, c)
    }),
    (c) => {
      return c.json(
        { error: { code: 'not_implemented', message: '登录流程将在 P4 实现' } } satisfies ApiError,
        501,
      )
    },
  )

  // ── 鉴权：登出 ────────────────────────────────────────────────────────────
  .post('/api/v1/auth/logout', requireAuth, (c) => {
    // 真撤销：删除 sessions 行（而不是只清 cookie）
    return c.json(
      { error: { code: 'not_implemented', message: '登出流程将在 P4 实现' } } satisfies ApiError,
      501,
    )
  })

  // ── 鉴权：当前用户 ────────────────────────────────────────────────────────
  .get('/api/v1/auth/me', requireAuth, (c) => {
    return c.json(
      { error: { code: 'not_implemented', message: '用户信息将在 P4 实现' } } satisfies ApiError,
      501,
    )
  })

/**
 * 校验失败的统一响应：**400 + 逐条 issue**。
 * 不静默补默认值 —— 请求不合契约就是错，要让人看见哪里错了。
 */
function validationError(c: Context, issues: readonly unknown[]) {
  return c.json(
    {
      error: {
        code: 'validation_failed',
        message: '请求参数不符合约定',
        details: issues,
      },
    } satisfies ApiError,
    400,
  )
}

/**
 * zValidator 的回调：校验通过返回 `undefined`（让请求继续），
 * 失败返回 400 响应。
 *
 * 之所以抽成函数而不是内联 if：`noImplicitReturns` 要求每条路径都有返回值，
 * 内联 if 的「通过」分支没有返回值会报 TS7030。这样写既满足规则，
 * 又保持了「不静默兜底」——失败一定是一条明确的 400。
 */
function checkValidation(
  result: { success: boolean; error?: { issues: readonly unknown[] } },
  c: Context,
) {
  if (result.success) return undefined
  return validationError(c, result.error?.issues ?? [])
}

/**
 * 供客户端 `hc<AppRoutes>` 使用的类型。
 * 这就是「客户端不再手写请求/响应类型」的落点。
 */
export type AppRoutes = typeof routes
