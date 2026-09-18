import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CONTRACT_SCHEMA_VERSION,
  createEventRequestSchema,
  createGoalRequestSchema,
  createTaskRequestSchema,
  eventResponseSchema,
  goalResponseSchema,
  listEventsResponseSchema,
  listGoalsResponseSchema,
  listMarkersResponseSchema,
  listTasksResponseSchema,
  syncStatusResponseSchema,
  taskResponseSchema,
  type CalendarMarker,
  type EventOccurrence,
  type GoalRow,
  type ListEventsResponse,
  type ListGoalsResponse,
  type ListMarkersResponse,
  type ListTasksResponse,
  type SyncStatusResponse,
  type TaskRow,
  type UpdateEventRequest,
  type UpdateGoalRequest,
  type UpdateTaskRequest,
} from '@tm/shared/contracts'
import { ApiCallError, callApi, client, describeApiError } from './api-client.js'
import { USE_FIXTURES } from './config.js'
import { asyncStorageAdapter } from './storage.js'
import { cacheKey } from '@tm/shared/data'
import { useResource, type ResourceHandle } from './resource.js'
import { isTaskFinished } from './task-status.js'
import {
  FIXTURE_CACHED_AT,
  FIXTURE_MARKERS,
  FIXTURE_GOALS,
  FIXTURE_SYNC_STATUS,
  FIXTURE_TASKS,
  queryFixtureEvents,
} from '../dev/fixtures.js'

/**
 * 领域数据层 —— 界面**只**通过这里取数与写数。
 *
 * 边界（`docs/客户端主干与鉴权设计.md` §2.1）：
 *   - **UI 两套**（Web/桌面 + 移动端）
 *   - **数据层共享**：缓存策略、失效规则、存储接口**写一遍**
 *
 * ## 共享的部分（在 `@tm/shared/data`）
 *
 * | 内容 | 位置 |
 * |---|---|
 * | `StorageAdapter` 接口与内存实现 | `@tm/shared/data` |
 * | 缓存 envelope 与 `schemaVersion` 校验、`cachedAt`/`storedAt` | `@tm/shared/data` |
 * | 响应解码与运行时校验 | `@tm/shared/data` |
 * | 缓存行的逐行校验、冲突视图 | `@tm/shared/data` |
 *
 * ## 不共享的部分（就是本文件）
 *
 * **状态编排**：本文件是 React hook（一次管一个资源），web 侧是框架无关的 store
 * （要在**没有 React** 的情况下可测）。这个差异是真实的：强行统一会把一端的
 * 复杂度拔高，而收益只是「代码看起来更像」。真正会漂移的是**策略**，
 * 那些已经在上面共享了。理由另见 `@tm/shared/data` 的 `index.ts`。
 *
 * ⚠️ P1 并行期间这里曾自己实现过一份 `cache.ts` 与一份 `StorageAdapter`
 * 接口定义 —— **已收敛到共享层**（接口有两份就会有一天漂移，那是旧项目的病根）。
 *
 * ⚠️ **假数据（`USE_FIXTURES`）走的是与真数据完全相同的路径**：
 * 一样经过 zod 校验、一样写缓存、一样做版本校验、一样走 `select`。
 * 刻意**不给** `useResource` 开「假数据分支」——
 * 否则「假数据下界面正常」不能证明真数据下也正常，那是最危险的假通过。
 * 唯一的区别在下面每个 `fetchFromNetwork` 的第一行：数据从 fixtures 取而不是打网络。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 日程
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 区间查询（含重复展开）。
 *
 * `from` / `to` 是**业务日期**（`YYYY-MM-DD`），在这里换算成 UTC 区间。
 * 界面上不该出现 UTC 时刻 —— 那是存储格式，不是人的语言。
 */
