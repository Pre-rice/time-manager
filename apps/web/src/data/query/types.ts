/**
 * 查询层的**对外形状与错误翻译**。
 *
 * 为什么单独一个文件（2026-09-18 整理）：`query/client.ts` 有 2000 行，而其中
 * 三百行是**类型、常量与两个纯函数**（`LoadState` / `AppSnapshot` / `QueryClient` 接口、
 * `EMPTY_SNAPSHOT`、`toLoadError`、`messageOf`、两个 `writeErrors` 的 id）——
 * 界面组件（`SyncStatusLine` / `DataState` / `ConflictBanner` …）只需要这一层，
 * 却被迫 import 整个 2000 行的数据层。
 *
 * ⛔ 这里**不放**任何需要运行时状态的东西：工厂、缓存、轮询都还在 `query/client.ts` 里。
 */

import type {
  CalendarMarker,
  CreateEventRequest,
  CreateGoalRequest,
  CreateTaskRequest,
  CredentialStatus,
  CurrentSemester,
  CurrentUser,
  EventOccurrence,
  EventRow,
  Failure,
  GoalRow,
  JobRun,
  LoginRequest,
  OccurrencePatchRequest,
  PutFudanCredentialRequest,
  RegisterRequest,
  TaskRow,
  UpdateEventRequest,
  UpdateGoalRequest,
  UpdateTaskRequest,
} from '@tm/shared/contracts'
import type { Clock } from '../../domain/time.js'
import { ApiRequestError } from '../http/errors.js'
import type { StorageAdapter } from '../storage.js'
import type { DataSource } from '../types.js'

/**
 * 鉴权失败的 `writeErrors` id。
 *
 * 用一个常量而不是散落的字面量：界面要按它取「这一次进入为什么没成」
 * 的原因（`dismissWriteError(AUTH_ERROR_ID)` 也用它），写错一个字符
 * 就变成「错误提示永远不消失」这种难查的问题。
 */
export const AUTH_ERROR_ID = 'auth'

/**
 * 凭据写入 / 删除失败的 `writeErrors` id —— 与 `AUTH_ERROR_ID` 同一个用法。
 *
 * 界面（设置页那一行展开出来的表单）按它取「这一次为什么没成」的原因，
 * **不再自己编一句含糊的话**（服务端 400 的原文逐字带过来）。
 */
export const CREDENTIAL_ERROR_ID = 'fudan-credential'

/** 从任意错误里取出**给人看**的一句话（不吞掉原因，也不编一句） */
export function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

export interface CacheEnvelope<T> {
  data: T
  cachedAt: string
  schemaVersion: number
}

/** 读缓存的结果 —— 「没有」「版本不符被丢弃」「有」是三种不同的事 */
export type CacheRead<T> =
  | { kind: 'hit'; data: T; cachedAt: string }
  | { kind: 'miss' }
  | { kind: 'discarded'; reason: string }

// ─────────────────────────────────────────────────────────────────────────────
// 加载状态（**这是「失败不装成空」的落点**）
// ─────────────────────────────────────────────────────────────────────────────

export type LoadState<T> =
  /** 还没有任何数据，正在首次加载 */
  | { kind: 'loading' }
  /** 有数据。`error` 非空表示「显示的是缓存，最近一次刷新失败了」 */
  | { kind: 'ready'; data: T; cachedAt: string | null; error: LoadError | null }
  /** 一点数据都没有，且加载失败 —— 界面必须显示明确错误 + 重试 */
  | { kind: 'failed'; error: LoadError }
  /** 数据与契约不符（客户端可能版本过旧）。与「网络失败」不是一回事 */
  | { kind: 'contract-violation'; issues: string[]; message: string }

export interface LoadError {
  message: string
  /** 需要重新登录 */
  unauthorized: boolean
  /** 原始错误（供设置页展开查看，不吞掉） */
  raw: string
}

export function toLoadError(cause: unknown): LoadError {
  if (cause instanceof ApiRequestError) {
    return { message: cause.message, unauthorized: cause.isUnauthorized, raw: cause.message }
  }
  const message = cause instanceof Error ? cause.message : String(cause)
  return { message: '无法连接服务端', unauthorized: false, raw: message }
}

// ─────────────────────────────────────────────────────────────────────────────
// 冲突（用户必须做决定的状态，不是异常）
// ─────────────────────────────────────────────────────────────────────────────

/** 一条冲突的差异。服务端可能给不出版本详情，这时 `server` 为 `null` 且如实说明 */
export interface ConflictView {
  server: EventRow | TaskRow | GoalRow | null
  clientUpdatedAt: string | null
  fields: string[]
}

export interface PendingConflict {
  /** 原记录 id，用于在用户解决冲突后结束对应的编辑草稿。 */
  id?: string
  entity: 'event' | 'task' | 'goal'
  /** 给人看的说明（哪一条、什么问题） */
  label: string
  detail: ConflictView
  /** 用户选择「用我的覆盖」时执行 —— 会带上服务端最新版本重试 */
  retry: () => void
}

