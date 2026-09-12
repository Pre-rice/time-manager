import {
  CONTRACT_SCHEMA_VERSION,
  eventResponseSchema,
  eventRowSchema,
  goalResponseSchema,
  goalRowSchema,
  listEventsResponseSchema,
  listGoalsResponseSchema,
  listMarkersResponseSchema,
  listTasksResponseSchema,
  occurrenceId,
  syncStatusResponseSchema,
  taskResponseSchema,
  taskRowSchema,
  triggerSyncResponseSchema,
  type CalendarMarker,
  type CreateEventRequest,
  type CreateGoalRequest,
  type CreateTaskRequest,
  type EventResponse,
  type EventRow,
  type Failure,
  type GoalResponse,
  type GoalRow,
  type JobRun,
  type ListEventsQuery,
  type ListEventsResponse,
  type ListGoalsResponse,
  type ListMarkersQuery,
  type ListMarkersResponse,
  type ListTasksQuery,
  type ListTasksResponse,
  type SyncStatusResponse,
  type TaskResponse,
  type TaskRow,
  type TriggerSyncResponse,
  type UpdateEventRequest,
  type UpdateGoalRequest,
  type UpdateTaskRequest,
} from '@tm/shared/contracts'
import type { Clock } from '../../domain/time.js'
import { expandOccurrences } from '@tm/shared/recurrence'
import type {
  CallOptions,
  ConflictDetail,
  DataSource,
  EventMutationResult,
} from '../types.js'
import { ApiRequestError } from '../http/errors.js'
import { buildFixture, fakeUuid, type FixtureEvent } from './fixtures.js'

/**
 * 假数据源 —— 与真接口实现**同一个 `DataSource` 接口**。
 *
 * 三条设计规则（这不是随手写的 stub）：
 *
 *   1. **所有返回值都过一遍契约校验**（`...schema.parse(...)`）。假数据自己就
 *      不可能「偷偷不像契约」——它一旦漂移，界面立刻报 `ContractViolationError`，
 *      和真接口的行为一致。
 *   2. **它遵守与真服务端相同的规则**：乐观更新的冲突检测、软删除、
 *      「用户改过就不覆盖」的标记、唯一性。这样界面上的乐观更新逻辑
 *      在假数据上就已经被真实检验过，而不是等接真接口才发现。
 *   3. **它如实暴露自身的局限**（见下面的 `MOCK_LIMITATIONS`），不假装完整。
 *   4. **重复日程走真实的展开实现**（`@tm/shared/recurrence`，与服务端、移动端
 *      同一份）。**绝不自己写一份「大致能用」的展开** —— 那就成了第二份实现，
 *      而两份必然漂移。顺带的好处：这个库在浏览器里的行为因此被真实验证。
 */

/**
 * 假数据源的已知局限。**界面必须把它显示出来**（见 `MockDataBanner`），
 * 不允许让人以为看到的是完整行为。
 *
 * ⚠️ 这里原来还写着「重复日程只显示第一条」—— 已经**不成立**了：
 * `listEvents` 现在用 `@tm/shared/recurrence` 做真实展开。
 * 文案与行为不一致本身就是一种撒谎，所以要跟着改。
 */
export const MOCK_LIMITATIONS = [
  '这是演示数据，不是从复旦教务抓来的。',
  '数据只存在内存里，刷新页面后恢复初始状态。',
] as const

/**
 * 假数据源工厂。
 *
 * 与真接口实现同一个 `DataSource` 接口，所以切换只发生在 `data/source.ts`
 * 一处，组件里没有 `if (mock)`。
 */
export function createMockApiClient(clock: Clock): DataSource {
  return new MockApiClient(clock)
}

export class MockApiClient implements DataSource {
  private events: FixtureEvent[]
  private tasks: TaskRow[]
  private goals: GoalRow[]
  private readonly markers: CalendarMarker[]
  private jobRun: JobRun
  private readonly failures: Failure[]
  private readonly deleted = new Set<string>()
  private nextId = 1000
  /** 逻辑时钟：每次写入递增 1 秒，好让冲突检测有真实的「服务端版本更新」可言 */
  private logicalNowMs = new Date('2026-09-12T21:00:00.000Z').getTime()

