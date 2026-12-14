import type { ClientRequestOptions } from 'hono/client'
import { z } from 'zod'
import {
  feishuAuthorizationSchema,
  feishuGroupsSchema,
  feishuSettingsSchema,
  feishuSubscriptionSchema,
  agentDevicesResponseSchema,
  selectLocalWorkspaceResponseSchema,
  setLocalWorkspacePolicySchema,
  agentSchoolInventorySchema,
  agentSchoolSubmissionSchema,
  agentAutomationStateSchema,
  agentArtifactResponseSchema,
  agentConversationResponseSchema,
  agentConversationsResponseSchema,
  agentConversationCreatedResponseSchema,
  agentTaskResponseSchema,
  aiCredentialStatusResponseSchema,
  credentialStatusResponseSchema,
  deleteCredentialResponseSchema,
  eventResponseSchema,
  goalResponseSchema,
  listEventsResponseSchema,
  listGoalsResponseSchema,
  listMarkersResponseSchema,
  listTasksResponseSchema,
  loginResponseSchema,
  meResponseSchema,
  syncStatusResponseSchema,
  currentSemesterResponseSchema,
  taskResponseSchema,
  triggerSyncResponseSchema,
  eventRowSchema,
  type CreateEventRequest,
  type CreateGoalRequest,
  type CreateTaskRequest,
  type CredentialStatusResponse,
  type CurrentUser,
  type EventResponse,
  type GoalResponse,
  type ListEventsQuery,
  type ListEventsResponse,
  type ListGoalsResponse,
  type ListMarkersQuery,
  type ListMarkersResponse,
  type CurrentSemesterResponse,
  type ListTasksQuery,
  type ListTasksResponse,
  type LoginRequest,
  type LoginResponse,
  type OccurrenceDeleteRequest,
  type OccurrencePatchRequest,
  type PutFudanCredentialRequest,
  type RegisterRequest,
  type SyncStatusResponse,
  type TaskResponse,
  type TriggerSyncResponse,
  type UpdateEventRequest,
  type UpdateGoalRequest,
  type UpdateTaskRequest,
} from '@tm/shared/contracts'
import { api } from '../../api.js'
import { ApiRequestError, decodeResponse, expectNoContent } from './errors.js'
import type {
  CallOptions,
  ConflictDetail,
  DataSource,
  EventMutationResult,
  MinimalResponse,
} from '../types.js'

/**
 * 真接口实现 —— 由 **Hono RPC** 驱动，请求/响应类型全部从服务端路由推导。
 *
 * ## 为什么到处都是 `asResponse(...)`
 *
 * 这些函数要同时服务「真接口」与「假数据源」两种实现，所以签名里统一用最小结构
 * 类型 `MinimalResponse`（只有 `status` / `ok` / `json()`）。Hono 的响应对象
 * **恰好满足**它，但 TS 不会自动接受，故在此收口一次断言。
 *
 * 代价被限制在本文件内，且**不影响类型安全**：
 *   - 请求体：`api.api.v1.events.$post` 的参数类型仍由 RPC 推导，写错字段编译不过；
 *   - 响应体：**不用断言** —— 走 `decodeResponse` 的 `safeParse` 严格校验，
 *     形状不符会抛 `ContractViolationError`，不会「断言掉了就当它对」。
 */

/**
 * 把可选 signal 变成 Hono 的请求选项。
 *
 * ⚠️ 返回类型必须是 `ClientRequestOptions`，**不能**是 `{ init: RequestInit }`：
 * Hono 在「参数全是可选」的端点上，第一个参数**本身就是** `ClientRequestOptions`
 * （见 `hono/dist/types/client/types.d.ts` 的 `ClientRequest` 条件类型）。
 * 返回 `{}` 时若类型写成 `{ init: RequestInit }`，那个空对象会被当成参数对象而报错。
 */
function initOf(options?: CallOptions): ClientRequestOptions {
  return options?.signal === undefined ? {} : { init: { signal: options.signal } }
}

/** 统一的收口：把 Hono 响应看成最小结构 */
function asResponse(response: unknown): MinimalResponse {
  return response as MinimalResponse
}

