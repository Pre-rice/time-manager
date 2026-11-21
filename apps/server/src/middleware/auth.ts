import { createMiddleware } from 'hono/factory'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { sessions } from '../db/schema.js'
import { hashSessionToken, readSessionToken } from '../lib/session.js'
import type { AppVariables } from '../types.js'

/**
 * 鉴权中间件 —— 支持两种携带方式（见 ARCHITECTURE.md 客户端节）：
 *   - `Authorization: Bearer <token>` → Windows / Android
 *   - `Cookie: session=<token>`       → Web（httpOnly，JS 读不到，XSS 也偷不走）
 *
 * 取 token 的顺序：**先 Bearer，后 Cookie**。顺序是契约的一部分，
 * 因为它决定了同时存在两者时以谁为准。
 *
 * 用有状态 session 表而非无状态 JWT：为了「登出即失效」与「可撤销」。
 * token 只存哈希 —— 数据库泄露时无法直接冒用。
 */
export const requireAuth = createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
  const token = readSessionToken(c.req.raw)
  if (token === null) {
    return c.json({ error: { code: 'unauthorized', message: '缺少会话凭据' } }, 401)
  }

  const { db } = c.get('deps')
  const tokenHash = await hashSessionToken(token, c.get('deps').env.SESSION_SECRET)

  const rows = await db
    .select({ userId: sessions.userId, expiresAt: sessions.expiresAt, id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.tokenHash, tokenHash),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, new Date()),
      ),
    )
    .limit(1)

  const session = rows[0]
  if (session === undefined) {
    // 未命中 / 已撤销 / 已过期 —— 一律 401，且不区分原因（不泄露是哪一种）
    return c.json({ error: { code: 'unauthorized', message: '会话无效或已过期' } }, 401)
  }

  const now = new Date()

  // 会话策略（已定案）：**30 天有效期 + 滑动续期**
  //
  // 关键在于**滑动续期**而不是期限本身：只要在剩余不足 10 天前用过一次，
  // 就自动延长到 30 天。所以日常使用中「永不登出」，期限只在
  // 「整整一个月没碰过这个应用」时才触发。
  //
  // 为什么是 30 天而不是更长：既然滑动续期已经让日常永不登出，
  // 期限长短对体验几乎无影响，那就设短一点换取更小的泄露窗口
  // （手机丢失/旧设备遗忘登录时，最多被用 30 天）。
  const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
  const RENEW_THRESHOLD_MS = 10 * 24 * 60 * 60 * 1000
  const shouldRenew = session.expiresAt.getTime() - now.getTime() < RENEW_THRESHOLD_MS

  await db
    .update(sessions)
    .set({
      lastUsedAt: now,
      ...(shouldRenew ? { expiresAt: new Date(now.getTime() + SESSION_TTL_MS) } : {}),
    })
    .where(eq(sessions.id, session.id))

  c.set('userId', session.userId)
  c.set('sessionId', session.id)
  return next()
})
