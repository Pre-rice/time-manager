import type { ClientRequestOptions } from 'hono/client'
import {
  eventResponseSchema,
  goalResponseSchema,
  listEventsResponseSchema,
  listGoalsResponseSchema,
  listMarkersResponseSchema,
  listTasksResponseSchema,
  syncStatusResponseSchema,
  taskResponseSchema,
  triggerSyncResponseSchema,
  eventRowSchema,
  type CreateEventRequest,
  type CreateGoalRequest,
  type CreateTaskRequest,
  type EventResponse,
  type GoalResponse,
  type ListEventsQuery,
  type ListEventsResponse,
  type ListGoalsResponse,
  type ListMarkersQuery,
  type ListMarkersResponse,
  type ListTasksQuery,
  type ListTasksResponse,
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
  return {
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
  }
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
