import { z } from 'zod'
import { isAbsolute } from 'node:path'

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
  DATABASE_DRIVER: z.enum(['neon', 'postgres']).optional(),
  /** 运行时查询连接串，由 DATABASE_DRIVER 选择传输方式。 */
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
  /** Vercel Cron 独立密钥；开发期可不配置，但每日入口会明确拒绝执行。 */
  CRON_SECRET: z.string().min(32, 'CRON_SECRET 至少 32 个字符').optional(),
  FEISHU_APP_ID: z.string().min(1).optional(),
  FEISHU_APP_SECRET: z.string().min(1).optional(),

  // ── 业务 ────────────────────────────────────────────────────────────────
  /**
   * 业务时区。只影响「业务日期归属」的换算，不影响存储（一律 UTC）。
   * 这里给默认值是安全的：它不顶替任何真实数据，且 Asia/Shanghai 是本项目的实际取值。
   */
  APP_TIMEZONE: z.string().min(1).default('Asia/Shanghai'),
  /** 真实模型列表核验后的默认型号；密钥按用户入库，不从此处共享。 */
  AI_MODEL: z.string().min(1).optional(),
  /** 本机资料目录；不配置时按当前系统的用户数据目录保存。 */
  AGENT_STORAGE_ROOT: z.string().refine(isAbsolute, 'AGENT_STORAGE_ROOT 必须是绝对路径').optional(),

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
  if (result.data.NODE_ENV === 'production' && result.data.CRON_SECRET === undefined) {
    throw new Error('环境变量校验失败：\n  - CRON_SECRET: 生产环境必须配置独立的每日调度密钥')
  }
  if (Boolean(result.data.FEISHU_APP_ID) !== Boolean(result.data.FEISHU_APP_SECRET)) {
    throw new Error('环境变量校验失败：FEISHU_APP_ID 与 FEISHU_APP_SECRET 必须同时配置')
  }
  return Object.freeze(result.data)
}
