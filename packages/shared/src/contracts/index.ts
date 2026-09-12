import { z } from 'zod'

/**
 * API 契约 —— 请求/响应的形状定义，客户端与服务端**共用同一份**。
 *
 * ⚠️ **关于「类型真相源」的一处实测修订（P1，2026-09-13）**
 *
 * 本文档初版（以及 `docs/客户端主干与鉴权设计.md` §5.2）设想的是
 * 「Drizzle 表定义 → drizzle-zod 派生 → z.infer 派生 TS 类型」的三层单向派生。
 * 实测后**不能这么做**：
 *
 *   - `drizzle-zod` 的 peer 依赖是 **`drizzle-orm`**；
 *   - `packages/shared/**` 会被 **web / mobile 打进客户端 bundle**；
 *   - 于是「在 shared 里 import drizzle-zod」＝ **把整个 ORM 运行时塞进浏览器与手机包**。
 *     这不是体积问题，是架构问题：shared 不能依赖服务端的 ORM。
 *
 * **改为**：契约在本文档**手写一次**（它本来也不等于表的形状 —— 创建请求没有
 * id/createdAt，更新请求字段可选，响应里 Date 变成 ISO 字符串）。
 * 一致性由两道**可执行的**检查保证，而不是靠人眼：
 *
 *   1. 服务端请求校验**直接用这里的 schema**（不存在第二份）；
 *   2. `apps/server/tests/schema-contract-parity.test.ts` 用 `drizzle-zod`
 *      从**表定义**派生出 zod schema，与本文档逐字段比对（只在服务端测试环境跑）。
 *      表加了字段而契约忘了改 → **测试失败**。
 *
 * 这样既保住了「单一真相源」的目的（不许有两份会各自漂移的定义），
 * 又不把 ORM 拖进客户端。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 通用
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 统一错误码。**机器可读**，客户端据它决定行为（如 409 弹冲突对话框）。
 *
 * 新增错误码时加在这里，服务端与客户端同时可见。
 */
export const API_ERROR_CODES = [
  /** 请求参数不符合契约（400），`details` 里带逐条 issue */
  'validation_failed',
  /** 请求体不是合法 JSON（400） */
  'bad_request',
  /** 未登录 / 会话无效或过期（401） */
  'unauthorized',
  /** 无权访问或资源不存在（404）—— 两者不区分，不泄露资源是否存在 */
  'not_found',
  /** 并发冲突：服务端版本比客户端提交的基线新（409） */
  'conflict',
  /** 请求本身合法但当前状态不允许（如同一任务已在运行）（409） */
  'state_conflict',
  /** 尚未实现（501） */
  'not_implemented',
  /** 服务端内部错误（500） */
  'internal_error',
] as const
export const apiErrorCodeSchema = z.enum(API_ERROR_CODES)
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>

/**
 * 统一错误形状。`message` 面向人可读，`details` 放**原始信息**（供排查，不吞掉）。
 */
export const apiErrorSchema = z.object({
  error: z.object({
    code: apiErrorCodeSchema,
    message: z.string(),
    details: z.unknown().optional(),
  }),
})
export type ApiError = z.infer<typeof apiErrorSchema>

/**
 * 缓存兼容性版本号 —— 见 `docs/客户端主干与鉴权设计.md` §十。
 *
 * 客户端把响应连同这个值一起写进本地缓存；读到缓存的 `schemaVersion`
 * 与当前代码里的常量不一致时**丢弃该缓存**（而不是硬读旧结构）。
 * 旧项目的本地缓存没有版本号，改结构后旧数据被当成新数据解析。
 *
 * **只在「缓存的响应形状发生变化」时递增。** 加接口、改服务端内部实现都不算。
 */
export const CONTRACT_SCHEMA_VERSION = 1

// ─────────────────────────────────────────────────────────────────────────────
// 枚举（与数据库 CHECK 约束逐字一致）
// ─────────────────────────────────────────────────────────────────────────────

/** 日程类型。数据库侧是 `ck_events_type`，取值必须逐字一致 */
export const EVENT_TYPES = ['event', 'class', 'exam', 'preparation'] as const
export const eventTypeSchema = z.enum(EVENT_TYPES)
export type EventType = z.infer<typeof eventTypeSchema>

