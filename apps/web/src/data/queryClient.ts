import {
  CONTRACT_SCHEMA_VERSION,
  taskRowSchema,
  goalRowSchema,
  type CalendarMarker,
  type CreateEventRequest,
  type CreateGoalRequest,
  type CreateTaskRequest,
  type EventOccurrence,
  type EventRow,
  type Failure,
  type GoalRow,
  type JobRun,
  type TaskRow,
  type UpdateEventRequest,
  type UpdateGoalRequest,
  type UpdateTaskRequest,
} from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { addDays } from '../domain/time.js'
import { ApiRequestError, ContractViolationError } from './http/errors.js'
import type { StorageAdapter } from './storage.js'
import type { DataSource } from './types.js'

/**
 * 查询层 —— 本地缓存、失效规则、乐观更新。
 *
 * 依据 `docs/客户端主干与鉴权设计.md`：
 *   - §2.3 缓存粒度与元数据（`cachedAt` + `schemaVersion`）
 *   - §3.2 乐观更新的**六条规则**
 *   - §10.2 三层兼容性校验
 *
 * ## 为什么不引 TanStack Query
 *
 * §2.4 推荐引入它，但那是「引入新依赖」级别的事，而 §3.2 的六条规则是
 * **必须逐条可测**的行为。自己写约 300 行，每条规则都能单测钉住；
 * 引库则要逆向它的行为去适配「编辑中冻结」「pending 不被覆盖」，
 * 而且它的默认行为（后台 refetch、窗口聚焦重取）恰恰最容易踩到这两条。
 * 这一条已记入 P1-C 报告，供回退决策。
 *
 * ## 一个贯穿全文件的硬规则：**失败绝不渲染成「空」**
 *
 * 旧项目四个页面 `catch (_) => []`，于是网络故障显示为「暂无日程」。
 * 这里 `LoadState` 把「有数据但有错」与「没数据且有错」分开表达，
 * 界面必须分别显示「有缓存 + 更新失败」与「明确错误 + 重试」。
 */

const CACHE_PREFIX = 'tm.cache.'

interface CacheEnvelope<T> {
  data: T
  cachedAt: string
  schemaVersion: number
}

/** 读缓存的结果 —— 「没有」「版本不符被丢弃」「有」是三种不同的事 */
type CacheRead<T> =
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

function toLoadError(cause: unknown): LoadError {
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
  server: EventRow | null
  clientUpdatedAt: string | null
  fields: string[]
}

