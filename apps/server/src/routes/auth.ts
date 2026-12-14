import { Hono } from 'hono'
import type { HttpBindings } from '@hono/node-server'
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
import { FudanSyncService } from '../services/fudanSync.js'
import { consumeLoginAttempt } from '../services/loginRateLimit.js'
import { runInBackground } from '../lib/background.js'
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
 * 所以这里**同时**写 Cookie **并**在响应体里带 `token`。
 * 两件事都做是刻意的 —— 服务端不该猜调用方是哪一端。
 *
 * ⚠️ **2026-09-17 更正**：这里原来写的是「带 `token`（**`__token` 字段**）」。
 * 那句话**误导了很久** —— `__token` 只是 service 层 `LoginResponseWithToken` 的
 * **内部中转字段**（下划线前缀就是"这字段不属于契约"的意思），**从来没进过响应体**。
 * 响应体里的字段名是契约里的 **`token`**（`loginResponseSchema`）。
 *
 * 更糟的是：在补上 `token` 之前，这句注释**让人以为已经做了** ——
 * 而实际上 `parse({ user, expiresAt })` 只传了两个字段，**token 根本没进响应体**，
 * 于是 Android 那条「存 `expo-secure-store`」的设计一直是死的。
 *
 * **认下的代价**：token 进响应体 ⇒ 任何能读到响应体的脚本也能拿到它，
 * `httpOnly` 对 Web 形同虚设。所以 **Web 必须自己保证忽略它**（不许落 `localStorage`）。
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
  // ── 注册：密码哈希 + 直接签发会话 ────────────────────────────────────────
  .post(
    '/auth/register',
    async (c, next) => {
      if (c.get('deps').env.NODE_ENV === 'production') {
        return c.json({ error: { code: 'registration_closed', message: '账号由管理员创建' } }, 403)
      }
      return next()
    },
    zValidator('json', registerRequestSchema, checkValidation),
    async (c) => {
      try {
        const body = c.req.valid('json')
        const service = new AuthService(c.get('deps'))
        const result = await service.register(body.username, body.password)
        setSessionCookie(c, result.__token, isSecure(c))
        return ok(
          c,
          loginResponseSchema.parse({
            user: result.user,
            expiresAt: result.expiresAt,
            token: result.token,
          }),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // ── 登录：真实密码校验（scrypt）+ 签发会话 ───────────────────────────────
  .post('/auth/login', zValidator('json', loginRequestSchema, checkValidation), async (c) => {
    try {
      const body = c.req.valid('json')
      const deps = c.get('deps')
      if (deps.env.NODE_ENV === 'production') {
        const address = deps.authClientAddress
          ? deps.authClientAddress(c.req.raw)
          : (c.env as HttpBindings | undefined)?.incoming.socket.remoteAddress
        const retryAfter = await consumeLoginAttempt(deps, address, body.username)
        if (retryAfter !== null) {
          c.header('Retry-After', String(retryAfter))
          return c.json(
            { error: { code: 'rate_limited', message: '登录尝试过多，请稍后再试' } },
            429,
          )
        }
      }
      const service = new AuthService(deps)
      const result = await service.login(body.username, body.password)
      setSessionCookie(c, result.__token, isSecure(c))
      runInBackground(deps, new FudanSyncService(deps).refreshElearning(result.user.id, 'manual'))
      return ok(
        c,
        loginResponseSchema.parse({
          user: result.user,
          expiresAt: result.expiresAt,
          token: result.token,
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 「进入」（登录与注册合并）**已于 2026-09-14 删除** ─────────────────────
  //
  // 用户先定案合并成一个 `enter` 入口，同日又改回来了，原话：
  // 「登录注册还是要分开，**避免输错用户名**」。
  // 理由正是合并的副作用：用户名打错一个字母不会报错，而是**默默建了个新账号**。
  // 他选择用**两个明确的动作**消灭这个坑，而不是靠一个 `created` 提示去补救。
  //
  // 端点、契约 schema（`enterRequestSchema` / `enterResponseSchema`）与
  // `AuthService.enter` 都已一并删除 —— 留着等于那条路还在服务端敞着。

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
