import {
  CONTRACT_SCHEMA_VERSION,
  eventRowSchema,
  taskRowSchema,
  goalRowSchema,
  type CalendarMarker,
  type CredentialStatus,
  type CurrentSemester,
  type CurrentUser,
  type EventOccurrence,
  type EventRow,
  type GoalRow,
  type TaskRow,
} from '@tm/shared/contracts'
import { z } from 'zod'
// ⚠️ **值导入**（不是 type）：`occurrenceId()` 是契约的一部分，见它在 `occurrenceFromRow` 里的用法
import { occurrenceId } from '@tm/shared/contracts'
// ⚠️ 值导入：缓存读回来时要按契约校验一遍（`parseSemester`）
import { currentSemesterSchema } from '@tm/shared/contracts'
import { addDays } from '../../domain/time.js'
import { ApiRequestError, ContractViolationError } from '../http/errors.js'
import {
  AUTH_ERROR_ID,
  CREDENTIAL_ERROR_ID,
  EMPTY_SNAPSHOT,
  messageOf,
  toLoadError,
  type AppSnapshot,
  type CacheEnvelope,
  type CacheRead,
  type ConflictView,
  type CreateQueryClientOptions,
  type LoadError,
  type LoadState,
  type PendingConflict,
  type QueryClient,
  type RefreshOutcome,
  type SessionState,
  type SyncSummary,
} from './types.js'

