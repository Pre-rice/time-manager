import type {
  agentDevicesResponseSchema,
  feishuGroupsSchema,
  FeishuAddMode,
  FeishuSettings,
  FeishuSubscription,
  selectLocalWorkspaceResponseSchema,
  setLocalWorkspacePolicySchema,
  AgentArtifact,
  LocalReviewGrant,
  AgentUploadInput,
  AgentTask,
  AgentSchoolSubmission,
  AgentTaskRequest,
  AgentPlanRequest,
  AgentEditRequest,
  ReviseAgentAutomationDraft,
  AgentConversationQuery,
  AgentConversationResponse,
  AiCredentialStatus,
  PutAiCredentialRequest,
  CreateEventRequest,
  CreateGoalRequest,
  CreateTaskRequest,
  CredentialStatusResponse,
  CurrentUser,
  ListEventsQuery,
  ListMarkersQuery,
  ListTasksQuery,
  LoginRequest,
  LoginResponse,
  OccurrenceDeleteRequest,
  OccurrencePatchRequest,
  PutFudanCredentialRequest,
  RegisterRequest,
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
  CurrentSemesterResponse,
  TaskResponse,
  TriggerSyncResponse,
  SyncStatusResponse,
} from '@tm/shared/contracts'
import type { z } from 'zod'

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
 *
 * 同理，`currentUser` 在**未登录**时返回 `null` 而不是抛错 —— 401 是预期状态。
 * 但**只有 401** 有这种待遇：其余错误照旧抛，否则就成了「什么都当作没登录」的静默兜底。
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
  { kind: 'ok'; event: EventRow | null } | { kind: 'conflict'; conflict: ConflictDetail }

export interface AssistantDataSource {
  confirmFeishuChange(id: string, draftId: string, options?: CallOptions): Promise<AgentTask>
  confirmSchoolIntake(id: string, cardId: string, options?: CallOptions): Promise<AgentTask>
  schoolInventory(
    termId: string,
    inventoryId?: string,
    offset?: number,
    options?: CallOptions,
  ): Promise<import('@tm/shared/contracts').AgentSchoolInventory>
  schoolSubmission(
    id: string,
    action: 'approve' | 'stop' | 'reconcile',
    clientUpdatedAt: string,
    options?: CallOptions,
  ): Promise<AgentSchoolSubmission>
  openSchoolFile(grant: LocalReviewGrant, options?: CallOptions): Promise<void>
  conversations(options?: CallOptions): Promise<import('@tm/shared/contracts').AgentConversation[]>
  createConversation(
    input: import('@tm/shared/contracts').AgentConversationCreate,
    options?: CallOptions,
  ): Promise<import('@tm/shared/contracts').AgentConversation>
  reviseAutomation(
    id: string,
    input: ReviseAgentAutomationDraft,
    options?: CallOptions,
  ): Promise<AgentTask>
  openAutomation(id: string, draftId: string, options?: CallOptions): Promise<AgentTask>
  revokeAutomation(taskId: string, ruleId: string, options?: CallOptions): Promise<AgentTask>
  devices(options?: CallOptions): Promise<z.infer<typeof agentDevicesResponseSchema>>
  selectLocalWorkspace(
    options?: CallOptions,
  ): Promise<z.infer<typeof selectLocalWorkspaceResponseSchema>['selection']>
  setLocalWorkspacePolicy(
    input: z.infer<typeof setLocalWorkspacePolicySchema>,
    options?: CallOptions,
  ): Promise<z.infer<typeof setLocalWorkspacePolicySchema>>
  upload(input: AgentUploadInput, file: Blob, options?: CallOptions): Promise<AgentArtifact>
  permission(
    id: string,
    permissionId: string,
    allow: boolean,
    options?: CallOptions,
  ): Promise<AgentTask>
  conversation(
    query?: AgentConversationQuery,
    options?: CallOptions,
  ): Promise<AgentConversationResponse>
  send(input: AgentTaskRequest, options?: CallOptions): Promise<AgentTask>
  get(id: string, options?: CallOptions): Promise<AgentTask>
  revise(id: string, input: AgentPlanRequest, options?: CallOptions): Promise<AgentTask>
  apply(id: string, clientUpdatedAt: string, options?: CallOptions): Promise<AgentTask>
  dismiss(id: string, clientUpdatedAt: string, options?: CallOptions): Promise<AgentTask>
  edit(id: string, input: AgentEditRequest, options?: CallOptions): Promise<AgentTask>
  stop(id: string, options?: CallOptions): Promise<AgentTask>
  undo(id: string, options?: CallOptions): Promise<AgentTask>
  credential(options?: CallOptions): Promise<AiCredentialStatus>
  saveCredential(input: PutAiCredentialRequest, options?: CallOptions): Promise<AiCredentialStatus>
  deleteCredential(options?: CallOptions): Promise<void>
}

