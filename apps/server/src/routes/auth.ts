import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  loginRequestSchema,
  loginResponseSchema,
  registerRequestSchema,
  currentUserSchema,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { checkValidation, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 鉴权路由。
 *
 * ## ⚠️ P1 仍然全是桩（**已定案**：真实注册/登录/登出在 P4）
 *
 * 但**桩的形状必须是真的**，因为 Hono RPC 只在端点确实返回过某状态码时
 * 才推导该状态码的形状（P0 已实测踩到）。所以：
 *
 *   - `login` / `register` / `me` → 返回 **200 + 一眼可辨的占位内容**
 *     （全零 UUID + `P0-PLACEHOLDER-NOT-IMPLEMENTED` + epoch 时间）
 *   - `logout` → 返回 **200 + `{ ok: true }`**
 *
 * 占位内容写得这么显眼是刻意的：它形状正确但内容明确是假的，
 * 既让客户端类型可推导，又不会让人误以为登录成功了。
 *
 * ## 为什么 `register` / `me` 的响应 schema 定义在**这里**而不是 shared
 *
 * 契约基线（`docs/契约基线.md` §2.2）只规定了这两个端点的路径与用途，
 * 没有规定响应形状 —— 因为 P0 时它们只返回 501，没有形状可冻结。
 * 而它们**正确的形状已经存在**：
 *
 *   - 注册的产物就是一次登录 → 复用 `loginResponseSchema`
 *   - 「当前用户」→ 复用 `currentUserSchema`
 *
 * 这是**复用已有 schema**，没有新造第二份字段定义。
 * 但把它提升为共享导出（`registerResponseSchema` / `meResponseSchema`）
 * 需要改 `packages/shared`，而那是主对话线拥有的路径 —— **已列入交付报告的待办**。
 */

/** 一眼可辨的占位用户 —— 形状正确、内容明确是假的 */
export const PLACEHOLDER_USER = {
  id: '00000000-0000-0000-0000-000000000000',
  username: 'P0-PLACEHOLDER-NOT-IMPLEMENTED',
  createdAt: new Date(0).toISOString(),
} as const

export const PLACEHOLDER_EXPIRES_AT = new Date(0).toISOString()

export const authRoutes = new Hono<{ Variables: AppVariables }>()
  // ── 注册（P4 实现真实流程：邀请码 + 密码哈希 + 签发会话）──────────────────
  .post('/auth/register', zValidator('json', registerRequestSchema, checkValidation), (c) => {
    return ok(
      c,
      loginResponseSchema.parse({
        user: PLACEHOLDER_USER,
        expiresAt: PLACEHOLDER_EXPIRES_AT,
      }),
    )
  })

  // ── 登录（P4 实现：真实密码校验 + 签发会话）────────────────────────────────
  .post('/auth/login', zValidator('json', loginRequestSchema, checkValidation), (c) => {
    return ok(
      c,
      loginResponseSchema.parse({
        user: PLACEHOLDER_USER,
        expiresAt: PLACEHOLDER_EXPIRES_AT,
      }),
    )
  })

  // ── 登出 ─────────────────────────────────────────────────────────────────
  //
  // ⚠️ 返回 200 + `{ ok: true }` 而不是 501，原因同上：客户端需要能推导出
  // 成功形状。但它**目前确实什么都没做** ——「真删 session 行」是 P4 的实现内容
  // （见 `docs/契约基线.md` §2.4）。所以在 P4 之前，
  // **前端不要把这个端点当作真实登出来用**。
  .post('/auth/logout', requireAuth, (c) => {
    return ok(c, { ok: true as const })
  })

  // ── 当前用户（P4 实现）────────────────────────────────────────────────────
  .get('/auth/me', requireAuth, (c) => {
    return ok(c, currentUserSchema.parse(PLACEHOLDER_USER))
  })
