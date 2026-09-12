import { z } from 'zod'

/**
 * API 契约 —— 请求/响应的形状定义，客户端与服务端**共用同一份**。
 *
 * 分层（见 ARCHITECTURE.md 客户端节「类型真相源」）：
 *   Drizzle 表定义 → drizzle-zod 派生 Zod schema → z.infer 派生 TS 类型
 * 三层单向派生，**不手工维护多套**。
 *
 * 注意：表 schema 与 API 请求体**不是一回事** ——
 *   创建请求没有 id / createdAt；更新请求所有字段可选。
 * 所以这里用 `.omit()` / `.partial()` 从基础 schema 组合，**不重抄字段列表**。
 * （P0 尚未接入 drizzle-zod 的派生，先手写这批契约；接入后由派生替换，
 *   届时请求 schema 自动跟随表结构变化。）
 *
 * 契约冻结后即为基线：客户端通过 Hono RPC 推导类型，不再手写请求/响应类型。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 通用
// ─────────────────────────────────────────────────────────────────────────────

/** 统一错误形状。`message` 面向人可读，`details` 放原始信息（供排查，不吞掉） */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
})
export type ApiError = z.infer<typeof apiErrorSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 鉴权
// ─────────────────────────────────────────────────────────────────────────────

export const loginRequestSchema = z.object({
  username: z.string().min(1, '用户名不能为空'),
  password: z.string().min(1, '密码不能为空'),
})
export type LoginRequest = z.infer<typeof loginRequestSchema>

export const registerRequestSchema = z.object({
  username: z.string().min(3, '用户名至少 3 个字符').max(64),
  password: z.string().min(8, '密码至少 8 个字符').max(256),
  /** 邀请码：与环境变量 INVITE_CODE 比对，限制谁能注册 */
  inviteCode: z.string().min(1, '邀请码不能为空'),
})
export type RegisterRequest = z.infer<typeof registerRequestSchema>

/**
 * 当前用户。**注意这里没有 password_hash，也永远不会有** ——
 * 凭据与密码类字段「只进不出」。
 */
export const currentUserSchema = z.object({
  id: z.uuid(),
  username: z.string(),
  createdAt: z.iso.datetime(),
})
export type CurrentUser = z.infer<typeof currentUserSchema>

export const loginResponseSchema = z.object({
  user: currentUserSchema,
  /** 会话过期时刻（UTC ISO）。客户端据此判断是否需要续期 */
  expiresAt: z.iso.datetime(),
})
export type LoginResponse = z.infer<typeof loginResponseSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 健康检查
// ─────────────────────────────────────────────────────────────────────────────

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  /** 服务端当前时间（UTC ISO）—— 客户端可用它判断本地时钟偏差 */
  now: z.iso.datetime(),
  /** 业务时区，客户端据此做日期归属换算，不自己猜 */
  timezone: z.string(),
})
export type HealthResponse = z.infer<typeof healthResponseSchema>