/**
 * 查询层 —— 本地缓存、失效规则、乐观更新。
 *
 * 依据 `docs/drafts/客户端主干与鉴权设计.md`：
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

export function createQueryClient(options: CreateQueryClientOptions): QueryClient {
  const { source, storage, clock } = options

  let snapshot: AppSnapshot = EMPTY_SNAPSHOT
  const listeners = new Set<() => void>()

  /** 按窗口保存日程。跨月时窗口会重叠，合并时按 `occurrence.id` 去重 */
  const eventWindows = new Map<string, EventOccurrence[]>()
  let eventRevision = 0
  const eventReadIds = new Map<string, number>()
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

  /**
   * 源记录的完整行（按 `sourceEventId`）。编辑重复日程要用它算「起始日期」与「第几次」。
   *
   * **写入路径上的失效**：`updateEvent` 成功后用服务端返回的新行覆盖它；
   * 单次修改（例外行）成功后**删掉**它 —— 那一次写入可能动了源记录的抓取标记，
   * 让下次打开重新取，不拿旧行冒充。
   */
  const sourceRows = new Map<string, EventRow>()

  /** 正在提交的记录 id（规则 2：刷新到的新数据不得覆盖它） */
  const pendingIds = new Set<string>()

  const conflicts: PendingConflict[] = []
  const writeErrors: { id: string; message: string }[] = []
  const anomalies: string[] = []

  let taskState: LoadState<TaskRow[]> = { kind: 'loading' }
  let goalState: LoadState<GoalRow[]> = { kind: 'loading' }
  let goalRevision = 0
  let goalReadId = 0
  let markerState: LoadState<CalendarMarker[]> = { kind: 'loading' }
  let syncState: LoadState<SyncSummary> = { kind: 'loading' }
  let semesterState: LoadState<CurrentSemester | null> = { kind: 'loading' }
  let credentialState: LoadState<CredentialStatus> = { kind: 'loading' }
  let sessionState: SessionState = { kind: 'loading' }
  // 会话切换后，旧请求的结果不能恢复旧账号或回填已清空的内存数据。
  let sessionGeneration = 0

  let started = false

  // ───────────────────────────────────────────────────────────────────────────
  // 同步进度轮询
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 为什么必须有这一段：`POST /sync/fudan` 的语义是「**已接受**」，不是「已完成」
   * （见 `packages/shared/src/contracts/index.ts` 的同步契约）—— 它立刻返回，真实抓取在服务端后台跑。
   *
   * 而客户端原来只在触发后查**一次** `/sync/status`，那一次正好看到
   * `running: true`，之后再没有任何人去刷新，于是界面**永远**停在「正在同步」。
   *
   * 这不只是难看：抓取失败会被这句话盖住（用户看不到「失败 + 失败条目」），
   * 而同步状态行正是文档里说的「抓取连续失败一周而无人察觉」的**唯一防线**
   * （`components/SyncStatusLine.tsx` 顶部注释）。所以「同步中」必须是**会结束**的状态。
   *
   * 规则：
   *   - **唯一的决策点是 `reconcileSyncPolling()`**：服务端说 running 就继续查，
   *     说不是就停 —— 各处只调用它，不各自判断
   *   - 用递归 `setTimeout` 而不是 `setInterval`：请求比间隔慢时不会堆积
   *   - 前 30 次每 2 秒一次（抓取通常几秒到几十秒），之后降到每 10 秒 ——
   *     **不设「放弃」上限**：服务端说还在跑，界面就该如实显示还在跑；
   *     真正的卡死由服务端的租约回收负责（`JobsService.reapExpired`），
   *     这里自作主张停下反而会让界面骗人
   *   - 一轮**跑完时顺手重取日程窗口** —— 抓回来的数据要自己上屏，
   *     不该让用户再手动刷新一次
   *   - 登出 / 换账号时停掉（见 `dropAccountData`）
   */
  const SYNC_POLL_FAST_MS = 2_000
  const SYNC_POLL_SLOW_MS = 10_000
  const SYNC_POLL_FAST_ATTEMPTS = 30

  let syncPollTimer: ReturnType<typeof setTimeout> | null = null
  let syncPollAttempts = 0

  /**
   * 服务端**明确**说还在跑吗？
   *
   * 三个条件缺一不可：
   *   - 有已登录的会话 —— 否则登出之后一个**还在飞的**状态响应会把 `running: true`
   *     写回快照，轮询就被它重新点着了（实测踩到：登出后还会继续查）
   *   - 同步状态读到了（`ready`）—— 读失败时界面显示的是「读取失败 + 重试」，
   *     那时不该偷偷轮询
   *   - 服务端说 `running`
   */
  function syncIsRunning(): boolean {
    return (
      sessionState.kind === 'ready' &&
      sessionState.data !== null &&
      syncState.kind === 'ready' &&
      syncState.data.running
    )
  }

  function stopSyncPolling(): void {
    if (syncPollTimer !== null) {
      clearTimeout(syncPollTimer)
      syncPollTimer = null
    }
    syncPollAttempts = 0
  }

  /** 唯一的决策点：要不要继续轮询、下一次隔多久 */
  function reconcileSyncPolling(): void {
    if (!syncIsRunning()) {
      stopSyncPolling()
      return
    }
    if (syncPollTimer !== null) return

    const delay = syncPollAttempts < SYNC_POLL_FAST_ATTEMPTS ? SYNC_POLL_FAST_MS : SYNC_POLL_SLOW_MS
    syncPollTimer = setTimeout(() => {
      syncPollTimer = null
      void pollSyncOnce()
    }, delay)
  }

  async function pollSyncOnce(): Promise<void> {
    const generation = sessionGeneration
    syncPollAttempts += 1
    const wasRunning = syncIsRunning()

    // `loadSync()` 末尾会再调一次 `reconcileSyncPolling()`，
    // 所以「继续下一次 / 停下」只在那里决定，这里不重复判断
    await loadSync()
    if (generation !== sessionGeneration) return
    emit()

    if (wasRunning && !syncIsRunning()) {
      // 刚刚结束：把这次抓回来的**日程、待办与当前学期**都拉上来
      // （学期也是同步写下的 —— 今天页的「第 N 教学周」靠它，不刷新就会晚一拍）
      const { from, to } = defaultWindow(clock.businessDate(new Date()))
      await Promise.all([loadEvents(from, to), loadTasks(), loadSemester()])
      emit()
    }
  }

  function emit(): void {
    snapshot = {
      events: eventsState(),
      tasks: taskState,
      goals: goalState,
      markers: markerState,
      sync: syncState,
      semester: semesterState,
      credential: credentialState,
      session: sessionState,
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
    const firstError = [...windowMeta.values()].find((m) => m.error !== null)?.error ?? null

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

  async function readCache<T>(
    key: string,
    parse: (raw: unknown) => T | null,
  ): Promise<CacheRead<T>> {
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
   * 校验缓存里的「当前学期」。
   *
   * 这里**直接用契约的 schema**（而不像 `parseMarker` 那样手写必要项）：
   * 它只有 6 个字段、每个字段都要么用来算周次、要么显示给人看，
   * 少一个就画错 —— 没有「字段集合将来会扩展」那种顾虑。
   */
  function parseSemester(raw: unknown): { semester: CurrentSemester | null } | null {
    const result = currentSemesterSchema.nullable().safeParse(raw)
    // 外包一层，区分合法的「没有学期」与解析失败。
    return result.success ? { semester: result.data } : null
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

  /** 窗口键的形态：`<from>_<to>`（都是业务日期串）。别的键（如乐观更新用的占位键）不算 */
  const WINDOW_KEY = /^\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/

  /**
   * 重新拉取**所有已载入的窗口**。
   *
   * 为什么需要它：改「重复规则」或「系列的起始日期」会**改变展开结果**
   * （次数、相位都变），而本地那些「发生」是按旧规则展开出来的 ——
   * 只改其中一条的字段，剩下的会留在界面上，看起来像规则没生效。
   * 单次修改同理：取消的那一次要消失、挪走的那一次要换时刻。
   *
   * 这些情形下**不以本地推算顶替服务端**（本地推算 = 第二份展开实现），
   * 老老实实重取。
   */
  async function reloadWindows(): Promise<void> {
    const keys = [...eventWindows.keys()].filter((key) => WINDOW_KEY.test(key))
    await Promise.all(
      keys.map(async (key) => {
        const [from, to] = key.split('_')
        if (from === undefined || to === undefined) return
        await loadEvents(from, to)
      }),
    )
  }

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
    const d = details as {
      server?: unknown
      client?: unknown
      clientUpdatedAt?: unknown
      fields?: unknown
    }
    const parsedServer = z.union([eventRowSchema, taskRowSchema, goalRowSchema]).safeParse(d.server)
    const server = parsedServer.success ? parsedServer.data : null
    const client =
      typeof d.client === 'string'
        ? d.client
        : typeof d.clientUpdatedAt === 'string'
          ? d.clientUpdatedAt
          : fallbackClient
    const fields = Array.isArray(d.fields)
      ? d.fields.filter((f): f is string => typeof f === 'string')
      : []
    return { server, clientUpdatedAt: client, fields }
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
    const generation = sessionGeneration
    const key = `${fromIsoDate}_${toIsoDate}`
    const revision = eventRevision
    const readId = (eventReadIds.get(key) ?? 0) + 1
    eventReadIds.set(key, readId)
    const isCurrent = () => generation === sessionGeneration && eventReadIds.get(key) === readId
    const startRange = clock.businessDayRange(fromIsoDate)
    const endRange = clock.businessDayRange(toIsoDate)

    try {
      const response = await source.listEvents(
        { from: startRange.start.toISOString(), to: endRange.end.toISOString() },
        signal === undefined ? {} : { signal },
      )
      if (!isCurrent()) return { ok: false, error: null }
      // 读取横跨写入时重取当前窗口，不能用旧响应复活已删除或已取消的安排。
      if (revision !== eventRevision) return loadEvents(fromIsoDate, toIsoDate, signal)
      const isPending = (occurrence: EventOccurrence) =>
        pendingIds.has(occurrence.id) ||
        pendingIds.has(occurrence.sourceEventId) ||
        (occurrence.parentEventId !== null && pendingIds.has(occurrence.parentEventId))
      const pending = (eventWindows.get(key) ?? []).filter(isPending)
      eventWindows.set(key, [...response.instances.filter((row) => !isPending(row)), ...pending])
      windowMeta.set(key, { cachedAt: response.cachedAt, error: null })
      windowMeta.delete(FAILURE_WINDOW_KEY)
      rememberVersions(response.instances)
      await writeCache(keyFor('events', `:${key}`), response.instances)
      emit()
      return { ok: true, error: null }
    } catch (cause) {
      if (!isCurrent() || revision !== eventRevision) return { ok: false, error: null }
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
    isCurrent: () => boolean = () => true,
  ): Promise<RefreshOutcome> {
    const generation = sessionGeneration
    try {
      const data = await fetch(signal === undefined ? {} : { signal })
      if (generation !== sessionGeneration || !isCurrent()) return { ok: false, error: null }
      write({ kind: 'ready', data, cachedAt: new Date().toISOString(), error: null })
      emit()
      return { ok: true, error: null }
    } catch (cause) {
      if (generation !== sessionGeneration || !isCurrent()) return { ok: false, error: null }
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        return { ok: false, error: null }
      }
      const error = toLoadError(cause)
      const cached = read()
      write(
        cause instanceof ContractViolationError
          ? { kind: 'contract-violation', issues: cause.issues, message: cause.message }
          : cached.kind === 'ready'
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
    const revision = goalRevision
    const readId = ++goalReadId
    const generation = sessionGeneration
    const isCurrent = () =>
      revision === goalRevision && readId === goalReadId && generation === sessionGeneration
    return loadList(
      () => goalState,
      (state) => {
        goalState = state
      },
      async (opts) => {
        const response = await source.listGoals(opts)
        if (!isCurrent()) return response.goals
        // 提交中的新增、修改及删除均保持本地结果；不把临时行写进只读缓存。
        const pending = readGoals().filter((goal) => pendingIds.has(goal.id))
        const rows = response.goals.flatMap((goal) => {
          if (!pendingIds.has(goal.id)) return [goal]
          const local = pending.find((row) => row.id === goal.id)
          return local === undefined ? [] : [local]
        })
        for (const goal of pending) {
          if (!rows.some((row) => row.id === goal.id)) rows.push(goal)
        }
        await writeCache(keyFor('goals'), response.goals)
        return rows
      },
      signal,
      isCurrent,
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
    const outcome = await loadList(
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

    // 统一收口：任何一次读到同步状态之后，都由这里决定要不要继续轮询。
    // 放在这儿而不是 `triggerSync()` 里，是为了让「刷新页面时正好有别的设备
    // 触发的同步在跑」这种情况也能自动跟上进度。
    reconcileSyncPolling()
    return outcome
  }

  /**
   * 当前学期查询 —— 今天页的「第 N 教学周」靠它。
   *
   * 数据是**同步时**由服务端写下的（教务课表页内嵌的学期），客户端只读。
   * 拿不到（从没成功同步过）时 `data` 就是 `null`，界面显示「未设置学期起始日」——
   * **不用估算的日期顶替**：编一个起始日会让整份周次安静地错位。
   *
   * 落本地缓存（与日程 / 待办 / 目标 / 日历标识一致）：离线打开今天页时
   * 「第几周」仍然是对的。`null` 表示没有学期，是合法缓存；
   * 网络刷新失败时保留这个空值，不把它误报为缓存损坏。
   */
  async function loadSemester(signal?: AbortSignal): Promise<RefreshOutcome> {
    return loadList(
      () => semesterState,
      (state) => {
        semesterState = state
      },
      async (opts) => {
        const response = await source.currentSemester(opts)
        await writeCache(keyFor('semester'), response.semester)
        return response.semester
      },
      signal,
    )
  }

  /**
   * 凭据状态查询。
   *
   * ## 为什么**不落本地缓存**（与日程 / 待办 / 目标 / 日历标识不同）
   *
   * 那几样落 IndexedDB 是因为它们是「离线也要看得见」的业务数据；凭据状态是
   * **账号级的少量元数据**，落盘之后会有一个具体的坏结果：换个人登录的瞬间
   * （新会话已生效、刷新还没回来）界面上会显示上一个账号的「已录入」。
   * 它的代价只有一次请求，收益是「这一行看到的永远是服务端刚说的话」。
   *
   * 失败照旧**保留上一次的结果并挂上错误**（`loadList` 的既有行为），
   * 界面据此说「刷新失败，显示的是上一次的结果」—— 不会退化成「未录入」。
   */
  async function loadCredential(signal?: AbortSignal): Promise<RefreshOutcome> {
    return loadList(
      () => credentialState,
      (state) => {
        credentialState = state
      },
      async (opts) => (await source.fudanCredentialStatus(opts)).credential,
      signal,
    )
  }

  /**
   * 会话查询 —— **不并进 `loadList`**，因为它的「空」是合法的：
   *
   *   - `source.currentUser()` 返回 `null` = **未登录**，是正常状态
   *     （数据源已经把 401 翻译成 `null`，见 `data/types.ts` 的说明）
   *   - 抛错 = 服务端真的出问题了（500、网络断）。这时状态必须是 `failed`，
   *     **绝不能落成「未登录」** —— 那会让用户看到登录页，以为自己的登录被清了，
   *     然后可能真的去重新登录一次，而问题其实在服务端。
   *
   * 还有一个与其它加载不同的地方：它**不抛**也不返回结果给调用方。
   * `start()` / `refreshAll()` 里它失败不应该把整次刷新判成失败（其它数据
   * 可能好好地取回来了），但失败必须**在快照里看得见**（`failed` + 原因）。
   */
  async function loadSession(signal?: AbortSignal): Promise<void> {
    const generation = sessionGeneration
    try {
      const user = await source.currentUser(signal === undefined ? {} : { signal })
      if (generation !== sessionGeneration) return
      sessionState = {
        kind: 'ready',
        data: user,
        cachedAt: new Date().toISOString(),
        error: null,
      }
    } catch (cause) {
      if (generation !== sessionGeneration) return
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      const error = toLoadError(cause)
      sessionState =
        cause instanceof ContractViolationError
          ? { kind: 'contract-violation', issues: cause.issues, message: cause.message }
          : { kind: 'failed', error }
    }
    emit()
    // 会话状态也是轮询的前提（见 `syncIsRunning`）。`start()` 里会话与同步状态
    // 是**并行**加载的，谁先回来不一定 —— 所以这一侧也要重新判断一次，
    // 否则「同步状态先回来」那次就漏了轮询。
    reconcileSyncPolling()
  }

  // ── 乐观更新的公共骨架 ──────────────────────────────────────────────────

  async function withOptimistic<T>(
    id: string,
    optimistic: () => void,
    commit: () => Promise<T>,
    rollback: () => void,
    entity: PendingConflict['entity'],
    label: string,
    makeRetry: (serverVersion: string | null) => () => void,
    fallbackClientVersion: string | null,
  ): Promise<{ ok: boolean; value: T | null }> {
    if (entity === 'event') eventRevision += 1
    pendingIds.add(id)
    optimistic()
    emit()

    try {
      const value = await commit()
      if (entity === 'event') eventRevision += 1
      pendingIds.delete(id)
      emit()
      return { ok: true, value }
    } catch (cause) {
      if (entity === 'event') eventRevision += 1
      pendingIds.delete(id)
      rollback()
      if (isConflictError(cause)) {
        // 规则 4：冲突**不静默覆盖** —— 交回给用户决定
        const view = conflictViewFrom(cause.details, fallbackClientVersion)
        conflicts.push({
          id,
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

  function applyToOccurrence(
    id: string,
    transform: (occ: EventOccurrence) => EventOccurrence,
  ): void {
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
    goalRevision += 1
    goalState = { kind: 'ready', data: rows, cachedAt: new Date().toISOString(), error: null }
  }

  /** 写请求结束即使旧读取失效，不能等到后续回填才挡住它。 */
  async function writeGoal<T>(commit: () => Promise<T>): Promise<T> {
    try {
      return await commit()
    } finally {
      goalRevision += 1
    }
  }

  function restoreGoal(goal: GoalRow, index: number): void {
    const rows = [...readGoals()]
    const current = rows.findIndex((row) => row.id === goal.id)
    if (current >= 0) rows[current] = goal
    else rows.splice(Math.min(index, rows.length), 0, goal)
    setGoals(rows)
  }

  async function retryGoalChange(
    id: string,
    version: string | null,
    write: (latest: string) => Promise<boolean>,
  ): Promise<void> {
    if (version !== null) {
      await write(version)
      return
    }
    pendingIds.add(id)
    emit()
    let latest: GoalRow | undefined
    try {
      latest = (await source.listGoals()).goals.find((row) => row.id === id)
      if (latest === undefined) throw new Error('这个目标已不在服务端列表里，无法重新提交')
    } catch (cause) {
      pushWriteError(id, cause)
    } finally {
      pendingIds.delete(id)
      emit()
    }
    if (latest !== undefined) await write(latest.updatedAt)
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
      /*
       * ⚠️ **必须用契约里的 `occurrenceId()`，不能直接拿 `row.id`**（2026-09-17 修）。
       *
       * 这里原来是 `id: row.id` —— 用的是**源记录的 id**。而窗口查询
       * （`GET /events?from&to`）返回的「一次发生」用的是
       * `occurrenceId(sourceEventId, startAtIso)` = `` `${id}@${UTC ISO}` ``。
       *
       * **于是同一件事有了两个 key** —— 这正是 `packages/shared` 里那个函数
       * 的注释预言过的：
       *
       *   > 为什么是函数而不是「各端自己拼字符串」：这是**接口的一部分**，
       *   > 服务端算出的 `id` 与客户端算出的必须一致，
       *   > 否则**同一件事在两个地方有两个 key**。
       *
       * 后果（用户报的「建一个日程莫名其妙会出现两个一样的」）：
       *   新建后客户端合成一条 `id = <源 id>`，服务端那条是 `id = <源 id>@<时刻>`；
       *   `mergedOccurrences()` **按 id 去重**，两个 id 不同 → **两条都留下** →
       *   界面上就是两个一模一样的。
       *   **刷新之后**客户端合成的那条被服务端数据替换掉 → 又变回一条
       *   —— 这就是用户说的「刷新后没了」。服务端其实一直只有一条。
       *
       * 用 `row.startAt` 而不是别的时刻：对刚建出来的记录，
       * 「这一次的原始时刻」就是它自己（`recurrenceAt` 的定义如此）。
       */
      id: occurrenceId(row.id, row.startAt),
      sourceEventId: row.id,
      // 不重复：这一次的原始时刻就是它自己（`recurrenceAt` 的定义如此）
      recurrenceAt: row.startAt,
      // 没有例外行 —— 它是规则直接生成的
      exceptionId: null,
      title: row.title,
      description: row.description,
      location: row.location,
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
      // 准备时段才可能有值；不是准备时段时恒为 `null`（契约里写死了这一条）
      forOccurrenceAt: row.forOccurrenceAt,
      /*
       * 从一条**源记录**合成出来的发生，不可能是取消态。
       *
       * 取消只有例外行能表达，而 `cancelled` 是**展开时才算得出来的状态** ——
       * 契约的 `eventRowSchema` 里没有这个键（`EventRow` 带不动它）。
       * 所以这里恒为 `false` 是对的，不是"偷懒给个默认值"。
       */
      cancelled: false,
    }
  }

  // ── 鉴权（会话查询 + 三个变更）───────────────────────────────────────────

  /**
   * 把「属于某一个账号的内存数据」全部丢掉：日程窗口、待办、目标、日历标识、
   * 同步状态、以及源记录的版本。
   *
   * **为什么这一步不能省**（两个方向都会出错）：
   *
   *   - **登出**：本地数据不清，未登录的界面上还摆着上一个账号的日程 ——
   *     而且它不会被后续刷新纠正（未登录时刷新是 401，只会挂个错误上去）。
   *   - **登录**：换个人登录，新账号看到的是上一个人的数据。
   *
   * 凭据状态也在这里丢掉：它是**账号级**的（真服务端按 `user_id` 存），
   * 留着会让刚登录的人在刷新回来之前看到上一个账号的「已录入」。
   *
   * 刻意**不动 `writeErrors` / `conflicts` / `anomalies`**：那些是「发生过什么」
   * 的记录，不是某个账号的业务数据；登出时抹掉它们等于把刚发生的事藏起来。
   *
   * ⚠️ 本地缓存（IndexedDB）**不在这里清** —— 那是 `clearCache()` 的活，
   * 由用户在设置页明确要求。这里只保证**内存里**不残留，界面上看不到旧数据。
   */
  function dropAccountData(): void {
    // 换账号时把同步进度轮询也停掉：那是**上一个账号**的运行
    stopSyncPolling()
    eventWindows.clear()
    windowMeta.clear()
    sourceVersions.clear()
    sourceRows.clear()
    taskState = { kind: 'loading' }
    goalState = { kind: 'loading' }
    markerState = { kind: 'loading' }
    syncState = { kind: 'loading' }
    semesterState = { kind: 'loading' }
    credentialState = { kind: 'loading' }
  }

  /**
   * 会话变更成功后统一做的事：丢掉旧账号的数据、写入新会话、通知订阅者。
   *
   * ## 只有「登录进来」才重取数据 —— 登出**不发任何请求**
   *
   * 这一条不是省事，是两个都会出错的方向：
   *
   *   - **登出后重取**：真服务端上那些请求全是 401（没会话了），于是界面在
   *     「你已经登出了」之上再挂一屏「加载失败」；而登出本身**一点错都没有**。
   *   - **登出后不重取、但也不丢数据**：未登录的界面上还摆着上一个账号的日程。
   *
   * 所以是「**先丢干净，再只在有用户时重取**」。登出之后的状态是
   * `loading`（而不是 `failed`）：还没有属于当前会话的数据要显示，
   * 这是正常的 —— 界面此时该显示的是登录入口。
   */
  function adoptSession(user: CurrentUser | null): void {
    sessionGeneration += 1
    dropAccountData()
    sessionState = { kind: 'ready', data: user, cachedAt: new Date().toISOString(), error: null }
    emit()
    if (user !== null) void client.refreshAll()
  }

  /**
   * 三个鉴权**变更**的公共骨架。
   *
   * ## 为什么这里没有乐观更新、也没有 `withOptimistic`
   *
   * `withOptimistic` 是给「本地先改、失败回滚」的乐观更新用的，它还要维护
   * `pendingIds` 与冲突队列 —— 那两样都是**单条记录**的概念，而会话不是一条记录。
   * 进入失败也不是「回滚」，是「这一步没成，原因要给用户看」。
   *
   * ## 失败时返回值是 `false`，「为什么失败」在快照里
   *
   * 与其它写操作同一条路：`pushWriteError(AUTH_ERROR_ID, …)` + `emit()`，界面从
   * `snapshot.writeErrors` 里拿到**完整原因** —— 服务端的 400 文案逐字带过来
   * （`用户名至少 3 个字符` / `密码至少 8 个字符` / `用户名或密码不正确`），
   * 所以「是哪个字段不对」说得清。
   *
   * ⚠️ 这里**没有**把原因随返回值抛出去，是刻意的取舍：抛出去调用方就得
   * try/catch，而全文件其余变更一律返回 `boolean`。代价（如实说明）：
   * 同一个原因会同时出现在「返回值 false」和「writeErrors」两处，
   * 表单若要用行内报错，读 `writeErrors` 里 id 为 `AUTH_ERROR_ID` 的那一条。
   */
  async function changeSession(
    label: string,
    commit: () => Promise<CurrentUser>,
  ): Promise<boolean> {
    try {
      const user = await commit()
      client.dismissWriteError(AUTH_ERROR_ID)
      adoptSession(user)
      return true
    } catch (cause) {
      pushWriteError(AUTH_ERROR_ID, new Error(`${label}失败：${messageOf(cause)}`))
      emit()
      return false
    }
  }

  /** 助手响应也必须服从账号代际，旧请求不得在退出后恢复历史。 */
  async function assistantCall<T>(request: () => Promise<T>): Promise<T> {
    const generation = sessionGeneration
    try {
      const result = await request()
      if (generation !== sessionGeneration) throw new DOMException('会话已变化', 'AbortError')
      return result
    } catch (cause) {
      if (generation !== sessionGeneration) throw new DOMException('会话已变化', 'AbortError')
      if (cause instanceof ApiRequestError && cause.isUnauthorized) adoptSession(null)
      throw cause
    }
  }

  // ── 对外实现 ────────────────────────────────────────────────────────────

  const client: QueryClient = {
    feishu: {
      settings: (opts) => assistantCall(() => source.feishu.settings(opts)),
      authorize: (opts) => assistantCall(() => source.feishu.authorize(opts)),
      groups: (pageToken, opts) => assistantCall(() => source.feishu.groups(pageToken, opts)),
      subscribe: (groupId, mode, opts) =>
        assistantCall(() => source.feishu.subscribe(groupId, mode, opts)),
      unsubscribe: (groupId, opts) => assistantCall(() => source.feishu.unsubscribe(groupId, opts)),
      disconnect: (opts) => assistantCall(() => source.feishu.disconnect(opts)),
    },
    assistant: {
      confirmSchoolIntake: (id, cardId, opts) =>
        assistantCall(() => source.assistant.confirmSchoolIntake(id, cardId, opts)),
      confirmFeishuChange: (id, draftId, opts) =>
        assistantCall(() => source.assistant.confirmFeishuChange(id, draftId, opts)),
      schoolInventory: (termId, inventoryId, offset, opts) =>
        assistantCall(() => source.assistant.schoolInventory(termId, inventoryId, offset, opts)),
      schoolSubmission: (id, action, updatedAt, opts) =>
        assistantCall(() => source.assistant.schoolSubmission(id, action, updatedAt, opts)),
      openSchoolFile: (grant, opts) =>
        assistantCall(() => source.assistant.openSchoolFile(grant, opts)),
      conversations: (opts) => assistantCall(() => source.assistant.conversations(opts)),
      createConversation: (input, opts) =>
        assistantCall(() => source.assistant.createConversation(input, opts)),
      reviseAutomation: (id, input, opts) =>
        assistantCall(() => source.assistant.reviseAutomation(id, input, opts)),
      openAutomation: (id, draftId, opts) =>
        assistantCall(() => source.assistant.openAutomation(id, draftId, opts)),
      revokeAutomation: (id, ruleId, opts) =>
        assistantCall(() => source.assistant.revokeAutomation(id, ruleId, opts)),
      devices: (opts) => assistantCall(() => source.assistant.devices(opts)),
      selectLocalWorkspace: (opts) =>
        assistantCall(() => source.assistant.selectLocalWorkspace(opts)),
      setLocalWorkspacePolicy: (input, opts) =>
        assistantCall(() => source.assistant.setLocalWorkspacePolicy(input, opts)),
      upload: (input, file, opts) =>
        assistantCall(() => source.assistant.upload(input, file, opts)),
      permission: (id, permissionId, allow, opts) =>
        assistantCall(() => source.assistant.permission(id, permissionId, allow, opts)),
      conversation: (query, opts) =>
        assistantCall(() => source.assistant.conversation(query, opts)),
      send: (input, opts) => assistantCall(() => source.assistant.send(input, opts)),
      get: (id, opts) => assistantCall(() => source.assistant.get(id, opts)),
      revise: (id, input, opts) => assistantCall(() => source.assistant.revise(id, input, opts)),
      apply: (id, version, opts) => assistantCall(() => source.assistant.apply(id, version, opts)),
      dismiss: (id, version, opts) =>
        assistantCall(() => source.assistant.dismiss(id, version, opts)),
      edit: (id, input, opts) => assistantCall(() => source.assistant.edit(id, input, opts)),
      stop: (id, opts) => assistantCall(() => source.assistant.stop(id, opts)),
      undo: (id, opts) => assistantCall(() => source.assistant.undo(id, opts)),
      credential: (opts) => assistantCall(() => source.assistant.credential(opts)),
      saveCredential: (input, opts) =>
        assistantCall(() => source.assistant.saveCredential(input, opts)),
      deleteCredential: (opts) => assistantCall(() => source.assistant.deleteCredential(opts)),
    },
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
      const [cachedEvents, cachedTasks, cachedGoals, cachedMarkers, cachedSemester] =
        await Promise.all([
          readCachedArray(keyFor('events', `:${from}_${to}`), parseOccurrence, '日程'),
          readCachedArray(keyFor('tasks'), parseTaskRow, '待办'),
          readCachedArray(keyFor('goals'), parseGoalRow, '目标'),
          readCachedArray(keyFor('markers', `:${String(year)}`), parseMarker, '日历标识'),
          readCache(keyFor('semester'), parseSemester),
        ])
      noteDiscard(cachedSemester, '学期')

      if (cachedEvents.kind === 'hit') {
        eventWindows.set(`${from}_${to}`, cachedEvents.data)
        windowMeta.set(`${from}_${to}`, { cachedAt: cachedEvents.cachedAt, error: null })
      }
      if (cachedTasks.kind === 'hit') {
        taskState = {
          kind: 'ready',
          data: cachedTasks.data,
          cachedAt: cachedTasks.cachedAt,
          error: null,
        }
      }
      if (cachedGoals.kind === 'hit') {
        goalState = {
          kind: 'ready',
          data: cachedGoals.data,
          cachedAt: cachedGoals.cachedAt,
          error: null,
        }
      }
      if (cachedMarkers.kind === 'hit') {
        markerState = {
          kind: 'ready',
          data: cachedMarkers.data,
          cachedAt: cachedMarkers.cachedAt,
          error: null,
        }
      }
      if (cachedSemester.kind === 'hit') {
        semesterState = {
          kind: 'ready',
          data: cachedSemester.data.semester,
          cachedAt: cachedSemester.cachedAt,
          error: null,
        }
      }
      emit()

      // ② 再后台拉取
      const controller = new AbortController()
      await Promise.all([
        loadSession(controller.signal),
        loadEvents(from, to, controller.signal),
        loadTasks(controller.signal),
        loadGoals(controller.signal),
        loadMarkers(controller.signal),
        loadSync(controller.signal),
        loadSemester(controller.signal),
        loadCredential(controller.signal),
      ])
    },

    async refreshAll() {
      const generation = sessionGeneration
      const today = clock.businessDate(new Date())
      const { from, to } = defaultWindow(today)
      const controller = new AbortController()
      const outcomes = await Promise.all([
        loadEvents(from, to, controller.signal),
        loadTasks(controller.signal),
        loadGoals(controller.signal),
        loadMarkers(controller.signal),
        loadSync(controller.signal),
        loadSemester(controller.signal),
        loadCredential(controller.signal),
      ])
      // 会话变更等同于取消旧刷新，不能再用服务端残留会话恢复登录。
      if (generation !== sessionGeneration) return { ok: false, error: null }
      // 会话**不参与成败判定**（它自己处理失败并落进快照），但必须一起重取 ——
      // 「登录在别处被踢掉」正是在刷新时才会发现的
      await loadSession(controller.signal)
      if (generation !== sessionGeneration) return { ok: false, error: null }
      const failed = outcomes.find((o) => !o.ok && o.error !== null)
      return { ok: failed === undefined, error: failed?.error ?? null }
    },

    async loadEventsWindow(fromIsoDate, toIsoDate) {
      return loadEvents(fromIsoDate, toIsoDate)
    },

    // ── 鉴权 ──────────────────────────────────────────────────────────────

    async refreshSession() {
      // 主动重取一次。**失败也不抛**：失败会以 `failed` 落在快照里，
      // 界面据此显示「无法确认登录状态 + 重试」，而不是被一个拒绝打断。
      await loadSession()
    },

    async register(body) {
      return changeSession('注册', async () => (await source.register(body)).user)
    },

    async login(body) {
      return changeSession('登录', async () => (await source.login(body)).user)
    },

    async logout() {
      try {
        await source.logout()
        client.dismissWriteError(AUTH_ERROR_ID)
        return true
      } catch (cause) {
        pushWriteError(
          AUTH_ERROR_ID,
          new Error(`已从本机退出，服务端登出失败：${messageOf(cause)}`),
        )
        return false
      } finally {
        // 服务端失败也清本次本地会话和内存数据，停止轮询；不靠刷新确认登出。
        adoptSession(null)
      }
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

    /**
     * 取源记录的**完整一行**。
     *
     * **为什么还要这个**：`EventOccurrence` 里既没有 `updatedAt`，也**没有源记录的首发时刻**。
     * 而编辑重复日程时，「起始日期」（`DTSTART`）与「这是第几次发生」都只能从源记录算 ——
     * 算不出来时界面如实说明，**不拿这一次的日期冒充系列起点**。
     *
     * 取不到时返回 `null`（并记一条写失败，界面能看到原因），**不编一行出来**。
     */
    async loadSourceEvent(sourceEventId) {
      const cached = sourceRows.get(sourceEventId)
      if (cached !== undefined) return cached
      try {
        const response = await source.getEvent(sourceEventId)
        rememberRow(response.event)
        return response.event
      } catch (cause) {
        pushWriteError(sourceEventId, cause)
        emit()
        return null
      }
    },

    async loadSourceTask(id) {
      const generation = sessionGeneration
      const response = await source.listTasks({ status: 'all' })
      if (generation !== sessionGeneration) throw new DOMException('会话已变化', 'AbortError')
      const row = response.tasks.find((item) => item.id === id)
      return row ? taskRowSchema.parse(row) : null
    },

    async loadSourceGoal(id) {
      const generation = sessionGeneration
      const response = await source.listGoals()
      if (generation !== sessionGeneration) throw new DOMException('会话已变化', 'AbortError')
      const row = response.goals.find((item) => item.id === id)
      return row ? goalRowSchema.parse(row) : null
    },

    // ── 日程 ──────────────────────────────────────────────────────────────

    async createEvent(body) {
      /**
       * **这条新记录该落进哪一个窗口** —— 只认一个。
       *
       * ## 它修的是什么（⚠️ 以及**不是**什么）
       *
       * 原来这里写回时是 `for (const [key, list] of eventWindows)` ——
       * **遍历所有窗口、把同一条追加进每一个**，而乐观行只加进了一个窗口
       * （还只是 `keys()[0]`，随便挑的第一个）。这确实是个 bug：**白做 N 倍的工作**，
       * 而且窗口一多，"哪一份是最新的"就说不清了。
       *
       * ## 它与「建一条日程出现两条」的关系：**存疑，未证实**
       *
       * 用户 2026-09-17 报「建一个日程莫名其妙会出现两个一样的」，
       * 且确认「**刷新后没了**」（= 多的那条不在数据库里）。
       *
       * 我先把上面那段"遍历所有窗口"当成了根因，并做了变异验证 ——
       * **把这段临时改回旧写法，测试全绿，一条都没红**。据此我当时判定
       * 「它不是原因」，理由是合并会按 `occurrence.id` 去重、所以看不出来。
       *
       * ⚠️ **但改完这一处之后，用户实测"看上去已经没问题了"。**
       * 也就是说：**症状消失了**，而我的推理说它不该有影响 ——
       * 两者矛盾，**说明我那句"去重所以看不出来"漏了什么，但我没能找出漏在哪**。
       *
       * 所以现在的口径是：**这一处是真 bug（已修），但它与那个症状的因果未证实。**
       * 那个 bug 是偶发的，一次不复现不等于修好。**下次谁再遇到，从这里接着查。**
       *
       * 待查方向（都还只是方向）：
       *   - 那两条**刷新后还在** → 数据库里真有两条（重复提交 / 服务端）
       *   - 那两条**刷新后消失** → 客户端的临时行（`temp-…`）与服务端那条并存
       *     （两条 id 不同，按 id 去重挡不住）
       *   - 或者：**乐观对象与服务端记录的某个字段口径不一致**，导致它落进
       *     今天页的另一个桶（`isAllDay` 决定进「全天」还是时间轴）——
       *     已读过 `domain/events.ts`，两个筛选函数严格互补，所以这需要
       *     是"两条不同的记录"才成立，不是一条被画两次
       *
       * ## 为什么现在只挑一个窗口
       *
       * 覆盖它的窗口里**最窄**的那个（最具体，通常是当天窗口）；没有窗口覆盖它
       * （新建到了当前视野之外）就退回第一个窗口 —— **不能什么都不加**，
       * 否则用户刚建的东西在界面上完全看不见（这一步是测试逼出来的：
       * 一条"准备时段在父课开始前 1 小时"的用例正好落在窗口外）。
       * 一个窗口都没有时用 `'__optimistic__'`（保留原来的兜底键）。
       *
       * ISO 串里没有下划线，按 `_` 切是安全的。
       */
      function windowKeyFor(instant: string): string {
        const keys = [...eventWindows.keys()]
        const fallback = keys[0] ?? '__optimistic__'
        const at = Date.parse(instant)
        if (Number.isNaN(at)) return fallback

        let best: string | null = null
        let bestSpan = Number.POSITIVE_INFINITY
        for (const key of keys) {
          const [from, to] = key.split('_')
          if (from === undefined || to === undefined) continue
          const start = Date.parse(from)
          const end = Date.parse(to)
          if (Number.isNaN(start) || Number.isNaN(end)) continue
          // 左闭右开，与区间查询的口径一致
          if (at < start || at >= end) continue
          const span = end - start
          if (span < bestSpan) {
            bestSpan = span
            best = key
          }
        }
        return best ?? fallback
      }

      const before = snapshotWindows()
      const tempId = `temp-${String(Date.now())}`
      const hasTime = body.startAt !== undefined && body.startAt !== null
      const optimistic: EventOccurrence | null =
        hasTime && body.durationMin !== undefined
          ? {
              id: tempId,
              sourceEventId: tempId,
              recurrenceAt: body.startAt as string,
              exceptionId: null,
              title: body.title,
              description: body.description ?? null,
              location: body.location ?? null,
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
              forOccurrenceAt: body.forOccurrenceAt ?? null,
              // 刚建出来的日程不可能是取消态（取消是"对某一次发生"的动作）
              cancelled: false,
            }
          : null

      /**
       * 只往**这一个**窗口里放 —— 为什么不遍历所有窗口，见上面 `windowKeyFor` 的注释
       * （那正是「建一条出现两条」的根因）。
       */
      const targetKey = hasTime ? windowKeyFor(body.startAt as string) : null

      const result = await withOptimistic(
        tempId,
        () => {
          if (optimistic === null || targetKey === null) return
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
      // 先把临时行从所有窗口里清掉（它只可能在 targetKey 里，多清一遍无害），
      // 再把正式记录**只放进 targetKey 这一个窗口** —— 见 `windowKeyFor` 的注释。
      for (const [key, list] of eventWindows) {
        eventWindows.set(
          key,
          list.filter((occ) => occ.id !== tempId),
        )
      }
      if (replacement !== null && targetKey !== null) {
        eventWindows.set(targetKey, [...(eventWindows.get(targetKey) ?? []), replacement])
      }
      // 新系列的源记录只代表首发，后续发生必须从数据源的权威展开结果读取。
      if (result.value.event.rrule !== null) await reloadWindows()
      // 新建没进视野时也刷新一次，保证用户能看到它。
      // 两种情况：算不出发生时刻（无时间），或者根本没有可用的窗口可供它落脚。
      if (replacement === null || targetKey === null) void client.refreshAll()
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
          applyToOccurrence(id, (occ) =>
            target.rrule !== null && occ.exceptionId !== null
              ? occ
              : {
                  ...occ,
                  ...(body.type === undefined ? {} : { type: body.type }),
                  ...(body.title === undefined ? {} : { title: body.title }),
                  ...(body.description === undefined ? {} : { description: body.description }),
                  ...(body.location === undefined ? {} : { location: body.location }),
                  ...(body.isAllDay === undefined ? {} : { isAllDay: body.isAllDay }),
                  ...(body.isImportant === undefined ? {} : { isImportant: body.isImportant }),
                  // 系列起点不是每次发生的时刻；展开交给数据源，不能把首日复制到全部发生。
                  ...(target.rrule !== null || body.startAt === undefined || body.startAt === null
                    ? {}
                    : { startAt: body.startAt }),
                  ...(body.durationMin === undefined || body.durationMin === null
                    ? {}
                    : { durationMin: body.durationMin }),
                },
          )
        },
        () => attempt(clientUpdatedAt),
        () => restoreWindows(before),
        'event',
        `修改日程「${target.title}」`,
        (serverVersion) => () => {
          if (serverVersion === null) return
          sourceVersions.set(id, serverVersion)
          void client.updateEvent(id, body)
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
            sourceVersions.set(id, server.updatedAt)
            void client.updateEvent(id, body)
          },
        })
        emit()
        return false
      }
      if (outcome.event !== null) rememberRow(outcome.event)
      // 源记录不能顶替展开产物。重取所有窗口，移除旧发生并保留例外行的独立字段。
      await reloadWindows()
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
      sourceRows.delete(target.sourceEventId)
      return true
    },

    // ── 单次修改（例外行）──────────────────────────────────────────────────

    async patchOccurrence(sourceEventId, body) {
      const occurrenceKey = `${sourceEventId}@${body.recurrenceAt}`
      const target = findOccurrence(occurrenceKey) ?? findOccurrence(sourceEventId)
      if (target === null) {
        pushWriteError(sourceEventId, new Error('这条日程已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      // 规则 1：基线必须是本地持有的**权威**版本（这里是**源记录**的版本，
      // 因为例外行挂在系列上 —— 见 `occurrencePatchRequestSchema`）。
      // 拿不到就停下来问，不拿本地时间凑一个。
      const clientUpdatedAt = await client.loadSourceVersion(sourceEventId)
      if (clientUpdatedAt === null) {
        pushWriteError(sourceEventId, new Error('无法确认这条日程的版本，请刷新后再试'))
        emit()
        return false
      }

      const before = snapshotWindows()
      const attempt = (baseVersion: string) =>
        source.patchOccurrence(sourceEventId, { ...body, clientUpdatedAt: baseVersion })

      const result = await withOptimistic(
        occurrenceKey,
        () => {
          if (body.cancelled === true) {
            // 「这一次不上了」：那一次立刻从界面上消失（规则本身不动）
            for (const [key, list] of eventWindows) {
              eventWindows.set(
                key,
                list.filter((occ) => occ.id !== occurrenceKey),
              )
            }
            return
          }
          applyToOccurrence(occurrenceKey, (occ) => ({
            ...occ,
            ...(body.title === undefined ? {} : { title: body.title }),
            ...(body.description === undefined ? {} : { description: body.description }),
            // `null` 是「清空」，也要落进乐观更新（与 `updateEvent` 同一条理由）
            ...(body.location === undefined ? {} : { location: body.location }),
            ...(body.isAllDay === undefined ? {} : { isAllDay: body.isAllDay }),
            ...(body.isImportant === undefined ? {} : { isImportant: body.isImportant }),
            ...(body.startAt === undefined || body.startAt === null
              ? {}
              : { startAt: body.startAt }),
            ...(body.durationMin === undefined || body.durationMin === null
              ? {}
              : { durationMin: body.durationMin }),
            // ⚠️ `exceptionId` **不在这里乐观写** —— 那条例外行的 id 只有服务端知道，
            // 编一个临时 id 会让「撤销单次修改」这个按钮在数据落地前就冒出来。
            // 成功之后靠 `reloadWindows()` 拿服务端的权威结果。
          }))
        },
        () => attempt(clientUpdatedAt),
        () => restoreWindows(before),
        'event',
        `修改「${target.title}」的这一次`,
        (serverVersion) => () => {
          if (serverVersion === null) return
          void (async () => {
            await source.patchOccurrence(sourceEventId, { ...body, clientUpdatedAt: serverVersion })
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
          label: `修改「${target.title}」的这一次`,
          detail: {
            server,
            clientUpdatedAt: outcome.conflict.client,
            fields: outcome.conflict.fields,
          },
          retry: () => {
            void (async () => {
              await source.patchOccurrence(sourceEventId, {
                ...body,
                clientUpdatedAt: server.updatedAt,
              })
              await client.refreshAll()
            })()
          },
        })
        emit()
        return false
      }

      sourceRows.delete(sourceEventId)
      // 例外行改变了展开结果（取消的那一次要消失、挪走的换时刻、`exceptionId` 变了），
      // 所以重取窗口而不是自己推算
      await reloadWindows()
      emit()
      return true
    },

    async deleteOccurrence(sourceEventId, recurrenceAt) {
      // 规则 1：基线同样是源记录的版本
      const clientUpdatedAt = await client.loadSourceVersion(sourceEventId)
      if (clientUpdatedAt === null) {
        pushWriteError(sourceEventId, new Error('无法确认这条日程的版本，请刷新后再试'))
        emit()
        return false
      }

      const target = findOccurrence(sourceEventId)
      const before = snapshotWindows()
      const result = await withOptimistic(
        target?.id ?? sourceEventId,
        () => {
          /*
           * **不做乐观更新**：撤销之后这一次要回到**系列的值**（标题、地点、时刻都是），
           * 而本地只有那条例外行的值、没有系列的权威字段。猜一份「系列应该长什么样」
           * 就是造数据 —— 所以这里什么都不动，成功后重取窗口。
           * 代价是这一下没有立刻的视觉反馈（按钮进入提交中），这是如实说明的取舍。
           */
        },
        () => source.deleteOccurrence(sourceEventId, { recurrenceAt, clientUpdatedAt }),
        () => restoreWindows(before),
        'event',
        `撤销「${target?.title ?? '这一次'}」的单次修改`,
        (serverVersion) => () => {
          if (serverVersion === null) return
          void source
            .deleteOccurrence(sourceEventId, { recurrenceAt, clientUpdatedAt: serverVersion })
            .then(() => client.refreshAll())
        },
        clientUpdatedAt,
      )

      if (result.value === null) return false
      const outcome = result.value
      if (outcome.kind === 'conflict') {
        restoreWindows(before)
        const server = outcome.conflict.server
        conflicts.push({
          entity: 'event',
          label: `撤销「${target?.title ?? '这一次'}」的单次修改`,
          detail: {
            server,
            clientUpdatedAt: outcome.conflict.client,
            fields: outcome.conflict.fields,
          },
          retry: () => {
            void source
              .deleteOccurrence(sourceEventId, { recurrenceAt, clientUpdatedAt: server.updatedAt })
              .then(() => client.refreshAll())
          },
        })
        emit()
        return false
      }

      sourceRows.delete(sourceEventId)
      await reloadWindows()
      emit()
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
        location: body.location ?? null,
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
        (serverVersion) => () => {
          if (serverVersion === null) return
          // 用户选了覆盖，才采用冲突响应里的权威基线；仍走正常的失败回滚路径。
          setTasks(
            readTasks().map((task) =>
              task.id === id ? { ...task, updatedAt: serverVersion } : task,
            ),
          )
          void client.updateTask(id, body)
        },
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
      const tempId = `temp-${crypto.randomUUID()}`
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
        () => setGoals([...readGoals(), optimistic]),
        () => writeGoal(() => source.createGoal(body)),
        () => setGoals(readGoals().filter((goal) => goal.id !== tempId)),
        'goal',
        `新建目标「${body.title}」`,
        () => () => void client.refreshAll(),
        null,
      )
      if (result.value === null) return false
      const saved = result.value.goal
      setGoals(readGoals().map((goal) => (goal.id === tempId ? saved : goal)))
      emit()
      return true
    },

    async updateGoal(id, body, clientUpdatedAt) {
      if (pendingIds.has(id)) return false
      const before = readGoals()
      const target = before.find((g) => g.id === id)
      if (target === undefined) {
        pushWriteError(id, new Error('这个目标已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      const version = clientUpdatedAt ?? target.updatedAt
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
        () => writeGoal(() => source.updateGoal(id, { ...body, clientUpdatedAt: version })),
        () => restoreGoal(target, before.indexOf(target)),
        'goal',
        `修改目标「${target.title}」`,
        (serverVersion) => () =>
          void retryGoalChange(id, serverVersion, (latest) => client.updateGoal(id, body, latest)),
        version,
      )
      if (result.value === null) return false
      const saved = result.value.goal
      setGoals(readGoals().map((g) => (g.id === id ? saved : g)))
      emit()
      return true
    },

    async deleteGoal(id, clientUpdatedAt) {
      if (pendingIds.has(id)) return false
      const before = readGoals()
      const target = before.find((g) => g.id === id)
      if (target === undefined) {
        pushWriteError(id, new Error('这个目标已不在当前列表里，请刷新后重试'))
        emit()
        return false
      }
      const version = clientUpdatedAt ?? target.updatedAt
      const result = await withOptimistic(
        id,
        () => setGoals(before.filter((g) => g.id !== id)),
        () => writeGoal(() => source.deleteGoal(id, version)),
        () => restoreGoal(target, before.indexOf(target)),
        'goal',
        `删除目标「${target.title}」`,
        (serverVersion) => () =>
          void retryGoalChange(id, serverVersion, (latest) => client.deleteGoal(id, latest)),
        version,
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
      /*
       * ⚠️ **待办也必须一起重取**：一次同步会同时写两样东西 ——
       * 教务的课表/考试（日程）**与 eLearning 的作业（待办）**。
       * 只刷日程的话，待办要等整页刷新才出现；实测踩到：同步明明成功、
       * 待办页却一条都没有，看起来像「抓取挂了」。
       */
      const { from, to } = defaultWindow(clock.businessDate(new Date()))
      await Promise.all([loadSync(), loadEvents(from, to), loadTasks(), loadSemester()])
      emit()
    },

    // ── 凭据（复旦教务）───────────────────────────────────────────────────

    /**
     * 录入 / 更换凭据。
     *
     * 与三个鉴权变更（`changeSession`）同一骨架：**没有乐观更新、没有冲突队列**，
     * 失败返回 `false` 并把原因放进 `writeErrors`。「凭据不是一条记录」——
     * 它没有版本基线，也没有「两边都改了」这回事（服务端就是 upsert 覆盖）。
     */
    async saveFudanCredential(body) {
      try {
        const response = await source.putFudanCredential(body)
        credentialState = {
          kind: 'ready',
          data: response.credential,
          cachedAt: new Date().toISOString(),
          error: null,
        }
        emit()
        return true
      } catch (cause) {
        // 状态**原封不动**：失败不许把「已录入」说成「未录入」（那是把服务端
        // 故障讲成用户没配过），也不许假装成功。
        pushWriteError(CREDENTIAL_ERROR_ID, new Error(`保存凭据失败：${messageOf(cause)}`))
        emit()
        return false
      }
    },

    /**
     * 删除凭据。
     *
     * 成功后本地直接落成「没配过」：这不是造数据，而是**删除成功这件事的直接
     * 推论**（契约里「没配过」就是 `configured: false` + `updatedAt: null`，
     * 与服务端 `toStatus(undefined)` 逐字一致）。删除的响应体只有 `{ ok: true }`，
     * 服务端**刻意**不回一份「删除后的状态」—— 所以要么由这一次删除推出来，
     * 要么再发一次 GET；这里选前者，少一次可能失败的往返。
     */
    async deleteFudanCredential() {
      try {
        await source.deleteFudanCredential()
        credentialState = {
          kind: 'ready',
          data: { kind: 'fudan', configured: false, updatedAt: null },
          cachedAt: new Date().toISOString(),
          error: null,
        }
        emit()
        return true
      } catch (cause) {
        pushWriteError(CREDENTIAL_ERROR_ID, new Error(`删除凭据失败：${messageOf(cause)}`))
        emit()
        return false
      }
    },

    // ── 冲突与错误的处理 ──────────────────────────────────────────────────

    dismissConflict(index) {
      const [conflict] = conflicts.splice(index, 1)
      emit()
      if (conflict === undefined) return
      if (conflict.entity === 'event') {
        sourceRows.clear()
        void reloadWindows()
      } else if (conflict.entity === 'goal') void loadGoals()
      else void loadTasks()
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
        anomalies.push(
          `清空本地缓存失败：${cause instanceof Error ? cause.message : String(cause)}`,
        )
      }
      eventWindows.clear()
      windowMeta.clear()
      sourceVersions.clear()
      sourceRows.clear()
      taskState = { kind: 'loading' }
      goalState = { kind: 'loading' }
      markerState = { kind: 'loading' }
      syncState = { kind: 'loading' }
      /**
       * 会话**刻意不重置**：清的是「本地缓存」，不是「登录状态」。
       * 把它一并清掉会让用户在设置页点一下「清空缓存」就被登出 ——
       * 而服务端的会话（Cookie / session 行）根本还在，那是客户端自作主张。
       */
      emit()
    },
  }

  void pendingIds

  return client
}