export const TASK_STATUSES = ['todo', 'in_progress', 'done', 'cancelled'] as const
export const taskStatusSchema = z.enum(TASK_STATUSES)
export type TaskStatus = z.infer<typeof taskStatusSchema>

/**
 * 记录来源。数据库侧是 `ck_events_source` / `ck_tasks_source`。
 *
 * ⚠️ 目前**没有** `ai_extract`：AI 提取出的条目要经用户在确认界面点击后才写入，
 * 那时它是用户确认的结果。若 P3 决定「AI 来的要能区分」，加取值必须
 * **同时改数据库 CHECK 约束与这里**（两处都要动，不是只改一边）。
 */
export const RECORD_SOURCES = ['manual', 'fudan', 'feishu'] as const
export const recordSourceSchema = z.enum(RECORD_SOURCES)
export type RecordSource = z.infer<typeof recordSourceSchema>

export const MARKER_KINDS = ['holiday', 'adjusted_workday', 'custom'] as const
export const markerKindSchema = z.enum(MARKER_KINDS)
export type MarkerKind = z.infer<typeof markerKindSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 时间与日期
// ─────────────────────────────────────────────────────────────────────────────

const isoDateTime = z.iso.datetime()
const nullableIsoDateTime = isoDateTime.nullable()

/**
 * 纯日期（`YYYY-MM-DD`），用于「日历标识」这类没有时刻的数据。
 *
 * 数据库里 `calendar_markers.date` 是 `timestamptz`（当日 UTC 00:00），
 * 但**接口上暴露为纯日期**：它是「哪一天」而不是「哪一刻」，
 * 给它包一层时刻只会让客户端有机会算错日期。
 */
export const businessDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '日期须为 YYYY-MM-DD')
export type BusinessDateString = z.infer<typeof businessDateSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 日程 events
// ─────────────────────────────────────────────────────────────────────────────

/** 逐字段对应 `events` 表的列（响应形状） */
export const eventRowSchema = z.object({
  id: z.uuid(),
  type: eventTypeSchema,
  title: z.string(),
  description: z.string().nullable(),
  isAllDay: z.boolean(),
  /** 重点标记 —— 与 `tasks.isImportant` 同构（布尔值，不是优先级数字） */
  isImportant: z.boolean(),
  /**
   * **可空仅表示数据源明确没有时间**；解析失败是错误，不入库。
   * 与 `durationMin` 要么同时有值、要么同时为 `null`（数据库 `ck_events_time_pair` 保证）。
   */
  startAt: nullableIsoDateTime,
  durationMin: z.number().int().positive().nullable(),
  /** IANA 时区标识，展开重复时用于还原本地墙钟时间 */
  tzid: z.string(),
  /**
   * RFC 5545 重复规则；`null` = 不重复。准备时段必为 `null`。
   *
   * ⚠️ **格式：带小节名的整行文本，与 `.ics` 文件里的写法完全一致。**
   *
   * ```
   * RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16
   * ```
   *
   * 周次不连续时可加 `RDATE` / `EXDATE` 行（**每行一个，不折行**）：
   *
   * ```
   * RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16
   * EXDATE:20260427T080000+0800
   * ```
   *
   * （`080000` 是「第 1 节 08:00」，随课程节次而变；这里是示例不是定值。）
   * 三点必须照做，否则展开会**抛错**（不是静默降级）：
   *
   * 1. **必须带 `RRULE:` 前缀**。只写 `FREQ=…` 会被判为「不是『名字:取值』形式」。
   * 2. **时间一律带固定偏移**（`+0800`），**不用** `TZID=Asia/Shanghai` ——
   *    中国没有夏令时，两者等价，而固定偏移不依赖 `Intl`，绕开 Hermes 的风险。
   * 3. **不写 `DTSTART`**。`DTSTART` 与 `startAt` + `tzid` 是同一件事的两种表示，
   *    存两份必然漂移；展开时由 `@tm/shared/recurrence` 从 `startAt` 现场拼出来。
   *    也不要用 `VALUE=DATE` —— 那会让库替你编一个当天 00:00 的时刻（造值）。
   */
  rrule: z.string().nullable(),
  source: recordSourceSchema,
  /** 抓取数据的外部唯一标识；手动数据为 `null` */
  externalId: z.string().nullable(),
  /** 用户改过 → 抓取**不再覆盖**，改为记一条冲突 */
  userModified: z.boolean(),
  /** 教务侧看不到了 → **标记而非删除** */
  missingFromSource: z.boolean(),
  /** 准备时段的父（日程）。与 `parentTaskId` 互斥 */
  parentEventId: z.uuid().nullable(),
  /** 准备时段的父（待办）。与 `parentEventId` 互斥 */
  parentTaskId: z.uuid().nullable(),
  createdAt: isoDateTime,
  /** 由**数据库触发器**维护，不靠应用层写。乐观更新的冲突检测基线 */
  updatedAt: isoDateTime,
})
export type EventRow = z.infer<typeof eventRowSchema>