export interface DataSource {
  assistant: AssistantDataSource
  feishu: {
    settings(options?: CallOptions): Promise<FeishuSettings>
    authorize(options?: CallOptions): Promise<{ url: string }>
    groups(pageToken?: string, options?: CallOptions): Promise<z.infer<typeof feishuGroupsSchema>>
    subscribe(
      groupId: string,
      mode: FeishuAddMode,
      options?: CallOptions,
    ): Promise<FeishuSubscription>
    unsubscribe(groupId: string, options?: CallOptions): Promise<void>
    disconnect(options?: CallOptions): Promise<void>
  }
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
  /**
   * 当前学期（服务端在同步时写下）。
   *
   * 今天页的「第 N 教学周」靠它 —— 在此之前那个数据只有服务端有，
   * 界面只能显示「未设置学期起始日」。**从没同步过时 `semester` 为 `null`。**
   */
  currentSemester(options?: CallOptions): Promise<CurrentSemesterResponse>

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
  /**
   * **只改这一次** —— 服务端在一个事务里 upsert 一条**例外行**
   * （`seriesId` = 源记录、`recurrenceId` = 那一次的原始时刻）。
   *
   * ⚠️ `id` 是**源记录**的 id，不是 `occurrenceId`：例外行挂在系列上，
   * 而调用方手上只有源记录的版本基线。
   *
   * 三种语义都由 `OccurrencePatchRequest` 表达（读它的注释）：
   * 改内容 / `cancelled: true`（这一次不上了）/ 改时间。
   */
  patchOccurrence(
    id: string,
    body: OccurrencePatchRequest,
    options?: CallOptions,
  ): Promise<EventMutationResult>
  /**
   * **撤销单次修改** —— 删掉那条例外行，让这一次回归系列。
   *
   * 例外行一旦建了，没有这个动作就**回不去**（只能删掉整条重建）。
   */
  deleteOccurrence(
    id: string,
    body: OccurrenceDeleteRequest,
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

  // ── 凭据（复旦教务）────────────────────────────────────────────────────────
  //
  // ⚠️ **这一组里没有「读凭据」的方法，而且永远不会有。**
  //
  // 契约把三个端点定死了（2026-09-14）：`PUT` 写入 / `GET` 读**状态** / `DELETE` 删除。
  // `GET` 回的只有「配了没有 + 什么时候更新的」（`credentialStatusSchema`），
  // **连学号都不回显** —— 理由写在契约那段注释里：回显凭据的任何一个字段，
  // 会让「只进不出」慢慢退化成「除了密码都出」，而那种边界迟早会被越过。
  //
  // 所以界面**拿不到**任何已存的凭据字段。已录入状态下两个输入框都是空的，
  // 这不是缺陷、也不许用本地缓存或猜测顶上（`queryClient` 也不缓存凭据）。

  /**
   * 凭据**状态**。
   *
   * 「没配过」（`configured: false`）是**确定的正常状态**，与「查询失败」不是一回事
   * —— 后者会抛错（真接口是非 2xx，假数据源不会），绝不允许被读成「没配过」。
   */
  fudanCredentialStatus(options?: CallOptions): Promise<CredentialStatusResponse>
  /** 写入或覆盖。首次录入与改密码是**同一个动作**（服务端是 upsert） */
  putFudanCredential(
    body: PutFudanCredentialRequest,
    options?: CallOptions,
  ): Promise<CredentialStatusResponse>
  /** 删除。删「本来就没有」的**也不报错**（DELETE 的语义是「让最终状态变成没有」） */
  deleteFudanCredential(options?: CallOptions): Promise<void>

  // ── 鉴权 ─────────────────────────────────────────────────────────────────
  //
  // 会话怎么携带（**已定案，别在数据层里另造一套**）：
  //   - **Web / 桌面**：`httpOnly` + `SameSite=Lax` Cookie，由 `src/api.ts` 的
  //     `credentials: 'include'` 带上。**客户端不存 token、也不手工塞 header**。
  //   - **Android**：响应体里的 `token`（`__token`），客户端存 `expo-secure-store`
  //     —— 不归本层，但下面的签名**不把这条路堵死**（返回值就是响应体本身）。
  //
  // ⚠️ 这四个方法与写操作**不同**：它们**没有**乐观更新、**没有**冲突队列，
  // 也没有 `EventMutationResult` 那种判别联合。鉴权的失败是「输入不对」或
  // 「会话没了」，前者要原样回给用户看（服务端的 400 文案已经写清是哪个字段），
  // 后者是**正常状态**（见 `currentUser`）。

  /**
   * **注册**（`registerRequestSchema`：用户名 ≥3、密码 ≥8、**无邀请码**）。
   *
   * **成功即已登录** —— 服务端在这一步就签发会话并写 Cookie，
   * 客户端**不需要再调一次 `login`**。
   *
   * 为什么与登录是**两个**动作而不是合并成一个（2026-09-14 用户定案）：
   * 合并之后用户名打错一个字母**不会报错，而是默默建了一个新账号** ——
   * 用户看到空列表会以为「我的数据没了」。两个明确的动作把这个坑消灭掉，
   * 而不是靠一个 `created` 标记去事后提示。
   */
  register(body: RegisterRequest, options?: CallOptions): Promise<LoginResponse>
  /** 登录，**不建号**（服务端的 `POST /auth/login` 语义） */
  login(body: LoginRequest, options?: CallOptions): Promise<LoginResponse>
  /** 登出：服务端**真删 session 行**，不只是清 Cookie */
  logout(options?: CallOptions): Promise<void>
  /**
   * 当前会话。**未登录时返回 `null`，不抛错。**
   *
   * 为什么与其它方法不同：服务端未登录返回 **401**，而 401 在这里是
   * **预期状态**（第一次打开就是没登录），不是异常。把它抛出来会逼着每个
   * 调用点写 try/catch，还得在 catch 里分辨「401 是没登录」与「500 是真出错」。
   * 所以 401 在实现里被翻译成 `null`（见 `http/httpApiClient.ts`），
   * **其余状态码照旧抛 `ApiRequestError`** —— 500 掩盖成「没登录」就成了静默兜底。
   */
  currentUser(options?: CallOptions): Promise<CurrentUser | null>
}