export function useEvents(from: string, to: string): ResourceHandle<EventOccurrence[]> {
  return useResource<ListEventsResponse, EventOccurrence[]>({
    cacheKey: cacheKey('events', from, to),
    storage: asyncStorageAdapter,
    fetchFromNetwork: async (): Promise<ListEventsResponse> => {
      if (USE_FIXTURES) {
        /**
         * 假数据的窗口口径与真查询**故意保持一致**：`from` 当日 00:00 起、
         * `to` 当日 00:00 止（半开区间）。差一个边界就会让「跨窗口边界的长日程
         * 漏掉」这个 bug 只在真数据下出现。
         */
        return {
          cachedAt: FIXTURE_CACHED_AT,
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          tzid: 'Asia/Shanghai',
          instances: queryFixtureEvents(
            new Date(`${from}T00:00:00+08:00`),
            new Date(`${to}T00:00:00+08:00`),
          ),
        }
      }

      // ⚠️ 这里的 `client().api.v1.events` 在 P1 期间**会编译报错** ——
      // 服务端路由由 B 线并行实现，此刻还没有 `/api/v1/events`。
      // 这是**故意的、可见的**失败：类型不通过就等于「接口还没好」，
      // 比运行时才发现好得多。见本文件顶部「假数据走相同路径」的说明与最终报告。
      return await callApi(listEventsResponseSchema, () =>
        client().api.v1.events.$get({ query: { from, to } }),
      )
    },
    select: (response) => response.instances,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 待办
// ─────────────────────────────────────────────────────────────────────────────

export interface TasksData {
  open: TaskRow[]
  done: TaskRow[]
}

/**
 * 待办列表。
 *
 * **一次拿全量、在客户端分段**（已逾期 / 今天 / 7 天内 / 随时可做 + 已完成折叠区）。
 * 为什么不分页：个人级数据量（几百条）下，分段是纯粹的展示逻辑；
 * 让服务端按「今天」切段等于把业务时区判断散到两端。
 * 但**已完成的要一起拿到**（`status: 'all'`），界面上它是折叠区。
 */
export function useTasks(): ResourceHandle<TasksData> {
  return useResource<ListTasksResponse, TasksData>({
    cacheKey: cacheKey('tasks', 'all'),
    storage: asyncStorageAdapter,
    fetchFromNetwork: async (): Promise<ListTasksResponse> => {
      if (USE_FIXTURES) {
        return {
          cachedAt: FIXTURE_CACHED_AT,
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          tasks: FIXTURE_TASKS,
        }
      }
      return await callApi(listTasksResponseSchema, () =>
        client().api.v1.tasks.$get({ query: { status: 'all' } }),
      )
    },
    select: (response) => ({
      open: response.tasks.filter((t) => !isTaskFinished(t)),
      // `missed`（该做没做成）也算**已结束** —— 任务已经不需要做了。
      // 它与 `cancelled` 的区别只在统计口径（一个计入分母、一个不计入），不在分组。
      done: response.tasks.filter(isTaskFinished),
    }),
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 目标
// ─────────────────────────────────────────────────────────────────────────────

export function useGoals(): ResourceHandle<GoalRow[]> {
  return useResource<ListGoalsResponse, GoalRow[]>({
    cacheKey: cacheKey('goals'),
    storage: asyncStorageAdapter,
    fetchFromNetwork: async (): Promise<ListGoalsResponse> => {
      if (USE_FIXTURES) {
        return {
          cachedAt: FIXTURE_CACHED_AT,
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          goals: FIXTURE_GOALS,
        }
      }
      return await callApi(listGoalsResponseSchema, () => client().api.v1.goals.$get())
    },
    select: (response) => response.goals,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 日历标识
// ─────────────────────────────────────────────────────────────────────────────

export function useMarkers(year: number): ResourceHandle<CalendarMarker[]> {
  return useResource<ListMarkersResponse, CalendarMarker[]>({
    cacheKey: cacheKey('markers', year),
    storage: asyncStorageAdapter,
    fetchFromNetwork: async (): Promise<ListMarkersResponse> => {
      if (USE_FIXTURES) {
        return {
          cachedAt: FIXTURE_CACHED_AT,
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          year,
          presetVersion: 'fixture-2026a',
          markers: FIXTURE_MARKERS,
        }
      }
      return await callApi(listMarkersResponseSchema, () =>
        client().api.v1['calendar-markers'].$get({ query: { year: String(year) } }),
      )
    },
    select: (response) => response.markers,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 同步状态
// ─────────────────────────────────────────────────────────────────────────────

export function useSyncStatus(): ResourceHandle<SyncStatusResponse> {
  return useResource<SyncStatusResponse, SyncStatusResponse>({
    cacheKey: cacheKey('sync-status'),
    storage: asyncStorageAdapter,
    fetchFromNetwork: async (): Promise<SyncStatusResponse> => {
      if (USE_FIXTURES) return FIXTURE_SYNC_STATUS
      return await callApi(syncStatusResponseSchema, () => client().api.v1.sync.status.$get())
    },
    select: (response) => response,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 写操作 —— 乐观更新 + 冲突处理
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 一次写操作的结果。
 *
 * `conflict` 是**独立的第三态**，不是「失败」：
 * 服务端返回 409 时，本地那次乐观改动要被撤销，但**必须让用户看到两版差异**
 * 并自己选（`docs/客户端主干与鉴权设计.md` §三 规则 4）。
 * 把它并进「失败」会让用户只看到一句「保存失败」，然后重试覆盖掉别处的修改。
 */
export type MutationOutcome =
  | { kind: 'ok' }
  | { kind: 'failed'; message: string; retriable: boolean }
  | { kind: 'conflict'; message: string; client: unknown; server: unknown }

function outcomeFromError(error: unknown): MutationOutcome {
  if (error instanceof ApiCallError) {
    if (error.code === 'conflict') {
      const details = (error.details ?? {}) as { client?: unknown; server?: unknown }
      return {
        kind: 'conflict',
        message: error.message,
        client: details.client ?? null,
        server: details.server ?? null,
      }
    }
    return { kind: 'failed', message: describeApiError(error), retriable: error.retriable }
  }
  return {
    kind: 'failed',
    message: error instanceof Error ? error.message : String(error),
    retriable: false,
  }
}

/**
 * 乐观更新的写入口。
 *
 * 六条规则里这条函数负责其中三条（§三）：
 *   规则 2 —— 乐观结果先落到界面（`apply`）
 *   规则 6 —— 失败时**撤销界面上的乐观结果**并说明原因（不是静默回退）
 *   规则 4 —— 冲突时交出两版数据，由用户决定
 *
 * ⚠️ 规则 3「编辑中的记录冻结」**不在这一层**：那是界面态（哪个编辑框开着），
 * 由界面把「正在编辑的 id」传给刷新逻辑。
 *
 * @param apply 立即把乐观结果写进界面，返回一个**撤销函数**
 * @param send 真正打服务端
 */
export function useOptimisticMutation<R>(options: {
  apply: () => () => void
  send: () => Promise<R>
  onSuccess?: (result: R) => void
}): { run: () => Promise<MutationOutcome>; pending: boolean } {
  const [pending, setPending] = useState(false)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const run = useCallback(async (): Promise<MutationOutcome> => {
    const rollback = optionsRef.current.apply()
    setPending(true)
    try {
      const result = await optionsRef.current.send()
      optionsRef.current.onSuccess?.(result)
      return { kind: 'ok' }
    } catch (error) {
      // 规则 6：撤销界面上的乐观结果
      rollback()
      return outcomeFromError(error)
    } finally {
      setPending(false)
    }
  }, [])

  return { run, pending }
}

/**
 * 写操作的**本地假实现**（`USE_FIXTURES` 时用）。
 *
 * 为什么需要：假数据模式下界面要能真的「加上一条待办」「勾上一条」，
 * 否则主流程走不通，「能跑通主流程」这条验收就变成假的。
 *
 * ⚠️ 它**只在内存里**改一份数组副本，刷新就回到初始假数据。
 * 这不是「离线写入」，也不假装成功 —— 返回的对象是真实的写入结果形状。
 */
const localState = {
  tasks: [...FIXTURE_TASKS],
  events: [...FIXTURE_MARKERS], // 占位，日历标识暂时只读
}

function localTask(id: string): TaskRow | null {
  return localState.tasks.find((t) => t.id === id) ?? null
}

/** 写操作。**统一从这里走**，不散落到组件里 */
export const mutations = {
  async createTask(input: unknown): Promise<TaskRow> {
    const body = createTaskRequestSchema.parse(input)
    if (USE_FIXTURES) {
      const now = new Date().toISOString()
      const created: TaskRow = {
        id: `local-${String(Date.now())}`,
        title: body.title,
        description: body.description ?? null,
        deadline: body.deadline ?? null,
        location: body.location ?? null,
        isImportant: body.isImportant ?? false,
        status: body.status ?? 'todo',
        source: 'manual',
        externalId: null,
        userModified: false,
        missingFromSource: false,
        createdAt: now,
        updatedAt: now,
      }
      localState.tasks = [created, ...localState.tasks]
      return created
    }
    const response = await callApi(taskResponseSchema, () =>
      client().api.v1.tasks.$post({ json: body }),
    )
    return response.task
  },

  async updateTask(id: string, patch: UpdateTaskRequest): Promise<TaskRow> {
    if (USE_FIXTURES) {
      const existing = localTask(id)
      if (existing === null) throw new Error(`假数据里找不到待办 ${id}`)
      /**
       * 逐字段覆盖而不是 `{...existing, ...patch}`：
       * `patch` 的每个字段都是可选的，展开会把 `undefined` 也带进来，
       * 在 `exactOptionalPropertyTypes` 下类型不通过 —— 而且**语义上也不对**
       * （`title: undefined` 不等于「不改 title」）。
       * PATCH 的语义是「字段不出现就不改」，所以这里显式判断。
       */
      const updated: TaskRow = {
        ...existing,
        title: patch.title ?? existing.title,
        description: patch.description === undefined ? existing.description : patch.description,
        deadline: patch.deadline === undefined ? existing.deadline : patch.deadline,
        isImportant: patch.isImportant ?? existing.isImportant,
        status: patch.status ?? existing.status,
        updatedAt: new Date().toISOString(),
      }
      localState.tasks = localState.tasks.map((t) => (t.id === id ? updated : t))
      return updated
    }
    const response = await callApi(taskResponseSchema, () =>
      client().api.v1.tasks[':id'].$patch({ param: { id }, json: patch }),
    )
    return response.task
  },

  async createEvent(input: unknown): Promise<void> {
    const body = createEventRequestSchema.parse(input)
    if (USE_FIXTURES) {
      throw new Error('假数据模式暂不支持新建日程（P1-D 只做「待办写入」这一条主流程）')
    }
    await callApi(eventResponseSchema, () => client().api.v1.events.$post({ json: body }))
  },

  async updateEvent(id: string, patch: UpdateEventRequest): Promise<void> {
    if (USE_FIXTURES) {
      throw new Error('假数据模式暂不支持修改日程（P1-D 只做「待办写入」这一条主流程）')
    }
    await callApi(eventResponseSchema, () =>
      client().api.v1.events[':id'].$patch({ param: { id }, json: patch }),
    )
  },

  async createGoal(input: unknown): Promise<GoalRow> {
    const body = createGoalRequestSchema.parse(input)
    if (USE_FIXTURES) {
      throw new Error('假数据模式暂不支持新建目标（P1-D 只做「待办写入」这一条主流程）')
    }
    const response = await callApi(goalResponseSchema, () =>
      client().api.v1.goals.$post({ json: body }),
    )
    return response.goal
  },

  async updateGoal(id: string, patch: UpdateGoalRequest): Promise<GoalRow> {
    if (USE_FIXTURES) {
      throw new Error('假数据模式暂不支持修改目标（P1-D 只做「待办写入」这一条主流程）')
    }
    const response = await callApi(goalResponseSchema, () =>
      client().api.v1.goals[':id'].$patch({ param: { id }, json: patch }),
    )
    return response.goal
  },

  async triggerSync(): Promise<void> {
    if (USE_FIXTURES) {
      // 假数据模式下「同步」只等一会儿再返回：让界面上的「同步中」状态能被看到。
      // ⚠️ 它**不假装抓到了新数据**，只是让状态机走一遍。
      await new Promise((resolve) => setTimeout(resolve, 900))
      return
    }
    await callApi(syncStatusResponseSchema, () => client().api.v1.sync.fudan.$post())
  },
}

/**
 * 供界面读取「服务端业务时区」并切过去。
 *
 * `/health` 是**唯一**权威来源；本地常量只是离线兜底。
 */
export async function fetchServerTimezone(): Promise<string | null> {
  if (USE_FIXTURES) return null
  try {
    const response = await client().api.v1.health.$get()
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (typeof body === 'object' && body !== null && 'timezone' in body) {
      const value = (body as { timezone: unknown }).timezone
      return typeof value === 'string' ? value : null
    }
    return null
  } catch {
    /**
     * 拿不到就用本地默认。
     *
     * 这一条**不升级成错误**：数据本身仍是服务端给的 UTC 时刻（真实性不受影响），
     * 只是「今天」的归属可能差一天。所以界面会在「业务时区未经服务端确认」时
     * 显示一行提示，而不是静默按本地默认跑 —— 见 `src/data/session.tsx`。
     */
    return null
  }
}

/** 让 `useEffect` 里的异步回调能判断组件是否还挂着 */
export function useMountedRef(): { readonly current: boolean } {
  const ref = useRef(true)
  useEffect(() => {
    ref.current = true
    return () => {
      ref.current = false
    }
  }, [])
  return ref
}