/** 创建日程 / 准备时段的请求体 */
export const createEventRequestSchema = z.object({
  title: z.string().min(1, '标题不能为空').max(500),
  /** 缺省由服务端填 `event` */
  type: eventTypeSchema.optional(),
  description: z.string().max(20_000).nullish(),
  isAllDay: z.boolean().optional(),
  isImportant: z.boolean().optional(),
  /**
   * 开始时刻（UTC ISO）。与 `durationMin` 必须**成对出现或成对缺省**，
   * 由服务端校验后返回 400（不替调用方补一个时长、也不补一个时刻）。
   */
  startAt: isoDateTime.nullish(),
  /** 时长（分钟），必须 > 0 */
  durationMin: z.number().int().positive().nullish(),
  /** 缺省由服务端填业务时区 */
  tzid: z.string().min(1).optional(),
  /**
   * 重复规则，**整行文本、带 `RRULE:` 前缀，且不写 `DTSTART`**
   * （格式与理由见 `eventRowSchema.rrule` 的注释）。
   *
   * 例：`RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16`
   *
   * `type='preparation'` 时不允许有值（数据库约束 + 服务端校验）。
   */
  rrule: z.string().max(4_000).nullish(),
  /**
   * 准备时段的父。`type='preparation'` 时**必须且只能有一个**，
   * 其他类型**必须两个都不给** —— 这条双向存在性正是旧项目漏掉的那条约束。
   */
  parentEventId: z.uuid().nullish(),
  parentTaskId: z.uuid().nullish(),
})
export type CreateEventRequest = z.infer<typeof createEventRequestSchema>

/**
 * 修改日程的请求体。
 *
 * **字段语义（PATCH 标准语义，必须严格区分）**：
 *   - 字段**不出现** → 不改这一项
 *   - 字段为 `null`   → 清空这一项
 *
 * `type` / `source` / `externalId` / `userModified` **不可通过接口修改**：
 * 前两个决定记录性质，后两个是抓取模块的内部状态。要改类型就删了重建，
 * 这是刻意的——旧项目允许随改类型，于是「准备时段没有父」的孤儿记录由此产生。
 */
export const updateEventRequestSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(20_000).nullable().optional(),
  isAllDay: z.boolean().optional(),
  isImportant: z.boolean().optional(),
  startAt: isoDateTime.nullable().optional(),
  durationMin: z.number().int().positive().nullable().optional(),
  tzid: z.string().min(1).optional(),
  rrule: z.string().max(4_000).nullable().optional(),
  /**
   * 客户端持有版本的基线（`eventRow.updatedAt`）。
   *
   * **必填，不给默认值。** 服务端据此做冲突检测：
   * 若库里的 `updatedAt` 比它新 → **409 `conflict`**，并在 `details` 里
   * 同时返回客户端基线与服务端现值，由用户决定，**不静默覆盖**
   * （见 `docs/客户端主干与鉴权设计.md` §三 规则 4）。
   *
   * 用「必填」而不是「可选」：可选等于允许调用方绕过冲突检测，
   * 而那正是本地缓存会被静默覆盖的入口。
   */
  clientUpdatedAt: isoDateTime,
})
export type UpdateEventRequest = z.infer<typeof updateEventRequestSchema>

