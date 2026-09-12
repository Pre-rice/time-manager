import type { Database } from './db/client.js'
import type { Env } from './env.js'
import type { BusinessTimeZone } from '@tm/shared'

/**
 * 应用依赖容器 —— 通过 Hono 的 context 传递，不用模块级单例。
 *
 * 为什么用依赖注入而不是全局单例：测试里可以塞入假 db，
 * P0 的测试策略就是「用假 db，不引入 testcontainers」（见 D10）。
 */
export interface AppDeps {
  db: Database
  env: Env
  /** 业务时区换算器 —— 全项目唯一做「UTC ↔ 业务日期」换算的地方 */
  tz: BusinessTimeZone
}

/** Hono 的 Variables 映射：middleware 写入、handler 读取的东西放这里 */
export interface AppVariables {
  deps: AppDeps
  /** 鉴权中间件解析出的当前用户 id */
  userId: string
}
