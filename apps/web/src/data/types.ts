import type {
  CreateEventRequest,
  CreateGoalRequest,
  CreateTaskRequest,
  ListEventsQuery,
  ListMarkersQuery,
  ListTasksQuery,
  UpdateEventRequest,
  UpdateGoalRequest,
  UpdateTaskRequest,
  EventRow,
  EventResponse,
  GoalResponse,
  ListEventsResponse,
  ListGoalsResponse,
  ListMarkersResponse,
  ListTasksResponse,
  TaskResponse,
  TriggerSyncResponse,
  SyncStatusResponse,
} from '@tm/shared/contracts'

/**
 * 数据源的类型契约 —— 界面只认这一层。
 *
 * **为什么要有这一层**：P1-C 与 P1-B（服务端）并行开发，界面必须能先用假数据跑起来；
 * 但「假数据」绝不允许渗进组件。所以：
 *
 *   组件 → `DataSource`（本文件的接口式约定）→ 两个实现之一
 *                                                 ├─ MockApiClient（假数据，`data/mock/`）
 *                                                 └─ HttpApiClient（真接口，`data/http/`）
 *
 * 切换只发生在 `src/data/source.ts` **一处**；组件里**没有** `if (mock)` 这种东西。
 * 这与「旧项目数据层重复导致同一字段被解析 4 处」正相反。
 *
 * ⚠️ 三个方法（`createEvent` / `updateEvent` / `deleteEvent`）返回**判别联合**
 * 而不是抛错：并发冲突（409）是需要用户做决定的状态，**不是异常**。
 * 按铁律，它不允许被静默吞掉，所以类型上就不能被 `.catch()` 随手忽略。
 */

/** 单次调用的可选项 */
export interface CallOptions {
  /** 取消本次请求（组件卸载、用户切走）。数据层负责把它透传给底层 */
  signal?: AbortSignal
}

/**
 * 一次 HTTP 响应里我们**真正用到**的那几个成员。
 *
 * 为什么不直接 `import type { ClientResponse } from 'hono/client'`：
 * 那会把 hono 的完整客户端类型拉进所有数据层签名，而这些函数同时要服务
 * 假数据源（它不经过 HTTP）。用最小结构类型，两个实现都能满足。
 */
export interface MinimalResponse {
  readonly status: number
  readonly ok: boolean
  json(): Promise<unknown>
}

/** 并发冲突时服务端给出的两版数据 —— 界面据此展示差异，由用户选择 */
export interface ConflictDetail {
  /** 写操作是否真的成功了（`conflict` 时恒为 `false`） */
  ok: boolean
  /** 服务端当前版本 */
  server: EventRow
  /** 客户端提交的基线（服务端用来判断「你拿的是旧的」） */
  client: string | null
  /** 出现该冲突的字段（能判定时给出；判定不了则为空数组，不猜） */
  fields: string[]
}

export type EventMutationResult =
  /**
   * `event` 为 `null` 只发生在**删除**上：删除没有「新版本」可言。
   * 刻意不在删除时合成一份假的行返回 —— 那等于伪造数据。
   */
  | { kind: 'ok'; event: EventRow | null }
  | { kind: 'conflict'; conflict: ConflictDetail }

export interface DataSource {
  // ── 读 ───────────────────────────────────────────────────────────────────
  /**
   * 区间查询日程。返回值**已经展开重复**（`EventOccurrence[]`），
   * 客户端不自己实现展开 —— 展开在 `@tm/shared/recurrence`，服务端与客户端同一份。
   */
  listEvents(query: ListEventsQuery, options?: CallOptions): Promise<ListEventsResponse>
  /** 取单条源记录（编辑准备时段等场景要用原始行，不是展开后的发生） */
  getEvent(id: string, options?: CallOptions): Promise<EventResponse>
  listTasks(query: ListTasksQuery, options?: CallOptions): Promise<ListTasksResponse>
  listGoals(options?: CallOptions): Promise<ListGoalsResponse>
  listMarkers(query: ListMarkersQuery, options?: CallOptions): Promise<ListMarkersResponse>
  syncStatus(options?: CallOptions): Promise<SyncStatusResponse>

  // ── 写 ───────────────────────────────────────────────────────────────────
  createEvent(body: CreateEventRequest, options?: CallOptions): Promise<EventResponse>
  updateEvent(
    id: string,
    body: UpdateEventRequest,
    options?: CallOptions,
  ): Promise<EventMutationResult>
  deleteEvent(
    id: string,
    clientUpdatedAt: string,
    options?: CallOptions,
  ): Promise<EventMutationResult>

  createTask(body: CreateTaskRequest, options?: CallOptions): Promise<TaskResponse>
  updateTask(id: string, body: UpdateTaskRequest, options?: CallOptions): Promise<TaskResponse>
  deleteTask(id: string, clientUpdatedAt: string, options?: CallOptions): Promise<void>

  createGoal(body: CreateGoalRequest, options?: CallOptions): Promise<GoalResponse>
  updateGoal(id: string, body: UpdateGoalRequest, options?: CallOptions): Promise<GoalResponse>
  deleteGoal(id: string, clientUpdatedAt: string, options?: CallOptions): Promise<void>

  /** 手动同步。**返回「已被接受」而不是「已完成」** —— 抓取可能落在后台跑 */
  triggerSync(options?: CallOptions): Promise<TriggerSyncResponse>
}