/**
 * **删除请求体** —— 日程 / 待办 / 目标三者共用同一份，放在这个位置以便就近看到。
 *
 * ## 为什么版本基线放在**请求体**而不是查询串（2026-09-13 实测修订）
 *
 * 初版契约把它放在查询参数里（`DELETE /events/:id?clientUpdatedAt=…`）。实测确认
 * **Hono 4.13.7 推导不出 DELETE 的响应类型**：
 * `InferResponseType<typeof api.api.v1.events[':id']['$delete'], 200>` 得到 `{}`，
 * 也就是**客户端拿不到删除响应的类型** —— 而「客户端不手写请求/响应类型」
 * 正是选 Hono RPC 的全部理由。
 *
 * 改成**请求体**后：Hono 能正常推导 DELETE 的 200，且与 `PATCH` / `POST`
 * 的 `clientUpdatedAt` 用法形状一致，客户端只记一套写法。
 * （`fetch`、Hono、`@hono/zod-validator` 都支持 DELETE 带 body；
 * RFC 9110 并未禁止，只是要求语义明确。）
 *
 * ## 语义（服务端据此判断）
 *
 * | 情形 | 结果 |
 * |---|---|
 * | 版本一致 | 软删除（写 `deleted_at`），200 |
 * | **库里版本更新** | **409 `conflict`**，`details` 给出两版，**不静默覆盖** |
 * | 记录不存在 / 不属于你 / **已被删过** | 一律 **404**（不泄露「这条存在过」） |
 */
export const deleteRequestSchema = z.object({
  /** 客户端持有版本的基线（`updatedAt`） */
  clientUpdatedAt: isoDateTime,
})
export type DeleteRequest = z.infer<typeof deleteRequestSchema>

/**
 * 重复规则的**展开结果**。
 *
 * 一次「发生」不是一条独立记录：它由 `sourceEventId` 指向源记录，
 * 客户端据此知道改/删要打哪一条。`startAt` / `durationMin` 是**这一次发生**的值，
 * 不是源记录的（重复日程每次发生都要重算结束时刻）。
 */
export const eventOccurrenceSchema = z.object({
  /**
   * 该次发生的稳定标识，形如 `<源记录 id>@<startAt 的 UTC ISO>`。
   * 由本文档的 `occurrenceId()` 生成，服务端与客户端**同一份实现**，
   * 不各写一遍（否则两边算出的 key 不一致，缓存校验会莫名其妙地失败）。
   */
  id: z.string().min(1),
  /** 源记录 —— 修改/删除时用这个 id，不是 `id` */
  sourceEventId: z.uuid(),
  title: z.string(),
  description: z.string().nullable(),
  type: eventTypeSchema,
  isAllDay: z.boolean(),
  isImportant: z.boolean(),
  /** 这一次发生的开始时刻（UTC ISO） */
  startAt: isoDateTime,
  /** 这一次发生的时长（分钟） */
  durationMin: z.number().int().positive(),
  tzid: z.string(),
  rrule: z.string().nullable(),
  source: recordSourceSchema,
  userModified: z.boolean(),
  missingFromSource: z.boolean(),
  parentEventId: z.uuid().nullable(),
  parentTaskId: z.uuid().nullable(),
})
export type EventOccurrence = z.infer<typeof eventOccurrenceSchema>

/**
 * 生成一次发生的稳定标识。
 *
 * 为什么是函数而不是「各端自己拼字符串」：这是**接口的一部分**，
 * 服务端算出的 `id` 与客户端算出的必须一致，否则同一件事在两个地方有两个 key。
 */
export function occurrenceId(sourceEventId: string, startAtIso: string): string {
  return `${sourceEventId}@${startAtIso}`
}

/** 区间查询的参数 */
export const listEventsQuerySchema = z.object({
  /** 窗口起点（含），UTC ISO。与 `to` 必须同时给 */
  from: isoDateTime,
  /** 窗口终点（**不含**），UTC ISO。`start_at` 恰好在终点的日程不属于本窗口 */
  to: isoDateTime,
})
export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>

/**
 * 区间查询的响应。
 *
 * 元信息（`tzid` / `cachedAt` / `schemaVersion`）**必须随数据一起返回**：
 * 客户端拿它写缓存、判断新鲜度、做兼容性校验，不能靠自己去猜服务端配置。
 */
