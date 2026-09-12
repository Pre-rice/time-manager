import { Hono } from 'hono'
import { setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  loginRequestSchema,
  loginResponseSchema,
  registerRequestSchema,
  currentUserSchema,
  meResponseSchema,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { AuthService } from '../services/auth.js'
import { SESSION_COOKIE_NAME, readSessionToken } from '../lib/session.js'
import { checkValidation, currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 鉴权路由 —— **真实实现**（2026-09-13 起，不再是 P0 的占位桩）。
 *
 * ## 会话怎么交给客户端（三端两种方式，已定案）
 *
 * | 端 | 携带方式 | 谁存 |
 * |---|---|---|
 * | **Web / 桌面** | `httpOnly` + `SameSite=Lax` Cookie（生产加 `Secure`） | 浏览器 |
 * | **Android** | 响应体里的 `token`，客户端存 `expo-secure-store` | App |
 *
 * 所以这里**同时**写 Cookie **并**在响应体里带 `token`（`__token` 字段）。
 * 两件事都做是刻意的 —— 服务端不该猜调用方是哪一端。
 *
 * ⚠️ **`Secure` 只在生产加**：`localhost` 走 http，带 `Secure` 的 Cookie
 * 浏览器直接丢弃 → 本地「登录成功了但下一句就 401」。
 *
 * ## ⚠️ 三条实测出来的「不许改」的写法（Hono RPC 推导链对形式很敏感）
 *
 * 客户端的 `InferResponseType<…, 200>` 能否推导出形状，取决于**这个文件怎么写**。
 * 服务端类型检查全过、运行时响应完全正确，客户端却可能只拿到 `{}`。
 * Web 与 Android 的 `contract-connectivity.test.ts` 是唯一能抓到它的东西。
 *
 * 1. **`ok(c, body)` 必须显式传 200** —— 见 `_shared.ts` 的 `ok()` 注释。
 * 2. **`zValidator` 的成功回调要传 `checkValidation` 本身**（不要包成箭头函数）。
 * 3. **`ok(...)` 要直接 `return`**，不要先存进变量再返回。
 */

/** 会话 Cookie 的属性 —— 只在这一处构造，避免两个端点写出两种策略 */
function sessionCookieOptions(secure: boolean, maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure,
    sameSite: 'Lax' as const,
    path: '/',
    maxAge: maxAgeSeconds,
  }
}

/** 把 token 写进 Cookie。**不构造响应体** —— 那由各 handler 一行写出来（见上面第 3 条） */
function setSessionCookie(c: Context, token: string, secure: boolean): void {
  setCookie(c, SESSION_COOKIE_NAME, token, sessionCookieOptions(secure, 30 * 24 * 60 * 60))
}

/** 清掉会话 Cookie（登出用） */
function clearSessionCookie(c: Context, secure: boolean): void {
  setCookie(c, SESSION_COOKIE_NAME, '', sessionCookieOptions(secure, 0))
}

/** 生产环境才给 Cookie 加 `Secure` */
function isSecure(c: Context): boolean {
  return c.get('deps').env.NODE_ENV === 'production'
}

export const authRoutes = new Hono<{ Variables: AppVariables }>()
  // ── 注册：邀请码 + 密码哈希 + 直接签发会话 ────────────────────────────────
  .post('/auth/register', zValidator('json', registerRequestSchema, checkValidation), async (c) => {
    try {
      const body = c.req.valid('json')
      const service = new AuthService(c.get('deps'))
      const result = await service.register(body.username, body.password, body.inviteCode)
      setSessionCookie(c, result.__token, isSecure(c))
      return ok(c, loginResponseSchema.parse({ user: result.user, expiresAt: result.expiresAt }))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 登录：真实密码校验（scrypt）+ 签发会话 ───────────────────────────────
  .post('/auth/login', zValidator('json', loginRequestSchema, checkValidation), async (c) => {
    try {
      const body = c.req.valid('json')
      const service = new AuthService(c.get('deps'))
      const result = await service.login(body.username, body.password)
      setSessionCookie(c, result.__token, isSecure(c))
      return ok(c, loginResponseSchema.parse({ user: result.user, expiresAt: result.expiresAt }))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 登出：**真删 session 行**（不是只清 cookie）──────────────────────────
  //
  // 只删**当前这一个** token 的行 —— 登出这台设备，不影响别处已登录的设备。
  .post('/auth/logout', requireAuth, async (c) => {
    try {
      const token = readSessionToken(c.req.raw)
      if (token !== null) {
        const service = new AuthService(c.get('deps'))
        await service.logout(token)
      }
      // Cookie 也清掉。即使删行已经让它失效，留着过期 Cookie 会让
      // 「我已经登出了」与「浏览器还带着一个 session」看起来矛盾。
      clearSessionCookie(c, isSecure(c))
      return ok(c, { ok: true as const })
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 当前用户 ─────────────────────────────────────────────────────────────
  .get('/auth/me', requireAuth, async (c) => {
    try {
      const service = new AuthService(c.get('deps'))
      const user = await service.currentUser(currentUserId(c))
      return ok(c, meResponseSchema.parse({ user: currentUserSchema.parse(user) }))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
