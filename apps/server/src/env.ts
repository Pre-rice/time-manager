import { z } from 'zod'

/**
 * 环境变量校验 —— 缺失或格式不对即**启动失败**。
 *
 * 这是「禁止用默认值顶替真实数据」这条铁律在配置层的落地：
 * 不提供任何有意义的默认值，宁可起不来，也不带着错误配置跑起来。
 * （唯一例外是 APP_TIMEZONE —— 它有明确、安全、不涉及数据的默认值。）
 *
 * 客户端的 VITE_* / EXPO_PUBLIC_* 变量不在这里：它们由客户端构建时注入。
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),

  // ── 数据库 ──────────────────────────────────────────────────────────────
  /**
   * 运行时查询用（Neon **pooler** 连接串，主机名带 `-pooler`）。
   * 为 Serverless 设计，配合 `neon-http` 驱动绕开连接池问题。
   */
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL 不能为空')
    .refine((v) => v.startsWith('postgres://') || v.startsWith('postgresql://'), {
      message: 'DATABASE_URL 必须是 postgres:// 或 postgresql:// 开头的连接串',
    }),

  // ── 安全 ────────────────────────────────────────────────────────────────
  /** session token 的哈希盐 */
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET 至少 32 个字符'),
  /** 凭据加密主密钥（复旦密码、AI api_key 共用）。绝不入库、绝不进日志。 */
  CREDENTIAL_MASTER_KEY: z.string().min(32, 'CREDENTIAL_MASTER_KEY 至少 32 个字符'),
  /*
   * ⚠️ **`INVITE_CODE` 已删除**（2026-09-17）。
   *
   * 它原来是 `z.string().min(1)` 的**必填项**，但**全 `apps/server/src` 零读取点** ——
   * 邀请码那条比对随「登录与注册合并」一起被删掉之后，这个变量就成了纯粹的负担：
   * **部署时少填一个就起不来，而它毫无用处**。
   *
   * 邀请码本身（以及"公网部署前必须加回来"这件事）记在 `docs/决策日志.md`。
   * 真要加回来时，别只加环境变量 —— 契约、服务端、客户端与 `.env.example` 要一起改。
   */

  // ── 业务 ────────────────────────────────────────────────────────────────
  /**
   * 业务时区。只影响「业务日期归属」的换算，不影响存储（一律 UTC）。
   * 这里给默认值是安全的：它不顶替任何真实数据，且 Asia/Shanghai 是本项目的实际取值。
   */
  APP_TIMEZONE: z.string().min(1).default('Asia/Shanghai'),

  // ── 地址 ────────────────────────────────────────────────────────────────
  PUBLIC_BASE_URL: z.url('PUBLIC_BASE_URL 必须是合法 URL'),
  WEB_BASE_URL: z.url('WEB_BASE_URL 必须是合法 URL'),
})

export type Env = Readonly<z.infer<typeof envSchema>>

/**
 * 解析并校验环境变量。
 *
 * @throws 校验失败时抛错，错误信息**逐字段列出**原始问题（不概括、不吞掉），
 *         便于直接照着修。
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source)
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const field = issue.path.join('.') || '(根)'
      return `  - ${field}: ${issue.message}`
    })
    throw new Error(`环境变量校验失败：\n${lines.join('\n')}`)
  }
  return Object.freeze(result.data)
}

/** 业务时区换算器所需的 tzid —— 由 parseEnv 保证是合法字符串，合法性在 createBusinessTimeZone 处校验 */
export const APP_TIMEZONE_KEY = 'APP_TIMEZONE' as const
