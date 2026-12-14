import type { Database } from './db/client.js'
import type { Env } from './env.js'
import type { BusinessTimeZone } from '@tm/shared'
import type { fetchFudanData } from '@tm/shared/fudan/fetch'
import type { fetchElearningData } from '@tm/shared/elearning/fetch'
import type { authenticate } from '@tm/shared/elearning/fetch'
import type { LanguageModel, ModelMessage } from 'ai'
import type { AgentDevicesService } from './services/agent/devices.js'
import type { SchoolSyncScope } from './services/jobs.js'
import type {
  AgentArtifact,
  AgentDevice,
  AgentExecutionSpec,
  AgentQueryResponse,
  AgentAutomationTarget,
  AgentToolPolicy,
  ItemCommand,
} from '@tm/shared/contracts'

export type AgentToolTarget = AgentAutomationTarget

export type AgentPendingCall = {
  id: string
  toolCallId: string
  modelToolName?: 'run_command'
  at: string
  permission?: import('@tm/shared/contracts').AgentPermission
  spec:
    | AgentExecutionSpec
    | { kind: 'material_download'; materialId: string; fileId: string }
    | { kind: 'sync_fudan'; scope?: SchoolSyncScope }
  syncRunId?: string
  download?: {
    token: string
    expiresAt: string
    status: 'running' | 'succeeded' | 'failed'
    result: AgentArtifact | null
    error: Record<string, unknown> | null
    terminal: boolean
  }
}

/** 模型在外部工具边界保存状态；恢复只消费持久结果，不重发未知命令。 */
export type AgentModelState = {
  receivedAt?: string
  messages: ModelMessage[]
  pending: AgentPendingCall[]
  target: AgentToolTarget | null
  plan: ItemCommand[] | null
  intent: 'preview' | 'execute'
  trace: AgentQueryResponse['tools']
  usage: AgentQueryResponse['usage']
  stepOffset: number
  consecutiveFailures: number
  summary: string | null
  stream: boolean
}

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
 * Vercel 入口适配到 `waitUntil`，测试收集任务后明确等待；常驻 Node 不传时，
 * 通用提交器持有 Promise 并记录意外异常。业务代码不直接引用平台库。
 */
export type BackgroundRunner = (task: Promise<unknown>) => void

export interface AppDeps {
  /** 仅由显式启用的 Windows 本机常驻入口注入。 */
  localWorkspaces?: {
    origin: URL
    listPolicies(userId: string, devices: AgentDevice[]): Promise<Record<string, AgentToolPolicy>>
    setPolicy(userId: string, device: AgentDevice, policy: AgentToolPolicy): Promise<void>
    select(
      devices: AgentDevicesService,
      userId: string,
      sessionId: string,
      signal: AbortSignal,
    ): Promise<{ device: AgentDevice; workspaceId: string; policy: AgentToolPolicy } | null>
  }
  db: Database
  env: Env
  /** 业务时区换算器 —— 全项目唯一做「UTC ↔ 业务日期」换算的地方 */
  tz: BusinessTimeZone
  /** 抓取函数（不传 = 真的走网络，见 `FudanFetchFn`） */
  fudanFetch?: FudanFetchFn
  /** eLearning 抓取函数（不传 = 真的走网络，见 `ElearningFetchFn`） */
  elearningFetch?: ElearningFetchFn
  /** 测试用真实飞书响应形状，不访问外部账号。 */
  feishuRequest?: typeof fetch
  /** 后台任务的执行方式（不传 = 常驻 Node 直接执行，见 `BackgroundRunner`） */
  background?: BackgroundRunner
  /** 常驻入口直接派发学校同步，按请求唤起的入口仍用独立请求。 */
  dailySyncInProcess?: true
  authClientAddress?: (request: Request) => string | undefined
  /** 模型协议级替身用于验证工具循环；不传时直连用户配置的 DeepSeek。 */
  agentModel?: LanguageModel
  /** 资料获取的认证及外域响应可注入；生产沿用真实 SSO 与受控公网连接器。 */
  elearningAuthenticate?: typeof authenticate
  materialExternalFetch?: typeof fetch
}

/** Hono 的 Variables 映射：middleware 写入、handler 读取的东西放这里 */
export interface AppVariables {
  deps: AppDeps
  /** 鉴权中间件解析出的当前用户 id */
  userId: string
  sessionId: string
  /** 仅 runner 协议鉴权设置，不授予用户会话权限。 */
  runnerIdentity: import('./services/agent/devices.js').AgentDeviceIdentity
}