export const listEventsResponseSchema = z.object({
  instances: z.array(eventOccurrenceSchema),
  /** 服务端业务时区 —— 客户端据此做日期归属换算，不自己猜 */
  tzid: z.string(),
  /** 服务端生成该响应的时刻 */
  cachedAt: isoDateTime,
  schemaVersion: z.number().int().positive(),
})
export type ListEventsResponse = z.infer<typeof listEventsResponseSchema>

/** 单条日程（增改的响应） */
export const eventResponseSchema = z.object({ event: eventRowSchema })
export type EventResponse = z.infer<typeof eventResponseSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 待办 tasks
// ─────────────────────────────────────────────────────────────────────────────

export const taskRowSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  description: z.string().nullable(),
  /** **可空**：没有 DDL 的不进日历，只出现在列表里 */
  deadline: nullableIsoDateTime,
  isImportant: z.boolean(),
  status: taskStatusSchema,
  source: recordSourceSchema,
  externalId: z.string().nullable(),
  userModified: z.boolean(),
  missingFromSource: z.boolean(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
})
export type TaskRow = z.infer<typeof taskRowSchema>

export const createTaskRequestSchema = z.object({
  title: z.string().min(1, '标题不能为空').max(500),
  description: z.string().max(20_000).nullish(),
  /** 缺省 = 没有 DDL（这是默认路径：只敲标题就能存） */
  deadline: isoDateTime.nullish(),
  isImportant: z.boolean().optional(),
  /** 缺省由服务端填 `todo` */
  status: taskStatusSchema.optional(),
})
export type CreateTaskRequest = z.infer<typeof createTaskRequestSchema>

export const updateTaskRequestSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(20_000).nullable().optional(),
  deadline: isoDateTime.nullable().optional(),
  isImportant: z.boolean().optional(),
  status: taskStatusSchema.optional(),
  /** 同 `updateEventRequestSchema`：必填，服务端据此检测并发冲突 */
  clientUpdatedAt: isoDateTime,
})
export type UpdateTaskRequest = z.infer<typeof updateTaskRequestSchema>

/**
 * 待办列表的查询参数。
 *
 * `open` = 未结束的（`todo` + `in_progress`），是**默认**；
 * `all` = 含已完成与已取消（界面上「已完成」是折叠区，需要时显式请求）。
 * 不提供模糊语义的「全部」以外的取值：客户端要什么就明说什么。
 */
export const listTasksQuerySchema = z.object({
  status: z.union([taskStatusSchema, z.literal('all'), z.literal('open')]).default('open'),
})
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>

export const listTasksResponseSchema = z.object({
  tasks: z.array(taskRowSchema),
  cachedAt: isoDateTime,
  schemaVersion: z.number().int().positive(),
})
export type ListTasksResponse = z.infer<typeof listTasksResponseSchema>

export const taskResponseSchema = z.object({ task: taskRowSchema })
export type TaskResponse = z.infer<typeof taskResponseSchema>

// 删除待办的请求体用 `deleteRequestSchema`（在 events 一节，供三处共用）

// ─────────────────────────────────────────────────────────────────────────────
// 长期目标 goals
// ─────────────────────────────────────────────────────────────────────────────

export const goalRowSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  description: z.string().nullable(),
  /** 目标值；`null` = 不按数值衡量（只想记一件事做没做） */
  targetValue: z.number().int().nullable(),
  currentValue: z.number().int(),
  unit: z.string().nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
})
export type GoalRow = z.infer<typeof goalRowSchema>

export const createGoalRequestSchema = z.object({
  title: z.string().min(1, '标题不能为空').max(500),
  description: z.string().max(20_000).nullish(),
  targetValue: z.number().int().nullish(),
  currentValue: z.number().int().optional(),
  unit: z.string().max(32).nullish(),
})
export type CreateGoalRequest = z.infer<typeof createGoalRequestSchema>

export const updateGoalRequestSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(20_000).nullable().optional(),
  targetValue: z.number().int().nullable().optional(),
  currentValue: z.number().int().optional(),
  unit: z.string().max(32).nullable().optional(),
  clientUpdatedAt: isoDateTime,
})
export type UpdateGoalRequest = z.infer<typeof updateGoalRequestSchema>

