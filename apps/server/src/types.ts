import type { Database } from './db/client.js'
import type { Env } from './env.js'
import type { BusinessTimeZone } from '@tm/shared'
import type { fetchFudanData } from '@tm/shared/fudan/fetch'
import type { fetchElearningData } from '@tm/shared/elearning/fetch'

/**
 * 应用依赖容器 —— 通过 Hono 的 context 传递，不用模块级单例。
 *
 * 为什么用依赖注入而不是全局单例：测试里可以塞入假 db，
 * P0 的测试策略就是「用假 db，不引入 testcontainers」（见 D10）。
 */

/**
 * 抓取函数 —— 与 `packages/shared/src/fudan/fetch.ts` 的 `fetchFudanData` **同形**。
 *
 * 为什么在这里再起一个名字而不是直接用 `typeof fetchFudanData`：注入点需要一个
 * 可引用的类型名（`AppDeps` 上的字段），而 `Parameters<…>[0]` 那种写法在
 * 「假实现要不要接住 options」这件事上表达得不清楚。
 *
 * 为什么必须可注入：真实 CAS 认证 + 真实抓取**在本机无条件验证**
 * （没有真实学号密码，也没有真实教务环境）。把网络这一层做成注入点，
 * 「解析 → 换算 → 落库 → 冲突 → 失败留痕」这一整条链才能用真实 fixture 跑测试。
 * 注意注入的是**整个抓取函数**而不是 `fetch` 本身：`fetchFudanData` 内部
 * 还会做 6 步 CAS 认证与三个解析器，只换 `fetch` 的话那些仍然要连真网络。
 */
export type FudanFetchFn = typeof fetchFudanData

/**
 * eLearning 抓取函数 —— 与 `packages/shared/src/elearning/fetch.ts` 的
 * `fetchElearningData` **同形**。理由与 `FudanFetchFn` 一样：把网络那一层做成注入点，
 * 「解析 → 落库 → 冲突 → 失败留痕」才能用真实 fixture 跑测试。
 */
export type ElearningFetchFn = typeof fetchElearningData

/**
 * 后台任务的执行方式。
 *
 * 抓取要几十秒，`POST /sync/fudan` 的契约是「**已被接受**，不是已完成」
 * （`triggerSyncResponseSchema`），所以抓取不能挂在请求上等它跑完。
 *
 * 传了就用它（测试里用来把后台任务收起来 `await`，Vercel 入口将来可以传运行时的
 * `waitUntil`）；不传则由路由层就地 fire-and-forget —— **常驻服务器
 * （`serve.ts`）上这是有效的**，但在 Serverless 上响应返回后进程可能被冻结，
 * 长任务会被中断。这条限制如实写在这里：**当前没有接 `waitUntil`**。
 */
export type BackgroundRunner = (task: Promise<unknown>) => void

export interface AppDeps {
  db: Database
  env: Env
  /** 业务时区换算器 —— 全项目唯一做「UTC ↔ 业务日期」换算的地方 */
  tz: BusinessTimeZone
  /** 抓取函数（不传 = 真的走网络，见 `FudanFetchFn`） */
  fudanFetch?: FudanFetchFn
  /** eLearning 抓取函数（不传 = 真的走网络，见 `ElearningFetchFn`） */
  elearningFetch?: ElearningFetchFn
  /** 后台任务的执行方式（不传 = 就地 fire-and-forget，见 `BackgroundRunner`） */
  background?: BackgroundRunner
}

/** Hono 的 Variables 映射：middleware 写入、handler 读取的东西放这里 */
export interface AppVariables {
  deps: AppDeps
  /** 鉴权中间件解析出的当前用户 id */
  userId: string
}