// ─────────────────────────────────────────────────────────────────────────────
// 快照
// ─────────────────────────────────────────────────────────────────────────────

export interface SyncSummary {
  lastRun: JobRun | null
  failures: Failure[]
  running: boolean
}

/**
 * 会话状态 —— `currentUser` 这条**查询**的载体。
 *
 * ## 为什么是 `LoadState<CurrentUser | null>` 而不是 `CurrentUser | null`
 *
 * 两种「没有用户」必须分得开，否则界面只能显示登录页，而用户根本不知道
 * 是「服务端连不上」还是「自己没登录」：
 *
 *   - `ready` + `data: null` → **未登录**。这是正常状态，界面该显示登录入口
 *   - `failed`               → **服务端出问题了**。界面必须显示明确错误 + 重试，
 *                              绝不允许把 500 显示成「未登录」（那是静默兜底）
 *   - `loading`              → 还不知道。首次进入时不能先闪一下登录页
 *
 * 会话一变就要让订阅者看到，所以它必须在 `AppSnapshot` 里 —— 这是
 * 「别处能订阅到会话变了」的落点（`useSyncExternalStore` 订阅的就是这份快照）。
 */
export type SessionState = LoadState<CurrentUser | null>

export interface AppSnapshot {
  events: LoadState<EventOccurrence[]>
  tasks: LoadState<TaskRow[]>
  goals: LoadState<GoalRow[]>
  markers: LoadState<CalendarMarker[]>
  sync: LoadState<SyncSummary>
  /**
   * 当前学期（服务端在同步时写下）。
   *
   * 今天页的「第 N 教学周」靠它。**`ready` + `data === null` = 还没成功同步过**
   * —— 那时界面显示「未设置学期起始日」，绝不用估算的日期顶替。
   */
  semester: LoadState<CurrentSemester | null>
  /**
   * 复旦凭据**状态**（只有「配了没有 / 什么时候更新的」，契约里没有值）。
   *
   * 三态与别处同一条纪律：`loading` 是还不知道，`failed` 是**取不到**
   * （绝不允许显示成「未录入」—— 那会把服务端故障说成用户没配过），
   * `ready` + `configured: false` 才是真的「没配过」。
   */
  credential: LoadState<CredentialStatus>
  /** 当前会话（见 `SessionState` 的说明：`ready` + `null` = 未登录） */
  session: SessionState
  /** 正在提交的写操作对应的实体 id —— 界面据此显示「提交中」 */
  pendingIds: readonly string[]
  /** 冲突队列。非空时必须让用户看见（规则 4） */
  conflicts: readonly PendingConflict[]
  /** 写操作失败的提示（规则 6：失败回滚**可见**，且带原因） */
  writeErrors: readonly { id: string; message: string }[]
  /** 缓存被丢弃等的记录（§10.2 第 1 层要求「丢弃动作要能记一条日志」） */
  anomalies: readonly string[]
}

export const EMPTY_SNAPSHOT: AppSnapshot = {
  events: { kind: 'loading' },
  tasks: { kind: 'loading' },
  goals: { kind: 'loading' },
  markers: { kind: 'loading' },
  sync: { kind: 'loading' },
  semester: { kind: 'loading' },
  credential: { kind: 'loading' },
  session: { kind: 'loading' },
  pendingIds: [],
  conflicts: [],
  writeErrors: [],
  anomalies: [],
}

export interface RefreshOutcome {
  ok: boolean
  /** 失败原因（`ok` 为 false 时一定有，除非是主动取消） */
  error: LoadError | null
}

export interface QueryClient {
  /** 会话隔离后的助手接口；历史与过程只保存在服务端，不写业务缓存。 */
  assistant: DataSource['assistant']
  feishu: DataSource['feishu']
  subscribe(listener: () => void): () => void
  getSnapshot(): AppSnapshot

  /** 首次加载：先渲染缓存，再后台拉取 */
  start(): Promise<void>
  /** 重新拉取全部（同步按钮、下拉刷新用） */
  refreshAll(): Promise<RefreshOutcome>
  /** 载入一个日程窗口（跨月按需扩窗）。结果**合并**进已有数据，不是替换 */
  loadEventsWindow(fromIsoDate: string, toIsoDate: string): Promise<RefreshOutcome>

  /**
   * **重新取当前会话** —— `currentUser` 这条查询的唯一执行者。
   *
   * 什么时候需要它：调用方主动想知道「现在登录着谁」（如路由守卫）。
   * 语义与 `refreshAll` 不同，**刻意没有返回值**：未登录是正常结果，
   * 不是「失败」，用 `ok: boolean` 表达会把「没登录」误报成一次失败。
   */
  refreshSession(): Promise<void>
  /**
   * **注册** —— 成功即已登录（服务端在这一步就签发会话并写 Cookie，
   * 客户端**不需要再调一次 `login`**）。
   *
   * 为什么注册与登录是**两个**动作而不是合并成一个（2026-09-14 用户定案）：
   * 合并之后用户名打错一个字母**不会报错，而是默默建了一个新账号** ——
   * 用户看到空列表会以为「我的数据没了」。两个明确的动作把这个坑消灭掉，
   * 而不是靠一个 `created` 标记去事后提示。
   */
  register(body: RegisterRequest): Promise<boolean>
  /** 登录，**不建号**（服务端的 `POST /auth/login` 语义） */
  login(body: LoginRequest): Promise<boolean>
  /** 登出。成功后会话查询立即变成「未登录」，并丢掉属于上个账号的内存数据 */
  logout(): Promise<boolean>