export const listGoalsResponseSchema = z.object({
  goals: z.array(goalRowSchema),
  cachedAt: isoDateTime,
  schemaVersion: z.number().int().positive(),
})
export type ListGoalsResponse = z.infer<typeof listGoalsResponseSchema>

export const goalResponseSchema = z.object({ goal: goalRowSchema })
export type GoalResponse = z.infer<typeof goalResponseSchema>

// 删除目标的请求体用 `deleteRequestSchema`（在 events 一节，供三处共用）

// ─────────────────────────────────────────────────────────────────────────────
// 日历标识 calendar-markers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `userId` 不出现在响应里：预设（全局共享）与自定义（当前用户）
 * 对客户端是**同一件事**——「这一天是休还是班」。客户端不需要、也不应该
 * 知道一条标识是不是自己建的。
 */
export const calendarMarkerSchema = z.object({
  id: z.uuid(),
  date: businessDateSchema,
  kind: markerKindSchema,
  label: z.string(),
})
export type CalendarMarker = z.infer<typeof calendarMarkerSchema>

export const listMarkersQuerySchema = z.object({
  /** 年份。缺省由服务端按业务时区取当年 */
  year: z.coerce.number().int().min(1970).max(2999).optional(),
})
export type ListMarkersQuery = z.infer<typeof listMarkersQuerySchema>

export const listMarkersResponseSchema = z.object({
  markers: z.array(calendarMarkerSchema),
  /** 该响应覆盖的年份 —— 客户端据此按年缓存 */
  year: z.number().int(),
  /** 内置预设数据集的版本号（见 `calendar_markers.preset_version`） */
  presetVersion: z.string(),
  cachedAt: isoDateTime,
  schemaVersion: z.number().int().positive(),
})
export type ListMarkersResponse = z.infer<typeof listMarkersResponseSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 同步状态与失败条目（失败可见性 —— 见 ARCHITECTURE.md 安全与数据完整性约定）
// ─────────────────────────────────────────────────────────────────────────────

export const JOB_STATUSES = ['running', 'success', 'partial', 'failed', 'skipped'] as const
export const jobStatusSchema = z.enum(JOB_STATUSES)
export type JobStatus = z.infer<typeof jobStatusSchema>

export const JOB_KINDS = ['daily_sync', 'morning_push', 'feishu_poll'] as const
export const jobKindSchema = z.enum(JOB_KINDS)
export type JobKind = z.infer<typeof jobKindSchema>

export const FAILURE_SOURCES = [
  'fudan_course',
  'fudan_exam',
  'fudan_elearning',
  'ai_extract',
  'feishu',
] as const
export const failureSourceSchema = z.enum(FAILURE_SOURCES)
export type FailureSource = z.infer<typeof failureSourceSchema>

export const FAILURE_STAGES = ['fetch', 'auth', 'parse', 'validate', 'ai_generate'] as const
export const failureStageSchema = z.enum(FAILURE_STAGES)
export type FailureStage = z.infer<typeof failureStageSchema>

export const failureSchema = z.object({
  id: z.uuid(),
  source: failureSourceSchema,
  stage: failureStageSchema,
  /** 出问题的数据标识（课程名等）；解析失败时可为 `null` */
  itemRef: z.string().nullable(),
  /** 期望的格式 */
  expected: z.string().nullable(),
  /** **实际内容片段**（≤ 4 KB 的上下文，不是整个响应体） */
  actual: z.string().nullable(),
  /**
   * 原始内容总长度（字节）。**非 `null` 即表示 `actual` 被截断过** ——
   * 界面必须据此显示「已截断」，不许让它看起来像完整内容。
   */
  actualFullLength: z.number().int().nullable(),
  message: z.string(),
  createdAt: isoDateTime,
})
export type Failure = z.infer<typeof failureSchema>

export const jobRunSchema = z.object({
  id: z.uuid(),
  kind: jobKindSchema,
  trigger: z.enum(['cron', 'manual']),
  startedAt: isoDateTime,
  /** `null` = 运行中 */
  finishedAt: nullableIsoDateTime,
  status: jobStatusSchema,
  /** 结构化统计，如 `{ coursesCreated: 3, failures: 1 }`；形状由各任务自定 */
  stats: z.unknown().nullable(),
  errorSummary: z.string().nullable(),
})
export type JobRun = z.infer<typeof jobRunSchema>