export interface PendingConflict {
  entity: 'event' | 'task'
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

export interface AppSnapshot {
  events: LoadState<EventOccurrence[]>
  tasks: LoadState<TaskRow[]>
  goals: LoadState<GoalRow[]>
  markers: LoadState<CalendarMarker[]>
  sync: LoadState<SyncSummary>
  /** 正在提交的写操作对应的实体 id —— 界面据此显示「提交中」 */
  pendingIds: readonly string[]
  /** 冲突队列。非空时必须让用户看见（规则 4） */
  conflicts: readonly PendingConflict[]
  /** 写操作失败的提示（规则 6：失败回滚**可见**，且带原因） */
  writeErrors: readonly { id: string; message: string }[]
  /** 缓存被丢弃等的记录（§10.2 第 1 层要求「丢弃动作要能记一条日志」） */
  anomalies: readonly string[]
}

const EMPTY_SNAPSHOT: AppSnapshot = {
  events: { kind: 'loading' },
  tasks: { kind: 'loading' },
  goals: { kind: 'loading' },
  markers: { kind: 'loading' },
  sync: { kind: 'loading' },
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
  subscribe(listener: () => void): () => void
  getSnapshot(): AppSnapshot

  /** 首次加载：先渲染缓存，再后台拉取 */
  start(): Promise<void>
  /** 重新拉取全部（同步按钮、下拉刷新用） */
  refreshAll(): Promise<RefreshOutcome>
  /** 载入一个日程窗口（跨月按需扩窗）。结果**合并**进已有数据，不是替换 */
  loadEventsWindow(fromIsoDate: string, toIsoDate: string): Promise<RefreshOutcome>

  createEvent(body: CreateEventRequest): Promise<boolean>
  updateEvent(id: string, body: Omit<UpdateEventRequest, 'clientUpdatedAt'>): Promise<boolean>
  deleteEvent(id: string): Promise<boolean>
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

  createTask(body: CreateTaskRequest): Promise<boolean>
  setTaskStatus(id: string, status: TaskRow['status']): Promise<boolean>
  updateTask(id: string, body: Omit<UpdateTaskRequest, 'clientUpdatedAt'>): Promise<boolean>
  deleteTask(id: string): Promise<boolean>

  createGoal(body: CreateGoalRequest): Promise<boolean>
  updateGoal(id: string, body: Omit<UpdateGoalRequest, 'clientUpdatedAt'>): Promise<boolean>
  deleteGoal(id: string): Promise<boolean>

  triggerSync(): Promise<void>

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

export function createQueryClient(options: CreateQueryClientOptions): QueryClient {
  const { source, storage, clock } = options

  let snapshot: AppSnapshot = EMPTY_SNAPSHOT
  const listeners = new Set<() => void>()

  /** 按窗口保存日程。跨月时窗口会重叠，合并时按 `occurrence.id` 去重 */
  const eventWindows = new Map<string, EventOccurrence[]>()
  const windowMeta = new Map<string, { cachedAt: string; error: LoadError | null }>()
  const FAILURE_WINDOW_KEY = '__failure__'

  /**
   * 源记录的权威 `updatedAt`（按 `sourceEventId`）。
   *
   * 三个来源，按可信度递减：
   *   1. `getEvent` / 写操作返回的完整 `EventRow`（最权威）
   *   2. 列表响应里顺带带上的 `updatedAt`（假数据源与将来的真服务端都会给）
   *   3. 无 —— 此时 `loadSourceVersion` 会**如实返回 null**，不编一个
   */
  const sourceVersions = new Map<string, string>()

  /** 正在提交的记录 id（规则 2：刷新到的新数据不得覆盖它） */
  const pendingIds = new Set<string>()

  const conflicts: PendingConflict[] = []
  const writeErrors: { id: string; message: string }[] = []
  const anomalies: string[] = []

  let taskState: LoadState<TaskRow[]> = { kind: 'loading' }
  let goalState: LoadState<GoalRow[]> = { kind: 'loading' }
  let markerState: LoadState<CalendarMarker[]> = { kind: 'loading' }
  let syncState: LoadState<SyncSummary> = { kind: 'loading' }

  let started = false

  function emit(): void {
    snapshot = {
      events: eventsState(),
      tasks: taskState,
      goals: goalState,
      markers: markerState,
      sync: syncState,
      pendingIds: [...pendingIds],
      conflicts: [...conflicts],
      writeErrors: [...writeErrors],
      anomalies: [...anomalies],
    }
    for (const listener of listeners) listener()
  }

  // ── 日程窗口合并 ────────────────────────────────────────────────────────

  function mergedOccurrences(): { list: EventOccurrence[]; cachedAt: string | null } {
    const byId = new Map<string, EventOccurrence>()
    let newest: string | null = null
    for (const [key, list] of eventWindows) {
      const meta = windowMeta.get(key)
      if (meta !== undefined && (newest === null || meta.cachedAt > newest)) newest = meta.cachedAt
      for (const occ of list) byId.set(occ.id, occ)
    }
    return {
      list: [...byId.values()].sort((a, b) => a.startAt.localeCompare(b.startAt)),
      cachedAt: newest,
    }
  }

  function eventsState(): LoadState<EventOccurrence[]> {
    const { list, cachedAt } = mergedOccurrences()
    const firstError =
      [...windowMeta.values()].find((m) => m.error !== null)?.error ?? null

    if (list.length === 0) {
      if (firstError !== null) return { kind: 'failed', error: firstError }
      if (eventWindows.size === 0) return { kind: 'loading' }
    }
    return { kind: 'ready', data: list, cachedAt, error: firstError }
  }

  // ── 缓存读写 ────────────────────────────────────────────────────────────

  function keyFor(name: string, suffix = ''): string {
    return `${CACHE_PREFIX}${name}${suffix}`
  }

  async function readCache<T>(key: string, parse: (raw: unknown) => T | null): Promise<CacheRead<T>> {
    // ⚠️ `string | null`，不是 `string | undefined` —— 共享层的 `StorageAdapter`
    // 把「键不存在」统一定义为 `null`（IndexedDB 天然给 `undefined`、
    // AsyncStorage 天然给 `null`，两者都真实存在，所以必须选一个并让另一端适配）。
    // 适配的责任在各自的载体实现里（见 `apps/web/src/data/storage.ts` 的
    // `IndexedDbStorageAdapter.get`），不在调用方。
    let raw: string | null
    try {
      raw = await storage.get(key)
    } catch (cause) {
      anomalies.push(
        `读本地缓存失败（${key}）：${cause instanceof Error ? cause.message : String(cause)}`,
      )
      return { kind: 'miss' }
    }
    if (raw === null) return { kind: 'miss' }

    let envelope: unknown
    try {
      envelope = JSON.parse(raw)
    } catch {
      return { kind: 'discarded', reason: `本地缓存 ${key} 不是合法 JSON` }
    }
    if (typeof envelope !== 'object' || envelope === null) {
      return { kind: 'discarded', reason: `本地缓存 ${key} 结构不对` }
    }

    const version = (envelope as { schemaVersion?: unknown }).schemaVersion
    if (version !== CONTRACT_SCHEMA_VERSION) {
      // §10.2 第 1 层：**不一致就丢弃，不硬读**，且丢弃要留痕
      return {
        kind: 'discarded',
        reason: `本地缓存的 schemaVersion=${String(version)}，当前是 ${String(CONTRACT_SCHEMA_VERSION)}`,
      }
    }
    const parsed = parse((envelope as { data?: unknown }).data)
    if (parsed === null) {
      return { kind: 'discarded', reason: `本地缓存 ${key} 的内容不符合契约` }
    }
    const cachedAt = (envelope as { cachedAt?: unknown }).cachedAt
    return {
      kind: 'hit',
      data: parsed,
      cachedAt: typeof cachedAt === 'string' ? cachedAt : new Date(0).toISOString(),
    }
  }

  async function writeCache<T>(key: string, data: T): Promise<void> {
    const envelope: CacheEnvelope<T> = {
      data,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    }
    try {
      await storage.set(key, JSON.stringify(envelope))
    } catch (cause) {
      anomalies.push(
        `写本地缓存失败（${key}）：${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  }

  function noteDiscard(read: CacheRead<unknown>, what: string): void {
    if (read.kind !== 'discarded') return
    anomalies.push(`已丢弃${what}的本地缓存：${read.reason}`)
  }

  async function readCachedArray<T>(
    key: string,
    parseRow: (raw: unknown) => T | null,
    what: string,
  ): Promise<CacheRead<T[]>> {
    const read = await readCache<T[]>(key, (raw) => {
      if (!Array.isArray(raw)) return null
      const rows: T[] = []
      for (const item of raw) {
        const parsed = parseRow(item)
        if (parsed === null) return null
        rows.push(parsed)
      }
      return rows
    })
    noteDiscard(read, what)
    return read
  }

  // ── 缓存里的逐行校验 ────────────────────────────────────────────────────
  //
  // 这些解析器是**严格**的：只要有一行不符合契约，整份缓存就被丢弃。
  // 为什么不用 `z.array(schema)` 一句了事 —— 原因是「部分可用」在这里是陷阱：
  // 悄悄丢掉一行会让用户以为那条日程被删了。要么整份可信，要么重新拉。

  function parseTaskRow(raw: unknown): TaskRow | null {
    const parsed = taskRowSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  function parseGoalRow(raw: unknown): GoalRow | null {
    const parsed = goalRowSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  function parseMarker(raw: unknown): CalendarMarker | null {
    if (typeof raw !== 'object' || raw === null) return null
    const m = raw as Partial<CalendarMarker>
    if (typeof m.id !== 'string' || typeof m.date !== 'string' || typeof m.kind !== 'string') {
      return null
    }
    if (typeof m.label !== 'string') return null
    return m as CalendarMarker
  }

  /**
   * 校验缓存里的一条「发生」，并顺手把它源记录的版本记下来。
   *
   * 能校验的项**刻意少**：`EventOccurrence` 是展开产物，其字段集合将来可能扩展，
   * 这里只钉住「没有它就没法渲染」的几个必需项。
   */
  function parseOccurrence(raw: unknown): EventOccurrence | null {
    if (typeof raw !== 'object' || raw === null) return null
    const occ = raw as Partial<EventOccurrence> & { updatedAt?: unknown }
    if (
      typeof occ.id !== 'string' ||
      typeof occ.sourceEventId !== 'string' ||
      typeof occ.title !== 'string' ||
      typeof occ.startAt !== 'string' ||
      typeof occ.durationMin !== 'number' ||
      typeof occ.type !== 'string'
    ) {
      return null
    }
    if (typeof occ.updatedAt === 'string') {
      sourceVersions.set(occ.sourceEventId, occ.updatedAt)
    }
    return occ as EventOccurrence
  }

  // ── 冲突与失败 ──────────────────────────────────────────────────────────

  function pushWriteError(id: string, cause: unknown): void {
    const message =
      cause instanceof ApiRequestError
        ? cause.message
        : cause instanceof Error
          ? cause.message
          : String(cause)
    // 同一个 id 只留最新一条，避免重复点击堆一屏
    const existing = writeErrors.findIndex((e) => e.id === id)
    if (existing >= 0) writeErrors.splice(existing, 1)
    writeErrors.push({ id, message })
  }

  function isConflictError(cause: unknown): cause is ApiRequestError {
    return cause instanceof ApiRequestError && cause.code === 'conflict'
  }

  /** 从冲突响应里取出两版。**拿不到就如实说拿不到，不编一份差异** */
  function conflictViewFrom(details: unknown, fallbackClient: string | null): ConflictView {
    if (typeof details !== 'object' || details === null) {
      return { server: null, clientUpdatedAt: fallbackClient, fields: [] }
    }
    const d = details as { server?: unknown; client?: unknown; clientUpdatedAt?: unknown; fields?: unknown }
    const server = isEventRow(d.server) ? d.server : null
    const client = typeof d.client === 'string' ? d.client : typeof d.clientUpdatedAt === 'string' ? d.clientUpdatedAt : fallbackClient
    const fields = Array.isArray(d.fields)
      ? d.fields.filter((f): f is string => typeof f === 'string')
      : []
    return { server, clientUpdatedAt: client, fields }
  }

  function isEventRow(value: unknown): value is EventRow {
    if (typeof value !== 'object' || value === null) return false
    const v = value as Partial<EventRow>
    return typeof v.id === 'string' && typeof v.title === 'string' && typeof v.updatedAt === 'string'
  }

  // ── 加载 ────────────────────────────────────────────────────────────────

  /** 默认载入窗口：今天前后各两周 */
  function defaultWindow(today: string): { from: string; to: string } {
    return { from: addDays(today, -14), to: addDays(today, 28) }
  }

  function rememberVersions(instances: readonly EventOccurrence[]): void {
    for (const occ of instances) {
      const withVersion = occ as EventOccurrence & { updatedAt?: unknown }
      if (typeof withVersion.updatedAt === 'string') {
        sourceVersions.set(occ.sourceEventId, withVersion.updatedAt)
      }
    }
  }

  function rememberRow(row: EventRow): void {
    sourceVersions.set(row.id, row.updatedAt)
  }

  async function loadEvents(
    fromIsoDate: string,
    toIsoDate: string,
    signal?: AbortSignal,
  ): Promise<RefreshOutcome> {
    const key = `${fromIsoDate}_${toIsoDate}`
    const startRange = clock.businessDayRange(fromIsoDate)
    const endRange = clock.businessDayRange(toIsoDate)

    try {
      const response = await source.listEvents(
        { from: startRange.start.toISOString(), to: endRange.end.toISOString() },
        signal === undefined ? {} : { signal },
      )
      eventWindows.set(key, response.instances)
      windowMeta.set(key, { cachedAt: response.cachedAt, error: null })
      windowMeta.delete(FAILURE_WINDOW_KEY)
      rememberVersions(response.instances)
      await writeCache(keyFor('events', `:${key}`), response.instances)
      emit()
      return { ok: true, error: null }
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        return { ok: false, error: null }
      }
      if (cause instanceof ContractViolationError) {
        const error: LoadError = {
          message: cause.message,
          unauthorized: false,
          raw: cause.issues.join('\n'),
        }
        windowMeta.set(key, { cachedAt: new Date().toISOString(), error })
        emit()
        return { ok: false, error }
      }
      const error = toLoadError(cause)
      // 有缓存就保留缓存并把错误挂上去（界面显示「有缓存 + 更新失败」）
      if (!eventWindows.has(key)) eventWindows.set(key, [])
      windowMeta.set(key, {
        cachedAt: windowMeta.get(key)?.cachedAt ?? new Date().toISOString(),
        error,
      })
      emit()
      return { ok: false, error }
    }
  }

  /** 通用的「列表类」加载：成功替换、失败保留旧数据并挂错误 */
  async function loadList<T>(
    read: () => LoadState<T>,
    write: (state: LoadState<T>) => void,
    fetch: (options: { signal?: AbortSignal }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<RefreshOutcome> {
    try {
      const data = await fetch(signal === undefined ? {} : { signal })
      write({ kind: 'ready', data, cachedAt: new Date().toISOString(), error: null })
      emit()
      return { ok: true, error: null }
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        return { ok: false, error: null }
      }
      const error = toLoadError(cause)
      const cached = read()
      write(
        cached.kind === 'ready'
          ? { kind: 'ready', data: cached.data, cachedAt: cached.cachedAt, error }
          : { kind: 'failed', error },
      )
      emit()
      return { ok: false, error }
    }
  }

  async function loadTasks(signal?: AbortSignal): Promise<RefreshOutcome> {
    return loadList(
      () => taskState,
      (state) => {
        taskState = state
      },
      async (opts) => {
        const response = await source.listTasks({ status: 'all' }, opts)
        await writeCache(keyFor('tasks'), response.tasks)
        return response.tasks
      },
      signal,
    )
  }

  async function loadGoals(signal?: AbortSignal): Promise<RefreshOutcome> {
    return loadList(
      () => goalState,
      (state) => {
        goalState = state
      },
      async (opts) => {
        const response = await source.listGoals(opts)
        await writeCache(keyFor('goals'), response.goals)
        return response.goals
      },
      signal,
    )
  }

  async function loadMarkers(signal?: AbortSignal): Promise<RefreshOutcome> {
    const year = Number(clock.businessDate(new Date()).slice(0, 4))
    return loadList(
      () => markerState,
      (state) => {
        markerState = state
      },
      async (opts) => {
        const response = await source.listMarkers({ year }, opts)
        await writeCache(keyFor('markers', `:${String(year)}`), response.markers)
        return response.markers
      },
      signal,
    )
  }

  async function loadSync(signal?: AbortSignal): Promise<RefreshOutcome> {
    return loadList(
      () => syncState,
      (state) => {
        syncState = state
      },
      async (opts) => {
        const response = await source.syncStatus(opts)
        return {
          lastRun: response.lastRun,
          failures: response.failures,
          running: response.running,
        }
      },
      signal,
    )
  }

  // ── 乐观更新的公共骨架 ──────────────────────────────────────────────────

  async function withOptimistic<T>(
    id: string,
    optimistic: () => void,
    commit: () => Promise<T>,
    rollback: () => void,
    entity: 'event' | 'task',
    label: string,
    makeRetry: (serverVersion: string | null) => () => void,
    fallbackClientVersion: string | null,
  ): Promise<{ ok: boolean; value: T | null }> {
    pendingIds.add(id)
    optimistic()
    emit()

    try {
      const value = await commit()
      pendingIds.delete(id)
      emit()
      return { ok: true, value }
    } catch (cause) {
      pendingIds.delete(id)
      rollback()
      if (isConflictError(cause)) {
        // 规则 4：冲突**不静默覆盖** —— 交回给用户决定
        const view = conflictViewFrom(cause.details, fallbackClientVersion)
        conflicts.push({
          entity,
          label,
          detail: view,
          retry: makeRetry(view.server?.updatedAt ?? null),
        })
      } else {
        // 规则 6：失败回滚可见，且带原因
        pushWriteError(id, cause)
      }
      emit()
      return { ok: false, value: null }
    }
  }

  function findOccurrence(id: string): EventOccurrence | null {
    for (const list of eventWindows.values()) {
      for (const occ of list) {
        if (occ.id === id || occ.sourceEventId === id) return occ
      }
    }
    return null
  }

  function applyToOccurrence(id: string, transform: (occ: EventOccurrence) => EventOccurrence): void {
    for (const [key, list] of eventWindows) {
      eventWindows.set(
        key,
        list.map((occ) => (occ.id === id || occ.sourceEventId === id ? transform(occ) : occ)),
      )
    }
  }

  function snapshotWindows(): Map<string, EventOccurrence[]> {
    return new Map([...eventWindows].map(([k, v]) => [k, [...v]]))
  }

  function restoreWindows(before: Map<string, EventOccurrence[]>): void {
    eventWindows.clear()
    for (const [k, v] of before) eventWindows.set(k, v)
  }

  function readTasks(): TaskRow[] {
    return taskState.kind === 'ready' ? taskState.data : []
  }
  function setTasks(rows: TaskRow[]): void {
    taskState = { kind: 'ready', data: rows, cachedAt: new Date().toISOString(), error: null }
  }
  function readGoals(): GoalRow[] {
    return goalState.kind === 'ready' ? goalState.data : []
  }
  function setGoals(rows: GoalRow[]): void {
    goalState = { kind: 'ready', data: rows, cachedAt: new Date().toISOString(), error: null }
  }

  /** 把一条源记录变成「一次发生」（非重复日程：发生就是它自己） */
  function occurrenceFromRow(row: EventRow): EventOccurrence {
    if (row.startAt === null || row.durationMin === null) {
      // 契约允许「数据源明确没有时间」的记录，但那种记录无法出现在时间轴上。
      // 这里**如实抛错**而不是编一个时刻 —— 调用方应把这类记录放进待办式列表。
      throw new Error(
        `日程「${row.title}」没有时间，无法放进时间轴。这是数据源的问题，不是显示问题。`,
      )
    }
    return {
      id: row.id,
      sourceEventId: row.id,
      title: row.title,
      description: row.description,
      type: row.type,
      isAllDay: row.isAllDay,
      isImportant: row.isImportant,
      startAt: row.startAt,
      durationMin: row.durationMin,
      tzid: row.tzid,
      rrule: row.rrule,
      source: row.source,
      userModified: row.userModified,
      missingFromSource: row.missingFromSource,
      parentEventId: row.parentEventId,
      parentTaskId: row.parentTaskId,
    }
  }

  // ── 对外实现 ────────────────────────────────────────────────────────────

  const client: QueryClient = {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    getSnapshot() {
      // `useSyncExternalStore` 要求引用稳定：只在 emit() 里换新对象
      return snapshot
    },

    async start() {
      if (started) return
      started = true
      const today = clock.businessDate(new Date())
      const { from, to } = defaultWindow(today)
      const year = Number(today.slice(0, 4))

      // ① 先渲染缓存（不等网络）
      const [cachedEvents, cachedTasks, cachedGoals, cachedMarkers] = await Promise.all([
        readCachedArray(keyFor('events', `:${from}_${to}`), parseOccurrence, '日程'),
        readCachedArray(keyFor('tasks'), parseTaskRow, '待办'),
        readCachedArray(keyFor('goals'), parseGoalRow, '目标'),
        readCachedArray(keyFor('markers', `:${String(year)}`), parseMarker, '日历标识'),
      ])

      if (cachedEvents.kind === 'hit') {
        eventWindows.set(`${from}_${to}`, cachedEvents.data)
        windowMeta.set(`${from}_${to}`, { cachedAt: cachedEvents.cachedAt, error: null })
      }
      if (cachedTasks.kind === 'hit') {
        taskState = { kind: 'ready', data: cachedTasks.data, cachedAt: cachedTasks.cachedAt, error: null }
      }
      if (cachedGoals.kind === 'hit') {
        goalState = { kind: 'ready', data: cachedGoals.data, cachedAt: cachedGoals.cachedAt, error: null }
      }
      if (cachedMarkers.kind === 'hit') {
        markerState = { kind: 'ready', data: cachedMarkers.data, cachedAt: cachedMarkers.cachedAt, error: null }
      }
      emit()

      // ② 再后台拉取
      const controller = new AbortController()
      await Promise.all([
        loadEvents(from, to, controller.signal),
        loadTasks(controller.signal),
        loadGoals(controller.signal),
        loadMarkers(controller.signal),
        loadSync(controller.signal),
      ])
    },

    async refreshAll() {
      const today = clock.businessDate(new Date())
      const { from, to } = defaultWindow(today)
      const controller = new AbortController()
      const outcomes = await Promise.all([
        loadEvents(from, to, controller.signal),
        loadTasks(controller.signal),
        loadGoals(controller.signal),
        loadMarkers(controller.signal),
        loadSync(controller.signal),
      ])
      const failed = outcomes.find((o) => !o.ok && o.error !== null)
      return { ok: failed === undefined, error: failed?.error ?? null }
    },

    async loadEventsWindow(fromIsoDate, toIsoDate) {
      return loadEvents(fromIsoDate, toIsoDate)
    },

    async loadSourceVersion(sourceEventId) {
      const known = sourceVersions.get(sourceEventId)
      if (known !== undefined) return known
      try {
        const response = await source.getEvent(sourceEventId)
        rememberRow(response.event)
        return response.event.updatedAt
      } catch (cause) {
        pushWriteError(sourceEventId, cause)
        emit()
        // **不返回一个编造的版本号** —— 拿不到就是拿不到，界面提示用户刷新
        return null
      }
    },

    // ── 日程 ──────────────────────────────────────────────────────────────

    async createEvent(body) {
      const before = snapshotWindows()
      const tempId = `temp-${String(Date.now())}`
      const hasTime = body.startAt !== undefined && body.startAt !== null
      const optimistic: EventOccurrence | null =
        hasTime && body.durationMin !== undefined
          ? {
              id: tempId,
              sourceEventId: tempId,
              title: body.title,
              description: body.description ?? null,
              type: body.type ?? 'event',
              isAllDay: body.isAllDay ?? false,
              isImportant: body.isImportant ?? false,
              startAt: body.startAt as string,
              durationMin: body.durationMin as number,
              tzid: body.tzid ?? clock.tzid,
              rrule: body.rrule ?? null,
              source: 'manual',
              userModified: false,
              missingFromSource: false,
              parentEventId: body.parentEventId ?? null,
              parentTaskId: body.parentTaskId ?? null,
            }
          : null

      const targetKey = [...eventWindows.keys()][0] ?? '__optimistic__'

      const result = await withOptimistic(
        tempId,
        () => {
          if (optimistic === null) return
          eventWindows.set(targetKey, [...(eventWindows.get(targetKey) ?? []), optimistic])
        },
        () => source.createEvent(body),
        () => restoreWindows(before),
        'event',
        `新建日程「${body.title}」`,
        () => () => void client.refreshAll(),
        null,
      )

      if (result.value === null) return false
      rememberRow(result.value.event)

      // 用服务端返回的正式记录替换临时记录。
      // ⚠️ 无时间的记录（startAt 为 null）不合成「发生」—— 它不该出现在时间轴上。
      let replacement: EventOccurrence | null = null
      try {
        replacement = occurrenceFromRow(result.value.event)
      } catch {
        replacement = null
      }
      for (const [key, list] of eventWindows) {
        eventWindows.set(
          key,
          list.filter((occ) => occ.id !== tempId).concat(replacement === null ? [] : [replacement]),
        )
      }
      // 新建没进视野时也刷新一次，保证用户能看到它
      if (replacement === null) void client.refreshAll()
      emit()
      return true
    },

    async updateEvent(id, body) {
      const target = findOccurrence(id)
      if (target === null) {
        pushWriteError(id, new Error('这条日程已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      // 规则 1：必须带本地持有的**权威**版本作为基线。
      // 拿不到就停下来问，不拿本地时间凑一个。
      const clientUpdatedAt = await client.loadSourceVersion(target.sourceEventId)
      if (clientUpdatedAt === null) {
        pushWriteError(id, new Error('无法确认这条日程的版本，请刷新后再试'))
        emit()
        return false
      }

      const before = snapshotWindows()
      const attempt = (baseVersion: string) =>
        source.updateEvent(id, { ...body, clientUpdatedAt: baseVersion })

      const result = await withOptimistic(
        id,
        () => {
          applyToOccurrence(id, (occ) => ({
            ...occ,
            ...(body.title === undefined ? {} : { title: body.title }),
            ...(body.description === undefined ? {} : { description: body.description }),
            ...(body.isAllDay === undefined ? {} : { isAllDay: body.isAllDay }),
            ...(body.isImportant === undefined ? {} : { isImportant: body.isImportant }),
            ...(body.startAt === undefined || body.startAt === null ? {} : { startAt: body.startAt }),
            ...(body.durationMin === undefined || body.durationMin === null
              ? {}
              : { durationMin: body.durationMin }),
          }))
        },
        () => attempt(clientUpdatedAt),
        () => restoreWindows(before),
        'event',
        `修改日程「${target.title}」`,
        (serverVersion) => () => {
          if (serverVersion === null) return
          void (async () => {
            const outcome = await source.updateEvent(id, {
              ...body,
              clientUpdatedAt: serverVersion,
            })
            // 这是 withOptimistic 的冲突重试路径，所以走 `kind === 'ok'` 分支
            if (outcome.kind === 'ok' && outcome.event !== null) {
              rememberRow(outcome.event)
            }
            await client.refreshAll()
          })()
        },
        clientUpdatedAt,
      )

      if (result.value === null) return false
      const outcome = result.value
      if (outcome.kind === 'conflict') {
        // 规则 4：冲突**不静默覆盖** —— 回滚界面上的乐观结果，把两版摆给用户
        restoreWindows(before)
        const server = outcome.conflict.server
        conflicts.push({
          entity: 'event',
          label: `修改日程「${target.title}」`,
          detail: {
            server,
            clientUpdatedAt: outcome.conflict.client,
            fields: outcome.conflict.fields,
          },
          retry: () => {
            // 带上服务端最新版本重试，因此不会再撞同一次冲突
            void (async () => {
              const next = await source.updateEvent(id, {
                ...body,
                clientUpdatedAt: server.updatedAt,
              })
              if (next.kind === 'ok' && next.event !== null) rememberRow(next.event)
              await client.refreshAll()
            })()
          },
        })
        emit()
        return false
      }
      if (outcome.event !== null) {
        rememberRow(outcome.event)
        // 用服务端权威版本回填（而不是留着乐观值）
        const saved = outcome.event
        applyToOccurrence(id, (occ) => ({
          ...occ,
          title: saved.title,
          description: saved.description,
          isAllDay: saved.isAllDay,
          isImportant: saved.isImportant,
          startAt: saved.startAt ?? occ.startAt,
          durationMin: saved.durationMin ?? occ.durationMin,
          rrule: saved.rrule,
          userModified: saved.userModified,
        }))
      }
      emit()
      return true
    },

    async deleteEvent(id) {
      const target = findOccurrence(id)
      if (target === null) {
        pushWriteError(id, new Error('这条日程已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      const clientUpdatedAt = await client.loadSourceVersion(target.sourceEventId)
      if (clientUpdatedAt === null) {
        pushWriteError(id, new Error('无法确认这条日程的版本，请刷新后再试'))
        emit()
        return false
      }

      const before = snapshotWindows()
      const result = await withOptimistic(
        id,
        () => {
          // 删父日程时连带隐藏它的准备时段（与数据库的级联删除同语义）
          for (const [key, list] of eventWindows) {
            eventWindows.set(
              key,
              list.filter((occ) => occ.sourceEventId !== id && occ.parentEventId !== id),
            )
          }
        },
        () => source.deleteEvent(id, clientUpdatedAt),
        () => restoreWindows(before),
        'event',
        `删除日程「${target.title}」`,
        (serverVersion) => () => {
          if (serverVersion === null) return
          void source.deleteEvent(id, serverVersion).then(() => client.refreshAll())
        },
        clientUpdatedAt,
      )

      if (result.value === null) return false
      const outcome = result.value
      if (outcome.kind === 'conflict') {
        restoreWindows(before)
        const serverVersion = outcome.conflict.server.updatedAt
        conflicts.push({
          entity: 'event',
          label: `删除日程「${target.title}」`,
          detail: {
            server: outcome.conflict.server,
            clientUpdatedAt: outcome.conflict.client,
            fields: outcome.conflict.fields,
          },
          retry: () => {
            // 带上服务端最新版本重试，因此不会再撞同一次冲突
            void source.deleteEvent(id, serverVersion).then(() => client.refreshAll())
          },
        })
        emit()
        return false
      }
      sourceVersions.delete(target.sourceEventId)
      return true
    },

    async createPreparation(parent, input) {
      // 走同一套乐观更新与契约校验：准备时段就是一条普通日程记录，
      // 「判定它是准备时段」**只看父引用**，不看布尔标记。
      return client.createEvent({
        title: input.title,
        type: 'preparation',
        startAt: input.startAt,
        durationMin: input.durationMin,
        parentEventId: parent.sourceEventId,
      })
    },

    // ── 待办 ──────────────────────────────────────────────────────────────

    async createTask(body) {
      const before = readTasks()
      const tempId = `temp-${String(Date.now())}`
      const now = new Date().toISOString()
      const optimistic: TaskRow = {
        id: tempId,
        title: body.title,
        description: body.description ?? null,
        deadline: body.deadline ?? null,
        isImportant: body.isImportant ?? false,
        status: body.status ?? 'todo',
        source: 'manual',
        externalId: null,
        userModified: false,
        missingFromSource: false,
        createdAt: now,
        updatedAt: now,
      }

      const result = await withOptimistic(
        tempId,
        () => setTasks([...before, optimistic]),
        () => source.createTask(body),
        () => setTasks(before),
        'task',
        `新建待办「${body.title}」`,
        () => () => void client.refreshAll(),
        null,
      )
      if (result.value === null) return false
      setTasks([...before, result.value.task])
      emit()
      return true
    },

    async setTaskStatus(id, status) {
      return client.updateTask(id, { status })
    },

    async updateTask(id, body) {
      const before = readTasks()
      const target = before.find((t) => t.id === id)
      if (target === undefined) {
        pushWriteError(id, new Error('这条待办已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }

      const result = await withOptimistic(
        id,
        () =>
          setTasks(
            readTasks().map((t) =>
              t.id === id
                ? {
                    ...t,
                    ...(body.title === undefined ? {} : { title: body.title }),
                    ...(body.description === undefined ? {} : { description: body.description }),
                    ...(body.deadline === undefined ? {} : { deadline: body.deadline }),
                    ...(body.isImportant === undefined ? {} : { isImportant: body.isImportant }),
                    ...(body.status === undefined ? {} : { status: body.status }),
                    // 乐观更新也要抬高本地版本，否则自己的下一次提交会被自己判成冲突
                    updatedAt: new Date().toISOString(),
                  }
                : t,
            ),
          ),
        () => source.updateTask(id, { ...body, clientUpdatedAt: target.updatedAt }),
        () => setTasks(before),
        'task',
        `修改待办「${target.title}」`,
        () => () => void client.updateTask(id, body),
        target.updatedAt,
      )

      if (result.value === null) return false
      // 服务端返回权威行 → 回填
      const saved = result.value.task
      setTasks(readTasks().map((t) => (t.id === id ? saved : t)))
      emit()
      return true
    },

    async deleteTask(id) {
      const before = readTasks()
      const target = before.find((t) => t.id === id)
      if (target === undefined) {
        pushWriteError(id, new Error('这条待办已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      const result = await withOptimistic(
        id,
        () => setTasks(before.filter((t) => t.id !== id)),
        () => source.deleteTask(id, target.updatedAt),
        () => setTasks(before),
        'task',
        `删除待办「${target.title}」`,
        () => () => void client.deleteTask(id),
        target.updatedAt,
      )
      return result.ok
    },

    // ── 目标 ──────────────────────────────────────────────────────────────

    async createGoal(body) {
      const before = readGoals()
      const tempId = `temp-${String(Date.now())}`
      const now = new Date().toISOString()
      const optimistic: GoalRow = {
        id: tempId,
        title: body.title,
        description: body.description ?? null,
        targetValue: body.targetValue ?? null,
        currentValue: body.currentValue ?? 0,
        unit: body.unit ?? null,
        createdAt: now,
        updatedAt: now,
      }
      const result = await withOptimistic(
        tempId,
        () => setGoals([...before, optimistic]),
        () => source.createGoal(body),
        () => setGoals(before),
        'task',
        `新建目标「${body.title}」`,
        () => () => void client.refreshAll(),
        null,
      )
      if (result.value === null) return false
      setGoals([...before, result.value.goal])
      emit()
      return true
    },

    async updateGoal(id, body) {
      const before = readGoals()
      const target = before.find((g) => g.id === id)
      if (target === undefined) {
        pushWriteError(id, new Error('这个目标已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      const result = await withOptimistic(
        id,
        () =>
          setGoals(
            readGoals().map((g) =>
              g.id === id
                ? {
                    ...g,
                    ...(body.title === undefined ? {} : { title: body.title }),
                    ...(body.description === undefined ? {} : { description: body.description }),
                    ...(body.targetValue === undefined ? {} : { targetValue: body.targetValue }),
                    ...(body.currentValue === undefined ? {} : { currentValue: body.currentValue }),
                    ...(body.unit === undefined ? {} : { unit: body.unit }),
                    updatedAt: new Date().toISOString(),
                  }
                : g,
            ),
          ),
        () => source.updateGoal(id, { ...body, clientUpdatedAt: target.updatedAt }),
        () => setGoals(before),
        'task',
        `修改目标「${target.title}」`,
        () => () => void client.updateGoal(id, body),
        target.updatedAt,
      )
      if (result.value === null) return false
      const saved = result.value.goal
      setGoals(readGoals().map((g) => (g.id === id ? saved : g)))
      emit()
      return true
    },

    async deleteGoal(id) {
      const before = readGoals()
      const target = before.find((g) => g.id === id)
      if (target === undefined) return false
      const result = await withOptimistic(
        id,
        () => setGoals(before.filter((g) => g.id !== id)),
        () => source.deleteGoal(id, target.updatedAt),
        () => setGoals(before),
        'task',
        `删除目标「${target.title}」`,
        () => () => void client.deleteGoal(id),
        target.updatedAt,
      )
      return result.ok
    },

    // ── 同步 ──────────────────────────────────────────────────────────────

    async triggerSync() {
      try {
        const accepted = await source.triggerSync()
        if (accepted.alreadyRunning) {
          // 不静默排队：如实告诉用户「已经在跑了」
          pushWriteError('sync', new Error('已有一次同步正在进行，请稍后再看结果'))
        }
      } catch (cause) {
        pushWriteError('sync', cause)
      }
      const { from, to } = defaultWindow(clock.businessDate(new Date()))
      await Promise.all([loadSync(), loadEvents(from, to)])
      emit()
    },

    // ── 冲突与错误的处理 ──────────────────────────────────────────────────

    dismissConflict(index) {
      conflicts.splice(index, 1)
      emit()
    },

    resolveConflictWithMine(index) {
      const conflict = conflicts[index]
      if (conflict === undefined) return
      conflicts.splice(index, 1)
      emit()
      // 重试会带上**服务端最新**版本，因此不会再撞同一次冲突
      conflict.retry()
    },

    dismissWriteError(id) {
      const index = writeErrors.findIndex((e) => e.id === id)
      if (index >= 0) writeErrors.splice(index, 1)
      emit()
    },

    async clearCache() {
      try {
        const keys = await storage.keys()
        for (const key of keys) {
          if (key.startsWith(CACHE_PREFIX)) await storage.remove(key)
        }
      } catch (cause) {
        anomalies.push(`清空本地缓存失败：${cause instanceof Error ? cause.message : String(cause)}`)
      }
      eventWindows.clear()
      windowMeta.clear()
      sourceVersions.clear()
      taskState = { kind: 'loading' }
      goalState = { kind: 'loading' }
      markerState = { kind: 'loading' }
      syncState = { kind: 'loading' }
      emit()
    },
  }

  void pendingIds

  return client
}