  createEvent(body: CreateEventRequest): Promise<boolean>
  updateEvent(id: string, body: Omit<UpdateEventRequest, 'clientUpdatedAt'>): Promise<boolean>
  deleteEvent(id: string): Promise<boolean>
  /**
   * **只改这一次** —— 改的是「某一次发生」，与 `updateEvent`（改整条系列）是两件事。
   *
   * `sourceEventId` 是**源记录**的 id：例外行挂在系列上，版本基线也取自源记录
   * （见 `occurrencePatchRequestSchema`）。`body.recurrenceAt` 是这一次的**原始**时刻。
   */
  patchOccurrence(
    sourceEventId: string,
    body: Omit<OccurrencePatchRequest, 'clientUpdatedAt'>,
  ): Promise<boolean>
  /** **撤销单次修改** —— 删掉那条例外行，让这一次回归系列 */
  deleteOccurrence(sourceEventId: string, recurrenceAt: string): Promise<boolean>
  createPreparation(
    parent: EventOccurrence,
    input: { title: string; startAt: string; durationMin: number },
  ): Promise<boolean>
  /**
   * 取源记录的权威版本 —— 打开编辑框时调用。
   *
   * **为什么需要这一步**：契约里 `EventOccurrence`（一次发生）**不含** `updatedAt`
   * ——那是源记录的属性。而写操作的冲突检测必须带 `clientUpdatedAt`。
   * 所以写之前必须先拿到权威版本，**不能拿本地时间凑一个**（那是造数据）。
   *
   * @returns 源记录的版本；取不到时返回 `null`，界面应提示「无法编辑，请刷新」
   */
  loadSourceVersion(sourceEventId: string): Promise<string | null>
  /**
   * 取源记录的**完整一行**（编辑重复日程要算「起始日期」与「第几次」）。
   * 取不到时返回 `null`，界面据此如实说明，**不拿这一次的日期冒充系列起点**。
   */
  loadSourceEvent(sourceEventId: string): Promise<EventRow | null>
  loadSourceTask(id: string): Promise<TaskRow | null>
  loadSourceGoal(id: string): Promise<GoalRow | null>

  createTask(body: CreateTaskRequest): Promise<boolean>
  setTaskStatus(id: string, status: TaskRow['status']): Promise<boolean>
  updateTask(id: string, body: Omit<UpdateTaskRequest, 'clientUpdatedAt'>): Promise<boolean>
  deleteTask(id: string): Promise<boolean>

  createGoal(body: CreateGoalRequest): Promise<boolean>
  updateGoal(
    id: string,
    body: Omit<UpdateGoalRequest, 'clientUpdatedAt'>,
    clientUpdatedAt?: string,
  ): Promise<boolean>
  deleteGoal(id: string, clientUpdatedAt?: string): Promise<boolean>

  triggerSync(): Promise<void>

  /**
   * **录入 / 更换复旦凭据**（首次录入与改密码是同一个动作）。
   *
   * ## 为什么没有乐观更新
   *
   * `withOptimistic` 是给「本地先改、失败回滚」用的，而凭据**根本没有可以
   * 先改的本地产物** —— 契约的读接口不回显任何凭据字段，本地也就没有那份数据。
   * 所以这里老老实实等服务端，成功之后用**服务端返回的状态**（`configured`
   * 与 `updatedAt`）覆盖本地那份，**不拿本地时间凑一个 `updatedAt`**。
   *
   * ## 失败
   *
   * 返回 `false`，原因按 `AUTH_ERROR_ID` 那条既有的做法放进
   * `writeErrors`（id 为 `CREDENTIAL_ERROR_ID`），表单从那里读**服务端原文**。
   * 状态**原封不动** —— 失败绝不允许把「已录入」改写成「未录入」。
   */
  saveFudanCredential(body: PutFudanCredentialRequest): Promise<boolean>
  /** 删除凭据。成功之后那一行回到「未录入」 */
  deleteFudanCredential(): Promise<boolean>

  /** 用户选择「保留服务端版本」，把冲突从队列里去掉 */
  dismissConflict(index: number): void
  /** 用户选择「用我的覆盖」，按服务端最新版本重试一次 */
  resolveConflictWithMine(index: number): void
  dismissWriteError(id: string): void
  /** 设置页的「清空本地缓存」 */
  clearCache(): Promise<void>
}

export interface CreateQueryClientOptions {
  source: DataSource
  storage: StorageAdapter
  clock: Clock
}