/**
 * 同步状态 —— 客户端**必须**能回答三个问题（见 `docs/数据一致性与任务可靠性设计.md` §3.4）：
 * 「数据是什么时候的」「上次同步成功了吗」「失败原因是什么」。
 */
export const syncStatusResponseSchema = z.object({
  /** 最近一次同步（含手动与定时）。从未同步过则为 `null` */
  lastRun: jobRunSchema.nullable(),
  /** 该次运行的失败条目（**原始内容**，不是一句话摘要） */
  failures: z.array(failureSchema),
  /** 当前是否有同步在跑 —— 客户端据此禁用同步按钮并说明原因，不静默排队 */
  running: z.boolean(),
  cachedAt: isoDateTime,
  schemaVersion: z.number().int().positive(),
})
export type SyncStatusResponse = z.infer<typeof syncStatusResponseSchema>

/** 手动同步的响应：**被接受**（可能落在后台跑），不等于已完成 */
export const triggerSyncResponseSchema = z.object({
  jobRunId: z.uuid(),
  status: jobStatusSchema,
  /** 若已有同 kind 的运行在跑，这里是它 —— 提示用户而不是静默排队 */
  alreadyRunning: z.boolean(),
})
export type TriggerSyncResponse = z.infer<typeof triggerSyncResponseSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 鉴权
// ─────────────────────────────────────────────────────────────────────────────

export const loginRequestSchema = z.object({
  username: z.string().min(1, '用户名不能为空'),
  password: z.string().min(1, '密码不能为空'),
})
export type LoginRequest = z.infer<typeof loginRequestSchema>

export const registerRequestSchema = z.object({
  username: z.string().min(3, '用户名至少 3 个字符').max(64),
  password: z.string().min(8, '密码至少 8 个字符').max(256),
  /** 邀请码：与环境变量 INVITE_CODE 比对，限制谁能注册 */
  inviteCode: z.string().min(1, '邀请码不能为空'),
})
export type RegisterRequest = z.infer<typeof registerRequestSchema>

/**
 * 当前用户。**注意这里没有 password_hash，也永远不会有** ——
 * 凭据与密码类字段「只进不出」。
 */
export const currentUserSchema = z.object({
  id: z.uuid(),
  username: z.string(),
  createdAt: isoDateTime,
})
export type CurrentUser = z.infer<typeof currentUserSchema>

export const loginResponseSchema = z.object({
  user: currentUserSchema,
  /** 会话过期时刻（UTC ISO）。客户端据此判断是否需要续期 */
  expiresAt: isoDateTime,
})
export type LoginResponse = z.infer<typeof loginResponseSchema>

/** 登出：真删 session 行（不是只清 cookie） */
export const logoutResponseSchema = z.object({ ok: z.literal(true) })
export type LogoutResponse = z.infer<typeof logoutResponseSchema>

/**
 * **注册响应**与**当前用户响应** —— 与登录响应同形（`user` + `expiresAt`／仅 `user`）。
 *
 * 用「别名」而不是各写一遍：注册成功后客户端本来就处于已登录状态，返回的东西
 * 与登录**完全一样**；`me` 返回的是同一份 `user`。写两遍必然有一天漂移。
 *
 * 之所以需要它们作为**具名导出**：客户端要写
 * `InferResponseType<…, 200>` 与契约双向可赋值的断言（见 `apps/web` 与
 * `apps/mobile` 的 `contract-connectivity.test.ts`），没有名字就无法引用。
 */
export const registerResponseSchema = loginResponseSchema
export type RegisterResponse = LoginResponse

export const meResponseSchema = z.object({ user: currentUserSchema })
export type MeResponse = z.infer<typeof meResponseSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 健康检查
// ─────────────────────────────────────────────────────────────────────────────

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  /** 服务端当前时间（UTC ISO）—— 客户端可用它判断本地时钟偏差 */
  now: isoDateTime,
  /** 业务时区，客户端据此做日期归属换算，不自己猜 */
  timezone: z.string(),
})
export type HealthResponse = z.infer<typeof healthResponseSchema>