  constructor(private readonly clock: Clock) {
    const today = clock.businessDate(new Date())
    const fixture = buildFixture(clock, today)
    this.events = fixture.events
    this.tasks = fixture.tasks
    this.goals = fixture.goals
    this.markers = fixture.markers
    this.jobRun = fixture.jobRun
    this.failures = fixture.failures
  }

  /** 模拟网络延迟，好让加载态、骨架屏、乐观更新都能被真实看到 */
  private async tick(options?: CallOptions): Promise<void> {
    if (options?.signal?.aborted) {
      throw new DOMException('请求已取消', 'AbortError')
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
    if (options?.signal?.aborted) {
      throw new DOMException('请求已取消', 'AbortError')
    }
  }

  private stamp(): string {
    this.logicalNowMs += 1000
    return new Date(this.logicalNowMs).toISOString()
  }

  private id(): string {
    return fakeUuid(this.nextId++)
  }

  private notFound(what: string): ApiRequestError {
    // 与服务端一致：不区分「不存在」与「无权访问」
    return new ApiRequestError(`${what}不存在`, { status: 404, code: 'not_found' })
  }

  /**
   * 源记录 → `EventRow`，**并过一遍契约校验**。
   *
   * 用 `parse` 而不是 `as` 断言：断言会让不合契约的假数据悄悄流到界面上，
   * 而假数据的价值恰恰在于「让界面提前经历与真接口一样严格的校验」。
   * 校验失败会抛出，错误信息里直接指出是哪个字段 —— 那是 fixture 写错了。
   */
  private toEventRow(row: FixtureEvent): EventRow {
    return eventRowSchema.parse(row)
  }

  /**
   * 源记录是否与窗口**相交**（不是「起点落在窗口内」）。
   *
   * 非重复日程走这里；重复日程交给 `expandOccurrences` —— 它内部会
   * 「向前补窗」以覆盖「起点在窗口前、结束在窗口内」的那一次发生，
   * 比这里的时间比较更完整（见 `@tm/shared/recurrence` 的说明）。
   */
  private overlaps(row: FixtureEvent, from: Date, to: Date): boolean {
    if (row.startAt === null || row.durationMin === null) return false
    const start = new Date(row.startAt)
    const end = new Date(start.getTime() + row.durationMin * 60_000)
    return start.getTime() < to.getTime() && end.getTime() > from.getTime()
  }

  // ── 读 ───────────────────────────────────────────────────────────────────

  async listEvents(query: ListEventsQuery, options?: CallOptions): Promise<ListEventsResponse> {
    await this.tick(options)
    const from = new Date(query.from)
    const to = new Date(query.to)

    const instances: ListEventsResponse['instances'] = []

    for (const row of this.events) {
      if (this.deleted.has(row.id)) continue
      const base = this.toEventRow(row)
      const startAt = base.startAt
      const durationMin = base.durationMin
      if (startAt === null || durationMin === null) continue

      /**
       * ⚠️ **重复日程要走真实的展开引擎**，不是「只显示第一条」。
       *
       * 初版这里对 `rrule` 非空的行只发一条（并把 `rrule` 置空，注释写着
       * 「假数据没有真展开，如实置空」）。后果实测可见：
       * **日历页里课程每周只出现一次**，而演示数据里有 5 门每周重复的课 ——
       * 整个月视图看起来几乎全空。
       *
       * 现在直接用 `@tm/shared/recurrence`，也就是服务端与移动端用的**同一份**
       * 展开实现。好处有两个：界面看到的是真实的重复展开结果（跨月、EXDATE 都对），
       * 而这个库在浏览器里的行为也就顺带被验证了。
       *
       * `expandOccurrences` 在规则非法时**抛错**（铁律：不静默降级）。
       * 演示数据里的规则都是我们自己写的，真抛了就说明数据写错了 ——
       * 让它炸出来，比悄悄少显示几条好。
       */
      const occurrences =
        base.rrule === null
          ? this.overlaps(row, from, to)
            ? [{ startAt: new Date(startAt), durationMin }]
            : []
          : expandOccurrences(
              { id: base.id, startAt, durationMin, rrule: base.rrule, tzid: base.tzid },
              { start: from, end: to },
            )

      for (const occ of occurrences) {
        const occIso = occ.startAt.toISOString()
        instances.push({
          id: occurrenceId(base.id, occIso),
          sourceEventId: base.id,
          title: base.title,
          description: base.description,
          type: base.type,
          isAllDay: base.isAllDay,
          isImportant: base.isImportant,
          startAt: occIso,
          durationMin: occ.durationMin,
          tzid: base.tzid,
          rrule: base.rrule,
          source: base.source,
          userModified: base.userModified,
          missingFromSource: base.missingFromSource,
          parentEventId: base.parentEventId,
          parentTaskId: base.parentTaskId,
        })
      }
    }

    instances.sort((a, b) => a.startAt.localeCompare(b.startAt))

    return listEventsResponseSchema.parse({
      instances,
      tzid: this.clock.tzid,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async getEvent(id: string, options?: CallOptions): Promise<EventResponse> {
    await this.tick(options)
    const row = this.events.find((e) => e.id === id)
    if (row === undefined || this.deleted.has(id)) throw this.notFound('这条日程')
    return eventResponseSchema.parse({ event: this.toEventRow(row) })
  }

  async listTasks(query: ListTasksQuery, options?: CallOptions): Promise<ListTasksResponse> {
    await this.tick(options)
    const visible = this.tasks.filter((t) => {
      if (query.status === 'all') return true
      if (query.status === 'open') return t.status === 'todo' || t.status === 'in_progress'
      return t.status === query.status
    })
    return listTasksResponseSchema.parse({
      tasks: visible,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async listGoals(options?: CallOptions): Promise<ListGoalsResponse> {
    await this.tick(options)
    return listGoalsResponseSchema.parse({
      goals: this.goals,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async listMarkers(
    query: ListMarkersQuery,
    options?: CallOptions,
  ): Promise<ListMarkersResponse> {
    await this.tick(options)
    const year = query.year ?? Number(this.clock.businessDate(new Date()).slice(0, 4))
    return listMarkersResponseSchema.parse({
      markers: this.markers.filter((m) => m.date.startsWith(`${String(year)}-`)),
      year,
      presetVersion: 'demo-1',
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async syncStatus(options?: CallOptions): Promise<SyncStatusResponse> {
    await this.tick(options)
    return syncStatusResponseSchema.parse({
      lastRun: this.jobRun,
      failures: this.failures,
      running: this.jobRun.status === 'running',
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  // ── 写 ───────────────────────────────────────────────────────────────────

  async createEvent(body: CreateEventRequest, options?: CallOptions): Promise<EventResponse> {
    await this.tick(options)
    const now = this.stamp()

    // 与数据库 CHECK 约束同源的校验。**在假数据上也照做**，
    // 否则界面会养成「提交非法数据也能过」的习惯，接真接口时才炸。
    const type = body.type ?? 'event'
    const parentEventId = body.parentEventId ?? null
    const parentTaskId = body.parentTaskId ?? null
    const rrule = body.rrule ?? null

    if (type === 'preparation') {
      if ((parentEventId === null) === (parentTaskId === null)) {
        throw new ApiRequestError('准备时段必须且只能有一个父（日程或待办）', {
          status: 400,
          code: 'validation_failed',
        })
      }
      if (rrule !== null) {
        throw new ApiRequestError('准备时段本身不重复，不能带重复规则', {
          status: 400,
          code: 'validation_failed',
        })
      }
    } else if (parentEventId !== null || parentTaskId !== null) {
      throw new ApiRequestError('只有准备时段可以挂父日程 / 父待办', {
        status: 400,
        code: 'validation_failed',
      })
    }

    const startAt = body.startAt ?? null
    const durationMin = body.durationMin ?? null
    assertTimePair(startAt, durationMin)

    const row: FixtureEvent = {
      id: this.id(),
      type,
      title: body.title,
      description: body.description ?? null,
      isAllDay: body.isAllDay ?? false,
      isImportant: body.isImportant ?? false,
      startAt,
      durationMin,
      // 时区缺省由服务端补业务时区 —— 假数据源与真服务端同一条规则
      tzid: body.tzid ?? this.clock.tzid,
      rrule,
      source: 'manual',
      externalId: null,
      userModified: false,
      missingFromSource: false,
      parentEventId,
      parentTaskId,
      createdAt: now,
      updatedAt: now,
    }
    this.events = [...this.events, row]
    return eventResponseSchema.parse({ event: this.toEventRow(row) })
  }

  async updateEvent(
    id: string,
    body: UpdateEventRequest,
    options?: CallOptions,
  ): Promise<EventMutationResult> {
    await this.tick(options)
    const index = this.events.findIndex((e) => e.id === id)
    const current = index >= 0 ? this.events[index] : undefined
    if (current === undefined || this.deleted.has(id)) throw this.notFound('这条日程')

    // ── 冲突检测：与真服务端同一条规则 ────────────────────────────────────
    // 服务端版本比客户端提交的基线**新** → 返回冲突，**不静默覆盖**。
    if (new Date(current.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      const conflict: ConflictDetail = {
        ok: false,
        server: this.toEventRow(current),
        client: body.clientUpdatedAt,
        fields: diffFields(current, body),
      }
      return { kind: 'conflict', conflict }
    }

    // 先算合并后的时间对，**在写入之前**校验 —— 不先写坏再回滚。
    // 这条规则与数据库的 `ck_events_time_pair` 同源，假数据上也照做，
    // 否则界面会养成「提交非法数据也能过」的习惯，接真接口时才炸。
    const nextStartAt = body.startAt === undefined ? current.startAt : body.startAt
    const nextDurationMin = body.durationMin === undefined ? current.durationMin : body.durationMin
    assertTimePair(nextStartAt, nextDurationMin)

    const merged: FixtureEvent = {
      id: current.id,
      type: current.type,
      title: body.title ?? current.title,
      description: body.description === undefined ? current.description : body.description,
      isAllDay: body.isAllDay ?? current.isAllDay,
      isImportant: body.isImportant ?? current.isImportant,
      startAt: nextStartAt,
      durationMin: nextDurationMin,
      tzid: body.tzid ?? current.tzid,
      rrule: body.rrule === undefined ? current.rrule : body.rrule,
      source: current.source,
      externalId: current.externalId,
      userModified: true,
      missingFromSource: current.missingFromSource,
      parentEventId: current.parentEventId,
      parentTaskId: current.parentTaskId,
      createdAt: current.createdAt,
      updatedAt: this.stamp(),
    }

    this.events = this.events.map((e, i) => (i === index ? merged : e))
    return { kind: 'ok', event: this.toEventRow(merged) }
  }

  async deleteEvent(
    id: string,
    clientUpdatedAt: string,
    options?: CallOptions,
  ): Promise<EventMutationResult> {
    await this.tick(options)
    const current = this.events.find((e) => e.id === id)
    if (current === undefined || this.deleted.has(id)) throw this.notFound('这条日程')

    if (new Date(current.updatedAt).getTime() > new Date(clientUpdatedAt).getTime()) {
      return {
        kind: 'conflict',
        conflict: { ok: false, server: this.toEventRow(current), client: clientUpdatedAt, fields: [] },
      }
    }

    // 软删除（与真服务端一致），并级联隐藏它的准备时段
    this.deleted.add(id)
    for (const child of this.events) {
      if (child.parentEventId === id) this.deleted.add(child.id)
    }
    return { kind: 'ok', event: null }
  }
  async createTask(body: CreateTaskRequest, options?: CallOptions): Promise<TaskResponse> {
    await this.tick(options)
    const now = this.stamp()
    const row: TaskRow = {
      id: this.id(),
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
    this.tasks = [...this.tasks, row]
    return taskResponseSchema.parse({ task: row })
  }

  async updateTask(
    id: string,
    body: UpdateTaskRequest,
    options?: CallOptions,
  ): Promise<TaskResponse> {
    await this.tick(options)
    const current = this.tasks.find((t) => t.id === id)
    if (current === undefined) throw this.notFound('这条待办')

    if (new Date(current.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      throw new ApiRequestError('这条待办已在别处被修改', {
        status: 409,
        code: 'conflict',
        details: { server: current, clientUpdatedAt: body.clientUpdatedAt },
      })
    }

    const merged: TaskRow = {
      ...current,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.deadline === undefined ? {} : { deadline: body.deadline }),
      ...(body.isImportant === undefined ? {} : { isImportant: body.isImportant }),
      ...(body.status === undefined ? {} : { status: body.status }),
      userModified: true,
      updatedAt: this.stamp(),
    }
    // 过一遍契约校验再落库：假数据自己就不可能「偷偷不像契约」。
    // 用校验而不是 `as` 断言 —— 断言会让不合契约的数据悄悄流到界面上。
    const validated = taskRowSchema.parse(merged)
    this.tasks = this.tasks.map((t) => (t.id === id ? validated : t))
    return taskResponseSchema.parse({ task: validated })
  }

  async deleteTask(id: string, _clientUpdatedAt: string, options?: CallOptions): Promise<void> {
    await this.tick(options)
    if (!this.tasks.some((t) => t.id === id)) throw this.notFound('这条待办')
    this.tasks = this.tasks.filter((t) => t.id !== id)
  }

  async createGoal(body: CreateGoalRequest, options?: CallOptions): Promise<GoalResponse> {
    await this.tick(options)
    const now = this.stamp()
    const row: GoalRow = {
      id: this.id(),
      title: body.title,
      description: body.description ?? null,
      targetValue: body.targetValue ?? null,
      currentValue: body.currentValue ?? 0,
      unit: body.unit ?? null,
      createdAt: now,
      updatedAt: now,
    }
    this.goals = [...this.goals, row]
    return goalResponseSchema.parse({ goal: row })
  }

  async updateGoal(
    id: string,
    body: UpdateGoalRequest,
    options?: CallOptions,
  ): Promise<GoalResponse> {
    await this.tick(options)
    const current = this.goals.find((g) => g.id === id)
    if (current === undefined) throw this.notFound('这个目标')

    if (new Date(current.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      throw new ApiRequestError('这个目标已在别处被修改', {
        status: 409,
        code: 'conflict',
        details: { server: current, clientUpdatedAt: body.clientUpdatedAt },
      })
    }

    const merged: GoalRow = {
      ...current,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.targetValue === undefined ? {} : { targetValue: body.targetValue }),
      ...(body.currentValue === undefined ? {} : { currentValue: body.currentValue }),
      ...(body.unit === undefined ? {} : { unit: body.unit }),
      updatedAt: this.stamp(),
    }
    const validated = goalRowSchema.parse(merged)
    this.goals = this.goals.map((g) => (g.id === id ? validated : g))
    return goalResponseSchema.parse({ goal: validated })
  }

  async deleteGoal(id: string, _clientUpdatedAt: string, options?: CallOptions): Promise<void> {
    await this.tick(options)
    if (!this.goals.some((g) => g.id === id)) throw this.notFound('这个目标')
    this.goals = this.goals.filter((g) => g.id !== id)
  }

  async triggerSync(options?: CallOptions): Promise<TriggerSyncResponse> {
    await this.tick(options)
    const alreadyRunning = this.jobRun.status === 'running'
    if (!alreadyRunning) {
      this.jobRun = {
        ...this.jobRun,
        status: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        errorSummary: null,
      }
    }
    return triggerSyncResponseSchema.parse({
      jobRunId: this.jobRun.id,
      status: this.jobRun.status,
      alreadyRunning,
    })
  }
}

/**
 * 时间对校验 —— 与数据库的 `ck_events_time_pair` 同源：
 * 有开始时间就必须有正的时长，反之亦然。
 *
 * 抽成函数是为了让创建与修改两条路径**用同一条规则**：
 * 旧项目的问题之一就是同一语义在不同路径上各写一遍、然后慢慢漂移。
 */
function assertTimePair(startAt: string | null, durationMin: number | null): void {
  const bad =
    (startAt === null) !== (durationMin === null) ||
    (durationMin !== null && durationMin <= 0)
  if (!bad) return
  throw new ApiRequestError('开始时间与时长必须同时给出或同时不给出，且时长要大于 0', {
    status: 400,
    code: 'validation_failed',
  })
}

/**
 * 冲突时列出「哪些字段两边不一样」。
 *
 * 只比对客户端**真正提交了**的字段 —— 没提交的字段不算冲突，
 * 否则界面会显示一堆用户根本没改的差异，那是噪音不是信息。
 */
function diffFields(server: FixtureEvent, body: UpdateEventRequest): string[] {
  const fields: string[] = []
  const check = <K extends keyof FixtureEvent>(key: K, submitted: unknown): void => {
    if (submitted === undefined) return
    if (server[key] !== submitted) fields.push(String(key))
  }
  check('title', body.title)
  check('description', body.description)
  check('isAllDay', body.isAllDay)
  check('isImportant', body.isImportant)
  check('startAt', body.startAt)
  check('durationMin', body.durationMin)
  check('rrule', body.rrule)
  return fields
}
