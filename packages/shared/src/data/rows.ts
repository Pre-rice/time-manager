import {
  eventRowSchema,
  goalRowSchema,
  taskRowSchema,
  type CalendarMarker,
  type EventOccurrence,
  type EventRow,
} from '../contracts/index.js'

/**
 * 缓存里的**逐行校验** —— 三端共用这一份。
 *
 * ## 为什么需要逐行校验，而不是 `z.array(schema)` 一句了事
 *
 * 差别在**失败时的处置**：`z.array(...)` 只告诉你「整份不合格」，
 * 而这里要能定位「哪一行不合格」。当前两端的策略是**只要有一行不合格就整份丢弃**
 * （「部分可用」是陷阱：悄悄丢掉一行，用户会以为那条日程被删了），
 * 但定位信息要留给排查用。
 *
 * 为什么不像任务/目标那样直接用 `zod` 的 schema 做校验、而要手写几个字段的判断：
 *
 * | 类型 | 校验方式 | 理由 |
 * |---|---|---|
 * | `TaskRow` / `GoalRow` | **直接过契约的 zod schema** | 它们就是表行，形状稳定 |
 * | `CalendarMarker` | **只手写几个必需字段** | 同上，但字段少，不值得引完整 schema |
 * | `EventOccurrence` | **只手写必需字段** | 它是**展开产物**，字段集合将来可能扩展；<br>钉死全部字段会让「服务端加一个可选字段」把整份缓存判废 |
 *
 * 最后一条是刻意的：**校验强度要匹配「变了会不会让人读错」**，
 * 而不是「能不能百分之百复现服务端」。
 */

/** 任务行。不合格返回 `null` */
export function parseTaskRow(raw: unknown): ReturnType<typeof taskRowSchema.parse> | null {
  const parsed = taskRowSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** 目标行。不合格返回 `null` */
export function parseGoalRow(raw: unknown): ReturnType<typeof goalRowSchema.parse> | null {
  const parsed = goalRowSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * 日历标识。只钉住「没有它就没法渲染」的字段。
 * 不合格返回 `null`
 */
export function parseCalendarMarker(raw: unknown): CalendarMarker | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Partial<CalendarMarker>
  if (
    typeof m.id !== 'string' ||
    typeof m.date !== 'string' ||
    typeof m.kind !== 'string' ||
    typeof m.label !== 'string'
  ) {
    return null
  }
  return m as CalendarMarker
}

/**
 * 缓存的**源记录**行（`EventRow`）。
 * 不合格返回 `null`
 */
export function parseEventRow(raw: unknown): EventRow | null {
  const parsed = eventRowSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * 判断一个未知值是否**看起来**是 `EventRow`。
 *
 * 与 `parseEventRow` 的区别：这个更宽松，只要求 `id` / `title` / `updatedAt`
 * 三个字段在。用途是解析**冲突响应里的服务端现值** ——
 * 那里拿到的东西可能带额外字段，而我们只需要能显示与比较。
 */
export function looksLikeEventRow(value: unknown): value is EventRow {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<EventRow>
  return typeof v.id === 'string' && typeof v.title === 'string' && typeof v.updatedAt === 'string'
}

/**
 * 校验缓存里的一条「发生」，并**顺手把源记录的版本记下来**。
 *
 * ## 为什么这件事必须在这里做
 *
 * 契约里 `EventOccurrence`（一次发生）**不含 `updatedAt`** —— 那是源记录的属性。
 * 而写操作的冲突检测必须带 `clientUpdatedAt`。所以「源记录 id → 版本」
 * 这份映射必须在**读到数据的同时**建立，否则提交时就没有基线可用，
 * 只能去编一个（那是造数据，明令禁止）。
 *
 * 服务端在展开结果里**额外带了** `updatedAt`（不在契约里，属于宽松字段），
 * 所以这里探测它：有就记，没有就跳过（不报错 —— 它本来就是可选的）。
 *
 * @param raw 缓存里的一行
 * @param remember 记下「源记录 id → 版本」。不传则只校验不记
 */
export function parseEventOccurrence(
  raw: unknown,
  remember?: (sourceEventId: string, updatedAt: string) => void,
): EventOccurrence | null {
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
  if (remember !== undefined && typeof occ.updatedAt === 'string') {
    remember(occ.sourceEventId, occ.updatedAt)
  }
  return occ as EventOccurrence
}

/**
 * 从一批「发生」里记下每个源记录的版本。
 *
 * 服务端返回的展开结果可能带 `updatedAt`（宽松字段），也可能不带。
 * 带就记 —— 这是提交写操作时的冲突检测基线。
 */
export function rememberOccurrenceVersions(
  instances: readonly EventOccurrence[],
  remember: (sourceEventId: string, updatedAt: string) => void,
): void {
  for (const occ of instances) {
    const withVersion = occ as EventOccurrence & { updatedAt?: unknown }
    if (typeof withVersion.updatedAt === 'string') {
      remember(occ.sourceEventId, withVersion.updatedAt)
    }
  }
}

/** 一条冲突的差异。服务端可能给不出版本详情，这时 `server` 为 `null` 且如实说明 */
export interface ConflictView {
  server: EventRow | null
  clientUpdatedAt: string | null
  /** 出现冲突的字段。**判定不了就是空数组，不猜** */
  fields: string[]
}

/**
 * 从 409 响应的 `details` 里取出两版。
 *
 * **拿不到就如实说拿不到，不编一份差异** —— 界面看到 `server: null`
 * 会提示「服务端没给详情」，那比一份假差异安全得多。
 *
 * 服务端可能把客户端基线放在 `client` 或 `clientUpdatedAt` 里
 * （见 `docs/契约基线.md` §2.1 的冲突语义），两种都认。
 */
export function conflictViewFrom(
  details: unknown,
  fallbackClient: string | null,
): ConflictView {
  if (typeof details !== 'object' || details === null) {
    return { server: null, clientUpdatedAt: fallbackClient, fields: [] }
  }
  const d = details as {
    server?: unknown
    client?: unknown
    clientUpdatedAt?: unknown
    fields?: unknown
  }
  const server = looksLikeEventRow(d.server) ? d.server : null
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