/**
 * ✅ **两处兼容断言已删除（2026-09-13，主对话收尾时补齐）**
 *
 * 曾有一段时间这里有两个 `Permissive*Endpoint` 断言，绕开服务端的两条缺口：
 *
 * | 当时的缺口 | 现在的状态 |
 * |---|---|
 * | `GET /api/v1/events/:id` 未注册 | **已补上**（`apps/server/src/routes/events.ts`）。客户端要用它取权威 `updatedAt` 当写操作的基线 —— 区间查询返回的 `EventOccurrence` 不含这个字段 |
 * | `DELETE /events\|tasks\|goals/:id` 不认 `query` | **已改为契约的请求体**：`{ clientUpdatedAt }`。实测 Hono 4.13.7 推导不出 DELETE 的响应类型，改成请求体后可推导 |
 *
 * 现在这里**没有任何类型断言**，全部走 `hc<AppRoutes>` 的端到端推导。
 * 这是「客户端不手写请求/响应类型」这条原则的完整状态 —— 有断言就等于有个洞。
 */

export function createHttpApiClient(): DataSource {
  const feishu = api.api.v1.feishu
  return {
    feishu: {
      async settings(options) {
        return decodeResponse(
          asResponse(await feishu.settings.$get(initOf(options))),
          feishuSettingsSchema,
        )
      },
      async authorize(options) {
        return decodeResponse(
          asResponse(await feishu.authorize.$post(initOf(options))),
          feishuAuthorizationSchema,
        )
      },
      async groups(pageToken, options) {
        const res = await feishu.groups.$get(
          { query: pageToken ? { pageToken } : {} },
          initOf(options),
        )
        return decodeResponse(asResponse(res), feishuGroupsSchema)
      },
      async subscribe(groupId, mode, options) {
        const res = await feishu.subscriptions.$put({ json: { groupId, mode } }, initOf(options))
        return decodeResponse(asResponse(res), feishuSubscriptionSchema)
      },
      async unsubscribe(groupId, options) {
        const res = await feishu.subscriptions[':groupId'].$delete(
          { param: { groupId } },
          initOf(options),
        )
        await decodeResponse(asResponse(res), z.object({ removed: z.literal(true) }))
      },
      async disconnect(options) {
        const res = await feishu.authorization.$delete(initOf(options))
        await decodeResponse(asResponse(res), z.object({ disconnected: z.literal(true) }))
      },
    },
    assistant: {
      async confirmSchoolIntake(id, cardId, options) {
        const res = await api.api.v1.agent.tasks[':id']['school-intake'].confirm.$post(
          { param: { id }, json: { cardId } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async confirmFeishuChange(id, draftId, options) {
        const res = await api.api.v1.agent.tasks[':id'].feishu.confirm.$post(
          { param: { id }, json: { draftId } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async schoolInventory(termId, inventoryId, offset = 0, options) {
        const res = await api.api.v1.agent['school-inventory'].$get(
          { query: { termId, ...(inventoryId ? { inventoryId } : {}), offset: String(offset) } },
          initOf(options),
        )
        return decodeResponse(asResponse(res), agentSchoolInventorySchema)
      },
      async schoolSubmission(id, action, clientUpdatedAt, options) {
        const endpoint = api.api.v1.agent['school-submissions'][':id']
        const res =
          action === 'approve'
            ? await endpoint.approve.$post(
                { param: { id }, json: { clientUpdatedAt } },
                initOf(options),
              )
            : action === 'stop'
              ? await endpoint.stop.$post({ param: { id } }, initOf(options))
              : await endpoint.reconcile.$post({ param: { id } }, initOf(options))
        return decodeResponse(asResponse(res), agentSchoolSubmissionSchema)
      },
      async openSchoolFile({ port, ticket }, options) {
        const response = await fetch(`http://127.0.0.1:${port}/review-pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket }),
          credentials: 'omit',
          redirect: 'error',
          signal: options?.signal ?? null,
        }).catch((cause) => {
          if (options?.signal?.aborted) throw cause
          throw new Error(
            '无法连接本机执行器，请在生成文件的电脑上启动本地服务，并允许浏览器访问本机',
          )
        })
        if (!response.ok) {
          const detail = await response.json().catch(() => null)
          throw new Error(typeof detail?.message === 'string' ? detail.message : '本机未能打开 PDF')
        }
      },
      async conversations(options) {
        const res = await api.api.v1.agent.conversations.$get({}, initOf(options))
        return (await decodeResponse(asResponse(res), agentConversationsResponseSchema))
          .conversations
      },
      async createConversation(input, options) {
        const res = await api.api.v1.agent.conversations.$post({ json: input }, initOf(options))
        return (await decodeResponse(asResponse(res), agentConversationCreatedResponseSchema))
          .conversation
      },
      async reviseAutomation(id, input, options) {
        const res = await api.api.v1.agent.tasks[':id'].automation.draft.$post(
          { param: { id }, json: input },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async openAutomation(id, draftId, options) {
        const res = await api.api.v1.agent.tasks[':id'].automation.open.$post(
          { param: { id }, json: { draftId } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async revokeAutomation(taskId, ruleId, options) {
        const res = await api.api.v1.agent.automations[':id'].revoke.$post(
          { param: { id: ruleId } },
          initOf(options),
        )
        await decodeResponse(asResponse(res), agentAutomationStateSchema.shape.saved.unwrap())
        return this.get(taskId, options)
      },
      async devices(options) {
        const res = await api.api.v1.agent.devices.$get(initOf(options))
        return decodeResponse(asResponse(res), agentDevicesResponseSchema)
      },
      async selectLocalWorkspace(options) {
        const res = await api.api.v1.agent['local-workspace'].$post(initOf(options))
        return (await decodeResponse(asResponse(res), selectLocalWorkspaceResponseSchema)).selection
      },
      async setLocalWorkspacePolicy(input, options) {
        const res = await api.api.v1.agent['local-workspace'].policy.$patch(
          { json: input },
          initOf(options),
        )
        return decodeResponse(asResponse(res), setLocalWorkspacePolicySchema)
      },
      async upload(input, file, options) {
        const registered = await api.api.v1.agent.uploads.$post({ json: input }, initOf(options))
        const { artifact } = await decodeResponse(
          asResponse(registered),
          agentArtifactResponseSchema,
        )
        if (artifact.state === 'saved') return artifact
        const res = await api.api.v1.agent.uploads[':id'].content.$put(
          { param: { id: input.id } },
          {
            init: {
              body: file,
              ...(options?.signal ? { signal: options.signal } : {}),
              headers: { 'Content-Type': input.contentType },
            },
          },
        )
        return (await decodeResponse(asResponse(res), agentArtifactResponseSchema)).artifact
      },
      async permission(id, permissionId, allow, options) {
        const res = await api.api.v1.agent.tasks[':id'].permission.$post(
          { param: { id }, json: { permissionId, allow } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async conversation(query = {}, options) {
        const res = await api.api.v1.agent.conversation.$get({ query }, initOf(options))
        return decodeResponse(asResponse(res), agentConversationResponseSchema)
      },
      async send(input, options) {
        const res = await api.api.v1.agent.conversation.messages.$post(
          { json: input },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async get(id, options) {
        const res = await api.api.v1.agent.tasks[':id'].$get({ param: { id } }, initOf(options))
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async stop(id, options) {
        const res = await api.api.v1.agent.tasks[':id'].stop.$post(
          { param: { id } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async revise(id, input, options) {
        const res = await api.api.v1.agent.tasks[':id'].plan.$post(
          { param: { id }, json: input },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async apply(id, clientUpdatedAt, options) {
        const res = await api.api.v1.agent.tasks[':id'].apply.$post(
          { param: { id }, json: { clientUpdatedAt } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async dismiss(id, clientUpdatedAt, options) {
        const res = await api.api.v1.agent.tasks[':id'].dismiss.$post(
          { param: { id }, json: { clientUpdatedAt } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async edit(id, input, options) {
        const res = await api.api.v1.agent.tasks[':id'].edits.$post(
          { param: { id }, json: input },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async undo(id, options) {
        const res = await api.api.v1.agent.tasks[':id'].undo.$post(
          { param: { id } },
          initOf(options),
        )
        return (await decodeResponse(asResponse(res), agentTaskResponseSchema)).task
      },
      async credential(options) {
        const res = await api.api.v1.credentials.ai.$get(initOf(options))
        return (await decodeResponse(asResponse(res), aiCredentialStatusResponseSchema)).credential
      },
      async saveCredential(input, options) {
        const res = await api.api.v1.credentials.ai.$put({ json: input }, initOf(options))
        return (await decodeResponse(asResponse(res), aiCredentialStatusResponseSchema)).credential
      },
      async deleteCredential(options) {
        const res = await api.api.v1.credentials.ai.$delete(initOf(options))
        await decodeResponse(asResponse(res), deleteCredentialResponseSchema)
      },
    },
    // ── 读 ─────────────────────────────────────────────────────────────────

    async listEvents(query: ListEventsQuery, options?: CallOptions): Promise<ListEventsResponse> {
      const res = await api.api.v1.events.$get(
        { query: { from: query.from, to: query.to } },
        initOf(options),
      )
      return decodeResponse(asResponse(res), listEventsResponseSchema)
    },

    async getEvent(id: string, options?: CallOptions): Promise<EventResponse> {
      const res = await api.api.v1.events[':id'].$get({ param: { id } }, initOf(options))
      return decodeResponse(asResponse(res), eventResponseSchema)
    },

    async listTasks(query: ListTasksQuery, options?: CallOptions): Promise<ListTasksResponse> {
      const res = await api.api.v1.tasks.$get({ query: { status: query.status } }, initOf(options))
      return decodeResponse(asResponse(res), listTasksResponseSchema)
    },

    async listGoals(options?: CallOptions): Promise<ListGoalsResponse> {
      const res = await api.api.v1.goals.$get(initOf(options))
      return decodeResponse(asResponse(res), listGoalsResponseSchema)
    },

    async listMarkers(
      query: ListMarkersQuery,
      options?: CallOptions,
    ): Promise<ListMarkersResponse> {
      const res =
        query.year === undefined
          ? await api.api.v1['calendar-markers'].$get(initOf(options))
          : await api.api.v1['calendar-markers'].$get(
              { query: { year: String(query.year) } },
              initOf(options),
            )
      return decodeResponse(asResponse(res), listMarkersResponseSchema)
    },

    async syncStatus(options?: CallOptions): Promise<SyncStatusResponse> {
      const res = await api.api.v1.sync.status.$get(initOf(options))
      return decodeResponse(asResponse(res), syncStatusResponseSchema)
    },

    async currentSemester(options?: CallOptions): Promise<CurrentSemesterResponse> {
      const res = await api.api.v1.semester.current.$get(initOf(options))
      return decodeResponse(asResponse(res), currentSemesterResponseSchema)
    },

    // ── 写 ─────────────────────────────────────────────────────────────────

    async createEvent(body: CreateEventRequest, options?: CallOptions): Promise<EventResponse> {
      const res = await api.api.v1.events.$post({ json: body }, initOf(options))
      return decodeResponse(asResponse(res), eventResponseSchema)
    },

    async updateEvent(
      id: string,
      body: UpdateEventRequest,
      options?: CallOptions,
    ): Promise<EventMutationResult> {
      const res = await api.api.v1.events[':id'].$patch(
        { param: { id }, json: body },
        initOf(options),
      )
      if (res.status === 409) throw await toConflict(asResponse(res), body.clientUpdatedAt)
      const data = await decodeResponse(asResponse(res), eventResponseSchema)
      return { kind: 'ok', event: data.event }
    },

    async deleteEvent(
      id: string,
      clientUpdatedAt: string,
      options?: CallOptions,
    ): Promise<EventMutationResult> {
      const res = await api.api.v1.events[':id'].$delete(
        { param: { id }, json: { clientUpdatedAt } },
        initOf(options),
      )
      if (res.status === 409) throw await toConflict(asResponse(res), clientUpdatedAt)
      await expectNoContent(asResponse(res))
      // 删除没有「新版本」。**不合成一份假的行**返回 —— 那是伪造数据。
      return { kind: 'ok', event: null }
    },

    async patchOccurrence(
      id: string,
      body: OccurrencePatchRequest,
      options?: CallOptions,
    ): Promise<EventMutationResult> {
      const res = await occurrenceEndpoints()[':id'].occurrence.$post(
        { param: { id }, json: body },
        initOf(options),
      )
      if (res.status === 409) throw await toConflict(asResponse(res), body.clientUpdatedAt)
      const data = await decodeResponse(asResponse(res), eventResponseSchema)
      return { kind: 'ok', event: data.event }
    },

    async deleteOccurrence(
      id: string,
      body: OccurrenceDeleteRequest,
      options?: CallOptions,
    ): Promise<EventMutationResult> {
      const res = await occurrenceEndpoints()[':id'].occurrence.$delete(
        { param: { id }, json: body },
        initOf(options),
      )
      if (res.status === 409) throw await toConflict(asResponse(res), body.clientUpdatedAt)
      await expectNoContent(asResponse(res))
      // 撤销单次修改 = 删掉那条例外行，同样没有「新版本」可言
      return { kind: 'ok', event: null }
    },

    async createTask(body: CreateTaskRequest, options?: CallOptions): Promise<TaskResponse> {
      const res = await api.api.v1.tasks.$post({ json: body }, initOf(options))
      return decodeResponse(asResponse(res), taskResponseSchema)
    },

    async updateTask(
      id: string,
      body: UpdateTaskRequest,
      options?: CallOptions,
    ): Promise<TaskResponse> {
      const res = await api.api.v1.tasks[':id'].$patch(
        { param: { id }, json: body },
        initOf(options),
      )
      return decodeResponse(asResponse(res), taskResponseSchema)
    },

    async deleteTask(id: string, clientUpdatedAt: string, options?: CallOptions): Promise<void> {
      const res = await api.api.v1.tasks[':id'].$delete(
        { param: { id }, json: { clientUpdatedAt } },
        initOf(options),
      )
      await expectNoContent(asResponse(res))
    },

    async createGoal(body: CreateGoalRequest, options?: CallOptions): Promise<GoalResponse> {
      const res = await api.api.v1.goals.$post({ json: body }, initOf(options))
      return decodeResponse(asResponse(res), goalResponseSchema)
    },

    async updateGoal(
      id: string,
      body: UpdateGoalRequest,
      options?: CallOptions,
    ): Promise<GoalResponse> {
      const res = await api.api.v1.goals[':id'].$patch(
        { param: { id }, json: body },
        initOf(options),
      )
      return decodeResponse(asResponse(res), goalResponseSchema)
    },

    async deleteGoal(id: string, clientUpdatedAt: string, options?: CallOptions): Promise<void> {
      const res = await api.api.v1.goals[':id'].$delete(
        { param: { id }, json: { clientUpdatedAt } },
        initOf(options),
      )
      await expectNoContent(asResponse(res))
    },

    async triggerSync(options?: CallOptions): Promise<TriggerSyncResponse> {
      const res = await api.api.v1.sync.fudan.$post(initOf(options))
      return decodeResponse(asResponse(res), triggerSyncResponseSchema)
    },

    // ── 凭据（复旦教务）────────────────────────────────────────────────────
    //
    // 三个端点与 `apps/server/src/routes/credentials.ts` 一一对应，路径由
    // **服务端路由推导**（`api.api.v1.credentials.fudan`）—— 写错路径编译不过。
    // 响应体全部过契约 schema：形状不符抛 `ContractViolationError`，不硬读。
    //
    // ⚠️ 这一组**没有**「把已存的凭据取回来」这种调用，一个都没有。
    // 契约的读接口只回状态（`{ kind, configured, updatedAt }`），
    // 连学号都不回 —— 见 `data/types.ts` 那段说明。

    async fudanCredentialStatus(options?: CallOptions): Promise<CredentialStatusResponse> {
      const res = await api.api.v1.credentials.fudan.$get(initOf(options))
      return decodeResponse(asResponse(res), credentialStatusResponseSchema)
    },

    async putFudanCredential(
      body: PutFudanCredentialRequest,
      options?: CallOptions,
    ): Promise<CredentialStatusResponse> {
      const res = await api.api.v1.credentials.fudan.$put({ json: body }, initOf(options))
      return decodeResponse(asResponse(res), credentialStatusResponseSchema)
    },

    async deleteFudanCredential(options?: CallOptions): Promise<void> {
      const res = await api.api.v1.credentials.fudan.$delete(initOf(options))
      /**
       * 这里**解响应体**而不是用 `expectNoContent`（`deleteTask` 那三个是 204 空体，
       * 这条不是）：契约里 DELETE 回的是 `{ ok: true }`，且 `ok` 是**字面量** `true`，
       * 所以「200 + 形状不对」会被 `decodeResponse` 当场判成契约不符 ——
       * 而 `expectNoContent` 只看状态码，那种响应会被当成删除成功。
       */
      await decodeResponse(asResponse(res), deleteCredentialResponseSchema)
    },

    // ── 鉴权 ───────────────────────────────────────────────────────────────
    //
    // 会话**不由这里携带**：Web / 桌面的会话是 `httpOnly` Cookie，已经由
    // `src/api.ts` 的 `credentials: 'include'` 统一带上（见那个文件的说明）。
    //
    // ## ⚠️ 响应体里那个 `token`：Web 必须忽略它
    //
    // `loginResponseSchema` / `enterResponseSchema` 里有 `token`（给 Android 存
    // `expo-secure-store` 用）—— 那是「服务端不猜调用方是哪一端」的产物。
    // 对 Web 来说它是**多余且危险**的：能读到响应体的脚本就能读到它，
    // `httpOnly` 那道防线对它形同虚设。
    //
    // 所以本文件**只把它当作响应里的一个字段透传上去，自己不读、不写、
    // 不落盘**。后来的人要图省事把它存进 `localStorage` / `sessionStorage` ——
    // **不许**：那等于把 `httpOnly` 白做了。浏览器端只依赖 Cookie。

    async register(body: RegisterRequest, options?: CallOptions): Promise<LoginResponse> {
      const res = await api.api.v1.auth.register.$post({ json: body }, initOf(options))
      // 服务端在注册这一步就签发会话并写 Cookie，所以**不需要再调一次 login**
      return decodeResponse(asResponse(res), loginResponseSchema)
    },

    async login(body: LoginRequest, options?: CallOptions): Promise<LoginResponse> {
      const res = await api.api.v1.auth.login.$post({ json: body }, initOf(options))
      return decodeResponse(asResponse(res), loginResponseSchema)
    },

    async logout(options?: CallOptions): Promise<void> {
      const res = await api.api.v1.auth.logout.$post(initOf(options))
      // 契约里登出是有响应体的（`{ ok: true }`，已随会话一起冻结），
      // 但这一层对外只承诺「成功即返回」。用 `expectNoContent` 而不是
      // `decodeResponse`：前者的语义正是「只看状态码」，不会因为将来
      // 服务端把响应体改成别的形状而在这里编译/运行时炸掉。
      await expectNoContent(asResponse(res))
    },

    /**
     * 当前会话。**401 → `null`；其余非 2xx 照旧抛 `ApiRequestError`。**
     *
     * 这是本文件里唯一一处「把 HTTP 状态码翻译成正常返回值」的地方，所以把
     * 判断写清楚：
     *
     *   | 状态 | 处理 | 为什么 |
     *   |---|---|---|
     *   | 200 | 解出 `user` 返回 | 正常已登录 |
     *   | **401** | **返回 `null`** | 未登录是**预期状态**（第一次打开就是没登录），不是异常。抛出去会逼每个调用点写 try/catch |
     *   | 500 / 502 / 网络错误 | **抛** | 服务端坏了 ≠ 没登录。把它读成 `null` 就是静默兜底：界面会显示登录页，而用户会以为「我的登录被清了」 |
     *
     * 也**不**在这里做「401 → 清本地状态」之类的副作用：这一层只负责翻译，
     * 会话状态由 `queryClient` 统一维护（否则同一件事会有两个地方各改一遍）。
     */
    async currentUser(options?: CallOptions): Promise<CurrentUser | null> {
      const res = await api.api.v1.auth.me.$get(initOf(options))
      if (res.status === 401) return null
      return (await decodeResponse(asResponse(res), meResponseSchema)).user
    },
  }
}

/**
 * ⚠️ **本文件目前唯一的一处类型断言，必须是临时的。**
 *
 * 「单次修改」的两个端点（`POST` / `DELETE /api/v1/events/:id/occurrence`）
 * 的**契约已经冻结**（`occurrencePatchRequestSchema` / `occurrenceDeleteRequestSchema`，
 * 语义写在 `packages/shared/src/contracts/index.ts` 里），但服务端路由
 * 由并行的另一条线实现，**此刻还没有合入**。Hono RPC 的类型是从服务端路由
 * 推导的，路由不存在 → `api.api.v1.events[':id'].occurrence` 编译不过。
 *
 * 所以这里用一次收口的断言把两个端点补上：
 *   - 断言**只覆盖这两个端点**，请求体仍然用的是契约里那两个 schema 推出来的类型
 *     （写错字段一样编译不过）；
 *   - 响应体**不用断言** —— 走 `decodeResponse` 的 `safeParse` 严格校验。
 *
 * **服务端路由落地后应当删掉这个函数**，改回
 * `api.api.v1.events[':id'].occurrence.$post(...)` 的端到端推导 ——
 * 与 2026-09-13 删掉那两个 `Permissive*Endpoint` 断言是同一件事。
 * （本条已写进交接说明的「没做到 / 不确定」一节，不假装它不存在。）
 */
interface OccurrenceEndpoints {
  ':id': {
    occurrence: {
      $post(
        args: { param: { id: string }; json: OccurrencePatchRequest },
        options?: ClientRequestOptions,
      ): Promise<MinimalResponse>
      $delete(
        args: { param: { id: string }; json: OccurrenceDeleteRequest },
        options?: ClientRequestOptions,
      ): Promise<MinimalResponse>
    }
  }
}

function occurrenceEndpoints(): OccurrenceEndpoints {
  return api.api.v1.events as unknown as OccurrenceEndpoints
}

/**
 * 把 409 解成**异常**，而不是返回值。
 *
 * 为什么不在这里返回 `{ kind: 'conflict' }`：409 的响应体是**错误形状**
 * （`{ error: { code, message, details } }`），而 `EventMutationResult` 的
 * `conflict` 分支需要 `ConflictDetail`。把「HTTP 错误 → 领域结果」的转换
 * 收在数据源这一层，调用方（`queryClient`）只需处理一种形态。
 */
async function toConflict(
  response: MinimalResponse,
  clientUpdatedAt: string,
): Promise<ApiRequestError> {
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    return new ApiRequestError('这条记录已在别处被修改，但服务端未给出可读的冲突详情', {
      status: 409,
      code: 'conflict',
    })
  }

  const details = (raw as { error?: { details?: unknown } }).error?.details
  const conflict = extractConflict(details, clientUpdatedAt)
  if (conflict === null) {
    // 拿不到完整详情就如实说拿不到，**不编一份差异出来**
    return new ApiRequestError('这条记录已在别处被修改，但服务端给出的冲突详情不完整', {
      status: 409,
      code: 'conflict',
      details,
    })
  }
  return new ApiRequestError('这条记录已在别处被修改', {
    status: 409,
    code: 'conflict',
    details: conflict,
  })
}

function extractConflict(details: unknown, clientUpdatedAt: string): ConflictDetail | null {
  if (typeof details !== 'object' || details === null) return null
  const server = eventRowSchema.safeParse((details as { server?: unknown }).server)
  if (!server.success) return null
  const fields = (details as { fields?: unknown }).fields
  const client = (details as { clientUpdatedAt?: unknown }).clientUpdatedAt
  return {
    ok: false,
    server: server.data,
    client: typeof client === 'string' ? client : clientUpdatedAt,
    fields: Array.isArray(fields) ? fields.filter((f): f is string => typeof f === 'string') : [],
  }
}
