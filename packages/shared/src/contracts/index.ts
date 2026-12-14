import { z } from 'zod'
import { agentArtifactSchema } from './agentMaterials.js'
import { agentPermissionSchema } from './agentExecution.js'
import { agentAutomationStateSchema } from './agentAutomation.js'
import { agentSchoolSubmissionSchema, schoolIntakeCardSchema } from './agentSchool.js'
import { agentFeishuChangesSchema } from './feishu.js'
export * from './agentMaterials.js'
export * from './agentExecution.js'

/**
 * API 契约 —— 请求/响应的形状定义，客户端与服务端**共用同一份**。
 *
 * ⚠️ **关于「类型真相源」的一处实测修订（P1，2026-09-13）**
 *
 * 本文档初版（以及 `docs/drafts/客户端主干与鉴权设计.md` §5.2）设想的是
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
  /** 正式环境由部署者建号（403）。 */
  'registration_closed',
  /** 登录尝试超过频率上限（429）。 */
  'rate_limited',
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
  /** Agent 模型或工具失败（502）；详情脱敏，不伪装成空结果。 */
  'agent_failed',
  'feishu_api_error',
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
 * 缓存兼容性版本号 —— 见 `docs/drafts/客户端主干与鉴权设计.md` §十。
 *
 * 客户端把响应连同这个值一起写进本地缓存；读到缓存的 `schemaVersion`
 * 与当前代码里的常量不一致时**丢弃该缓存**（而不是硬读旧结构）。
 * 旧项目的本地缓存没有版本号，改结构后旧数据被当成新数据解析。
 *
 * **只在「缓存的响应形状发生变化」时递增。** 加接口、改服务端内部实现都不算。
 *
 * **1 → 2（2026-09-13）**：日程与待办新增可选字段 `location`，`eventRowSchema` /
 * `eventOccurrenceSchema` / `taskRowSchema` 都多了一个**必填的键**。于是按行校验时，
 * 「旧版本写下的缓存」会被判成**内容不符合契约**（听起来像 bug），
 * 而不是走到这里本该给的「版本不一致，已丢弃并重新拉取」那条路。所以必须递增。
 *
 * **2 → 3（2026-09-14）**：重复日程的**单次修改**落地（例外行）。
 * `eventOccurrenceSchema` 多了 `exceptionId` / `recurrenceAt` 两个**必填的键**，
 * `eventRowSchema` 多了 `seriesId` / `recurrenceId` / `forOccurrenceAt` 三个必填的键。
 * 理由与 1 → 2 完全相同：旧缓存会被判成「内容不符合契约」而不是「版本不一致」。
 *
 * **3 → 4（2026-09-14，同一天）**：`eventOccurrenceSchema` 又多了**必填键** `forOccurrenceAt`
 * （准备时段「为父日程的哪一次准备」的锚点）。它是在 2 → 3 之后才补上的，
 * 但**理由逐字相同**：区间查询的响应形状变了，旧缓存会被误判成「内容不符合契约」。
 * > 这一版是移动端那条线读代码发现的（「按你们自己写的规则应该再升一版」）——
 * > 记在这里，因为**漏升正是这个常量存在的意义所在**。
 *
 * **4 → 5（2026-09-17）**：取消掉的单次发生**开始返回给客户端**了。
 * `eventOccurrenceSchema` 多了**必填键** `cancelled`。
 * 在这之前，取消的那一次被服务端直接从展开结果里丢掉，客户端根本不知道它存在，
 * 所以做不出「恢复这一次」。现在照样返回、由客户端从正常视图里滤掉。
 * **理由与前两版逐字相同**：区间查询的响应形状变了，不升版本的话，
 * 旧缓存会被判成「内容不符合契约」而不是「版本不一致，已丢弃并重新拉取」。
 */
export const CONTRACT_SCHEMA_VERSION = 5

// ─────────────────────────────────────────────────────────────────────────────
// 枚举（与数据库 CHECK 约束逐字一致）
// ─────────────────────────────────────────────────────────────────────────────

/** 日程类型。数据库侧是 `ck_events_type`，取值必须逐字一致 */
export const EVENT_TYPES = ['event', 'class', 'exam', 'preparation'] as const
export const eventTypeSchema = z.enum(EVENT_TYPES)
export type EventType = z.infer<typeof eventTypeSchema>

/**
 * 待办状态。数据库侧是 `ck_tasks_status`，取值必须逐字一致。
 *
 * `missed` 是 2026-09-13 用户定案新增的：**界面上那个「取消」按钮**对应的状态 ——
 * 语义是「**该做但没做成**」，**要计入统计**（完成率的分母）。
 * 与 `cancelled`（完全取消、不打算做了、**不计入统计**）是两回事，不能混用。
 * 见 `docs/视图与交互设计.md` §8.3.1。
 */
export const TASK_STATUSES = ['todo', 'in_progress', 'done', 'cancelled', 'missed'] as const
export const taskStatusSchema = z.enum(TASK_STATUSES)
export type TaskStatus = z.infer<typeof taskStatusSchema>

/**
 * 记录来源。数据库侧是 `ck_events_source` / `ck_tasks_source`。
 *
 * ⚠️ 目前**没有** `ai_extract`：AI 提取出的条目要经用户在确认界面点击后才写入，
 * 那时它是用户确认的结果。若 P3 决定「AI 来的要能区分」，加取值必须
 * **同时改数据库 CHECK 约束与这里**（两处都要动，不是只改一边）。
 */
export const RECORD_SOURCES = ['manual', 'fudan', 'elearning', 'feishu'] as const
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
export const businessDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期须为 YYYY-MM-DD')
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
  /**
   * **地点。可选填**（`null` = 没填）。
   *
   * 为什么是可选而不是必填：多数日程本来就没有明确地点（「写作业」「跑步」），
   * **强制填只会让人瞎填一个**，那样这个字段就失去了信息量。
   * 界面上也是「有值才显示」——空地点不占一行。
   */
  location: z.string().nullable(),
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

  /**
   * **我属于哪条重复系列**（例外行专用，`null` = 我不是例外行）。
   *
   * 例外行 = 系列里**某一次发生的替身**：整条替换那一次的内容。
   * 删掉系列时它一并消失（应用层级联软删，见 `docs/drafts/P1-执行计划.md`）。
   *
   * ⚠️ 它**不复用** `parentEventId`：那一列上挂着 `ck_events_parent_required`
   * （「不是准备时段就必无父」），而那条约束正是防旧项目孤儿准备记录的。
   * 复用会让它变成一条表达两件事的含混约束。
   */
  seriesId: z.uuid().nullable(),
  /**
   * **我是系列里哪一次的替身** —— 值是那一次的**原始**时刻（例外行的锚点）。
   *
   * 用原始时刻而不是新时刻：挪走一次之后锚点不变，`occurrenceId` 也就不会变
   * （`occurrenceId` 是 `<源id>@<原始时刻>`，见 `occurrenceId()`）。
   */
  recurrenceId: isoDateTime.nullable(),
  /**
   * **我为系列里哪一次准备**（准备时段专用）。
   *
   * 父是重复日程时**必填**（否则同一条准备会出现在每一次发生的详情里，
   * 而它是绝对时刻 —— 第 8 次的准备会显示 9 月 14 日，没有意义）。
   * 父不重复、或是待办时**必须为空**。
   */
  forOccurrenceAt: isoDateTime.nullable(),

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
  /** 地点。**可选填**；`null` / 不传都表示「没填」（理由见 `eventRowSchema.location`） */
  location: z.string().max(200).nullish(),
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
   *
   * ⚠️ **2026-09-14 拆掉了这条**：用户定案「准备日程可以自己重复」
   * （旧项目硬写 `rrule = None`，导致重复日程的准备只落一次）。
   * 现在的规则是**三选一**，见 `eventRowSchema.forOccurrenceAt`：
   * 父不重复 → 准备可重复可不重复；父重复 → 准备要么带锚点、要么自己带 `rrule`。
   */
  rrule: z.string().max(4_000).nullish(),
  /**
   * 准备时段的父。`type='preparation'` 时**必须且只能有一个**，
   * 其他类型**必须两个都不给** —— 这条双向存在性正是旧项目漏掉的那条约束。
   */
  parentEventId: z.uuid().nullish(),
  parentTaskId: z.uuid().nullish(),
  /**
   * **为父日程的哪一次发生准备**（锚点 = 那一次的原始时刻）。
   *
   * 父是**重复**日程时必填；父不重复、或父是待办时**必须为空**。
   * 理由见 `eventRowSchema.forOccurrenceAt`。
   */
  forOccurrenceAt: isoDateTime.nullish(),
})
export type CreateEventRequest = z.infer<typeof createEventRequestSchema>

/**
 * 修改日程的请求体。
 *
 * **字段语义（PATCH 标准语义，必须严格区分）**：
 *   - 字段**不出现** → 不改这一项
 *   - 字段为 `null`   → 清空这一项
 *
 * ⚠️ **2026-09-14 用户定案：`type` 改为可修改**，原来那条「不提供改类型」已废除。
 * 类型与别的属性一样是普通字段。但**服务端必须拦住三种破坏性改法**（不是限制，
 * 是数据完整性）：
 *   1. 改成 `preparation` 时，这条下面**还有准备时段** → 拒绝（不能级联删用户的日程）
 *   2. 改成 `preparation` 时，这条**还有例外行** → 拒绝（系列不再展开，例外会变孤儿）
 *   3. 不是 `preparation` 时**必须没有父**（`ck_events_parent_required` 保证）
 *
 * `source` / `externalId` / `userModified` 仍**不可通过接口修改**：
 * 它们是抓取模块的内部状态。
 */
export const updateEventRequestSchema = z.object({
  /** 改类型。**例外行不能改类型** —— 那是界面与服务端对例外行的额外约束，不是契约的 */
  type: eventTypeSchema.optional(),
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(20_000).nullable().optional(),
  /**
   * 地点。PATCH 语义：**不出现** = 不改；**`null`** = 清空；**字符串** = 改成它。
   * 界面上「把输入框清空再保存」走的正是 `null` 那条路。
   */
  location: z.string().max(200).nullable().optional(),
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
   * （见 `docs/drafts/客户端主干与鉴权设计.md` §三 规则 4）。
   *
   * 用「必填」而不是「可选」：可选等于允许调用方绕过冲突检测，
   * 而那正是本地缓存会被静默覆盖的入口。
   */
  clientUpdatedAt: isoDateTime,
})
export type UpdateEventRequest = z.infer<typeof updateEventRequestSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 单次修改 —— 例外行（2026-09-14 新增，方案 4）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 「**只改这一次**」的请求体。
 *
 * ## 它和 `updateEventRequestSchema` 是两件事
 *
 * `updateEventRequestSchema` 改的是**源记录**（整条系列都跟着变）。
 * 这一个改的是**某一次发生** —— 服务端在一个事务里 upsert 一条**例外行**
 * （`seriesId` = 源记录、`recurrenceId` = 那一次的原始时刻）。
 *
 * ## 为什么单独立一个 schema 而不是给 `updateEventRequestSchema` 加个开关
 *
 * 因为**能改的字段不一样，而且是硬约束**：
 *
 * | 字段 | 整条系列 | 只改这一次 |
 * |---|---|---|
 * | `type` | ✅ 可改 | ❌ **不给**（见下） |
 * | `rrule` | ✅ 可改 | ❌ **不给**（一次发生改不了它所属的规则） |
 * | 其余 | ✅ | ✅ |
 *
 * 两个 schema 各自表达一种能力，比一个 schema 加一个含义随开关变化的字段清楚得多
 * ——「一条约束/一个字段表达两件事」是这个项目已经吃过亏的地方。
 *
 * ## 为什么例外行不能改 `type`
 *
 * 例外行是**某一次发生的替身**，而 `type='preparation'` 的语义是
 * 「**我不是一次发生**」（不参与展开、且必须有一个父）。两者直接矛盾：
 * 一条例外行如果变成准备，它就不再替换任何一次，那条例外也就失去了意义。
 * 用户在界面上看到的规则是：**例外编辑不能动类型，一并编辑才可以**。
 *
 * ## 版本基线
 *
 * `clientUpdatedAt` 是**源记录**的基线（客户端手上只有源记录的版本）。
 * ⚠️ 例外行自己的写入**不做乐观锁** —— 它是这个用户的私有数据，
 * 且写入口只有这一个端点，而「系列在别处被改过」这个主要冲突源已经由
 * 源记录的版本检查挡住了。**这一条是如实说明的缺口，不是"做了"**。
 */
export const occurrencePatchRequestSchema = z.object({
  /** 这一次发生的**原始**时刻（UTC ISO）—— 例外行的锚点 */
  recurrenceAt: isoDateTime,
  /** 源记录的版本基线（`eventRow.updatedAt`），语义同 `updateEventRequestSchema` */
  clientUpdatedAt: isoDateTime,
  /**
   * 只改这一次、不改内容 —— 也就是「**这一次不上了**」。
   *
   * `true` 时落一条 `cancelled` 例外行：展开时那一次会被丢掉，
   * **规则本身一行不动**（所以源记录不会被标 `userModified`，教务照常同步）。
   * 与 `deleteEvent` 的区别：那是删整条系列。
   */
  cancelled: z.boolean().optional(),
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(20_000).nullable().optional(),
  location: z.string().max(200).nullable().optional(),
  isAllDay: z.boolean().optional(),
  isImportant: z.boolean().optional(),
  /** 这一次挪到什么时候。**不出现** = 不改；**`null`** = 清空（变成无时间的记录） */
  startAt: isoDateTime.nullable().optional(),
  durationMin: z.number().int().positive().nullable().optional(),
})
export type OccurrencePatchRequest = z.infer<typeof occurrencePatchRequestSchema>

/**
 * 「**撤销单次修改**」的请求体 —— 删掉那条例外行，让这一次回归系列。
 *
 * 必须给这个动作：例外行一旦建了，没有它就**回不去**（用户改错了只能删掉整条重建）。
 *
 * 版本基线同样是源记录的（理由见 `occurrencePatchRequestSchema`）。
 */
export const occurrenceDeleteRequestSchema = z.object({
  recurrenceAt: isoDateTime,
  clientUpdatedAt: isoDateTime,
})
export type OccurrenceDeleteRequest = z.infer<typeof occurrenceDeleteRequestSchema>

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
  /**
   * 这一次发生的**原始**时刻（UTC ISO）—— 例外行的**锚点**。
   *
   * 没有例外时它等于 `startAt`；被单独改过时间之后，`startAt` 是新时刻、
   * 它仍是原始时刻。**`id` 里的时刻用的就是它**，所以挪走一次之后 `id` 不变。
   */
  recurrenceAt: isoDateTime,
  /**
   * 覆盖这一次的那条**例外行**的 id；`null` = 这一次是规则直接生成的。
   *
   * 客户端据此决定「改这一条要打哪个 id、用谁的版本基线」：
   *   - `null`      → 打 `sourceEventId`（改整条系列），基线是源记录的 `updatedAt`
   *   - 非 `null`   → 打这个 id（只改这一次），基线是这条例外行自己的 `updatedAt`
   */
  exceptionId: z.uuid().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  /** 地点。**可选填**（理由见 `eventRowSchema.location`）。源记录的属性，每次发生都一样 */
  location: z.string().nullable(),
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
  /**
   * **这条准备是为父日程的哪一次准备的**（锚点 = 那一次的原始时刻）；不是准备时段时恒为 `null`。
   *
   * ⚠️ **必须出现在「发生」对象上**，否则界面上做不出来「这一次的准备时段」：
   * 准备时段是作为普通 item 混在区间查询结果里回来的，客户端手上只有一串
   * `EventOccurrence`；拿不到这个锚点，它就**分不清哪条准备属于哪一次发生**。
   */
  forOccurrenceAt: isoDateTime.nullable(),
  /**
   * **这一次被取消了**（用户按了「这一次不上了」）。
   *
   * ## ⚠️ 为什么它必须出现在「发生」对象上（2026-09-17 加）
   *
   * 在这之前，取消掉的那一次被服务端**直接从展开结果里丢掉** ——
   * 于是**三端都不知道它存在**，界面上也就做不出「恢复这一次」：
   * 用户按了「这一次不上了」，那一次消失，**然后再也回不来**。
   *
   * 现在的口径：**取消的发生照样返回**，由客户端决定怎么处理 ——
   *   - 正常视图（今天页 / 日历页 / 移动端列表）**照旧不显示它**，
   *     所以用户看到的行为**与以前完全一致**
   *   - 但客户端**知道它存在**了，所以能给一个「恢复这一次」的入口
   *
   * 恢复走 `DELETE /events/:id/occurrence`（删掉那条例外行，这一次回归系列）。
   */
  cancelled: z.boolean(),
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
  /** 地点。**可选填**；`null` = 没填（理由见 `eventRowSchema.location`） */
  location: z.string().nullable(),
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
  /** 地点。**可选填**（理由见 `eventRowSchema.location`） */
  location: z.string().max(200).nullish(),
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
  /** 地点。PATCH 语义同 `updateEventRequestSchema.location` */
  location: z.string().max(200).nullable().optional(),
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
// 当前学期（「第几教学周」的唯一依据）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * **当前学期** —— 「第几教学周」的唯一依据。
 *
 * 它由**最近一次成功的同步**写入（数据来自教务课表页内嵌的 `semesters`），
 * 客户端只读。为什么不塞进 `job_runs`：那是**运行留痕**（会被清理/轮转），
 * 而这是**业务数据** —— 今天页每天都要拿它算「第 N 教学周」。
 *
 * ⚠️ **`startDate` 是第 1 周的「周日」**，不是周一。
 * 依据见 `packages/shared/src/fudan/types.ts` 的 `FudanSemester`
 * （复旦三个学期的起始日实测全是周日，课表页也带 `weekStartOnSunday: true`）。
 * 按周一算会让整学期的课错位一天 —— 界面上的「第几周」也会跟着错。
 */
export const currentSemesterSchema = z.object({
  /** 教务侧的学期 id（如 `527`）—— 与事件 `external_id` 的第一段同源 */
  externalId: z.string().min(1),
  /** 如 `2026-2027学年1学期` */
  name: z.string().min(1),
  /** 第 1 周的**周日**（`YYYY-MM-DD`）。**原样保留教务给的值**，不做时区换算 */
  startDate: businessDateSchema,
  /** 学期最后一天（`YYYY-MM-DD`） */
  endDate: businessDateSchema,
  /** 总周数；教务未给时为 `null`（那时不做上界校验，也不猜一个数） */
  weekCount: z.number().int().positive().nullable(),
  /** 这份学期数据是什么时候同步下来的 */
  updatedAt: isoDateTime,
})
export type CurrentSemester = z.infer<typeof currentSemesterSchema>

export const currentSemesterResponseSchema = z.object({
  /**
   * 从没成功同步过 → `null`。
   *
   * 界面据此显示「未设置学期起始日」，**绝不用估算的日期顶替** ——
   * 编一个起始日会让整份周次安静地错位（旧项目正是这么错的）。
   */
  semester: currentSemesterSchema.nullable(),
  cachedAt: isoDateTime,
  schemaVersion: z.number().int().positive(),
})
export type CurrentSemesterResponse = z.infer<typeof currentSemesterResponseSchema>

// ─────────────────────────────────────────────────────────────────────────────
// 同步状态与失败条目（失败可见性 —— 见 ARCHITECTURE.md 安全与数据完整性约定）
// ─────────────────────────────────────────────────────────────────────────────

export const JOB_STATUSES = ['running', 'success', 'partial', 'failed', 'skipped'] as const
export const jobStatusSchema = z.enum(JOB_STATUSES)
export type JobStatus = z.infer<typeof jobStatusSchema>

export const JOB_KINDS = ['daily_sync', 'elearning_dispatch', 'morning_push', 'feishu_poll'] as const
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
 * 同步状态 —— 客户端**必须**能回答三个问题（见 `docs/drafts/数据一致性与任务可靠性设计.md` §3.4）：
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

/**
 * 注册。
 *
 * ⚠️ **2026-09-14 用户定案：`inviteCode` 已去掉**（原：「与环境变量 `INVITE_CODE` 比对」）。
 * 后果要认下：**能访问到这个服务的人都能注册**。本项目是自用/自托管的个人应用，
 * 服务不公开；若将来部署到公网，必须先把这道门加回来。
 *
 * ## 关于「登录与注册合并」——**已作废**
 *
 * 用户曾定案合并成一个 `enter` 入口，**同日又改回来了**，理由（他的原话）：
 * 「登录注册还是要分开，**避免输错用户名**」——
 * 合并之后，用户名打错一个字母不会报错，而是**默默建了一个新账号**，
 * 用户看到空列表会以为「我的数据没了」。这个坑当初就写在下面，
 * 他选择了用**两个明确的动作**来消灭它，而不是靠一个 `created` 提示去补救。
 *
 * 所以 `enterRequestSchema` / `enterResponseSchema` / `POST /auth/enter` **都已删除** ——
 * 留着它们等于「悄悄建新号」那条路还在服务端敞着，与这个决定矛盾。
 *
 * ## ⚠️ 长度约束：**只留「不能为空」**（2026-09-14 用户定案）
 *
 * 原来这里是 `username: min(3).max(64)` / `password: min(8).max(256)`。
 * 用户看过界面后的两步定案：
 *
 *   1. 「至少 3 位 / 至少 8 位这种限制要彻彻底底地去掉」（原话）——
 *      所以**没有 3 位 / 8 位这类门槛**，1 位用户名、1 位密码都能注册；
 *   2. 紧接着他实测到「用户名和密码都不填就直接注册并登录了」，
 *      要求补回「**用户名不能为空**」——与登录页同一句提示。
 *
 * 所以现在两条约束各司其职，**别再把它们混成一件事**：
 *
 *   - `min(1)` = **不能为空**。不是密码策略，是「空用户名不是一个账号」。
 *     没有它，界面上点一下就能建出一个用户名为空的账号，那个账号既没法再登录
 *     （登录页要求非空），也占着唯一索引 —— 是一条死记录。
 *   - `max(64)` / `max(256)` = **防滥用**。请求体里塞一个几十 MB 的字符串
 *     不该被接受（scrypt 要对着它算）。它同样不是密码策略。
 *   - **中间没有任何下限**：`1` 与 `64` 之间随便多少位都收。这一条是用户要的，
 *     别按「密码至少 8 位」那套习惯加回去。
 *
 * 提示文案与 `loginRequestSchema` **逐字一致**（都是「用户名不能为空」/
 * 「密码不能为空」），这样界面上两条路给出的是同一句话。
 *
 * ## 为什么这次只改了这一个文件就够
 *
 * 这条规则**只有一份事实源**，就是这里：
 *   - 服务端 `routes/auth.ts` 是 `zValidator('json', registerRequestSchema, …)`，
 *     没有第二处判断（`apps/server/src/**` 里搜不到任何长度检查）；
 *   - 假数据源 `mockApiClient.register` 也直接过这份 schema；
 *   - 数据库 `users.username` / `users.password_hash` 是 `text`，**没有长度约束**
 *     （见 `apps/server/src/db/schema.ts`），所以不需要迁移。
 */
export const registerRequestSchema = z.object({
  /** 非空（同一句文案与登录一致）+ 上限 64（防滥用，不是密码策略） */
  username: z.string().min(1, '用户名不能为空').max(64),
  /** 非空 + 上限 256（防滥用）。**中间没有下限**：1 位密码也收 */
  password: z.string().min(1, '密码不能为空').max(256),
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
  /**
   * **会话 token** —— 原生端（Android）用它，存 `expo-secure-store`。
   *
   * ## ⚠️ 2026-09-14 补上的缺口
   *
   * `routes/auth.ts` 的注释一直写着「同时写 Cookie **并**在响应体里带 `token`
   * （`__token` 字段）」，**但代码里没有** —— 那里 `parse({ user, expiresAt })`
   * 只传了两个字段，token 根本没进响应体。于是 Android 那条路**根本拿不到 token**，
   * 「用 `expo-secure-store` 存会话」这套设计是死的。这里补上。
   *
   * ## 如实说明的取舍
   *
   * 把 token 放进响应体，等于**任何能读到响应体的脚本也能拿到它** ——
   * 对 Web 来说，`httpOnly` 那道防线就**形同虚设**了。
   * 项目仍然选择「两端都给」（`routes/auth.ts`：「服务端不该猜调用方是哪一端」），
   * 代价是 **Web / 桌面必须自己保证忽略它**：不许存进 `localStorage` / `sessionStorage`
   * 这类可读位置，浏览器端只依赖 Cookie。
   */
  token: z.string().min(1),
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
// 凭据（复旦教务）—— 2026-09-14 新增
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 存复旦凭据。
 *
 * ## 只进不出（这是这一组契约最重要的一条）
 *
 * 密码**永远不在任何响应里出现**，连「已保存的密码」都不给回显 ——
 * 与 `currentUserSchema` 那句「没有 `password_hash`，也永远不会有」是同一条纪律。
 * 所以读接口返回的是**状态**，不是值：
 * 「配了没有 / 什么时候更新的」，就这两件事。
 *
 * ## 为什么单独一个接口而不是塞进「设置」
 *
 * 凭据要**加密落库**（`credentials.encrypted_payload`，AES-256-GCM，密钥来自
 * `CREDENTIAL_MASTER_KEY`），这条链路的读写、校验、错误语义都和普通设置不是一回事；
 * 混在一起会让「哪些字段是敏感的」变得靠记忆维持。
 */
export const putFudanCredentialRequestSchema = z.object({
  /** 学号（教务用的是学号，不是用户名） */
  username: z.string().min(1, '学号不能为空').max(64),
  password: z.string().min(1, '密码不能为空').max(256),
})
export type PutFudanCredentialRequest = z.infer<typeof putFudanCredentialRequestSchema>

/**
 * 凭据状态。**只有「有没有」和「什么时候更新的」** ——
 * 故意**不含** `username`：它不是秘密，但「回显凭据的任何一个字段」会让
 * 「只进不出」这条纪律变成「除了密码都出」，而那种边界迟早会被越过。
 */
export const credentialStatusSchema = z.object({
  kind: z.literal('fudan'),
  configured: z.boolean(),
  /** 最后写入时刻；没配过则为 `null` */
  updatedAt: isoDateTime.nullable(),
})
export type CredentialStatus = z.infer<typeof credentialStatusSchema>

export const credentialStatusResponseSchema = z.object({ credential: credentialStatusSchema })
export type CredentialStatusResponse = z.infer<typeof credentialStatusResponseSchema>

/** 删除凭据的响应 —— 删完就是「没配」，不返回别的东西 */
export const deleteCredentialResponseSchema = z.object({ ok: z.literal(true) })
export type DeleteCredentialResponse = z.infer<typeof deleteCredentialResponseSchema>

/** AI 密钥只写入，读取接口只返回配置状态。 */
export const putAiCredentialRequestSchema = z.strictObject({
  apiKey: z.string().trim().min(1, 'API key 不能为空').max(512),
})
export type PutAiCredentialRequest = z.infer<typeof putAiCredentialRequestSchema>
export const aiCredentialStatusSchema = credentialStatusSchema.extend({ kind: z.literal('ai') })
export type AiCredentialStatus = z.infer<typeof aiCredentialStatusSchema>
export const aiCredentialStatusResponseSchema = z.object({ credential: aiCredentialStatusSchema })

/** 只读接入端点；写入任务及持久对话使用后续独立契约。 */
export const agentQueryRequestSchema = z.strictObject({
  message: z.string().trim().min(1).max(8_000),
})
export const agentQueryResponseSchema = z.object({
  mode: z.literal('read_only'),
  status: z.enum(['completed', 'limited']),
  model: z.string(),
  text: z.string(),
  tools: z.array(z.object({ name: z.string(), input: z.unknown(), output: z.unknown() })),
  usage: z.object({
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    totalTokens: z.number().int().nonnegative().nullable(),
  }),
})
export type AgentQueryResponse = z.infer<typeof agentQueryResponseSchema>

/** 一份完整日程变更清单；身份由会话绑定，新建 id 由服务端生成。 */
export const eventCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), id: z.uuid(), input: createEventRequestSchema }),
  z.strictObject({ kind: z.literal('update'), id: z.uuid(), input: updateEventRequestSchema }),
  z.strictObject({ kind: z.literal('delete'), id: z.uuid(), clientUpdatedAt: isoDateTime }),
  z.strictObject({
    kind: z.literal('patch_occurrence'),
    id: z.uuid(),
    input: occurrencePatchRequestSchema,
  }),
  z.strictObject({
    kind: z.literal('reset_occurrence'),
    id: z.uuid(),
    input: occurrenceDeleteRequestSchema,
  }),
])
export type EventCommand = z.infer<typeof eventCommandSchema>
/** 新类别显式标记；无 entity 的历史命令仍严格按日程读取。 */
export const itemCommandSchema = z.union([
  eventCommandSchema,
  z.discriminatedUnion('kind', [
    z.strictObject({
      entity: z.literal('task'),
      kind: z.literal('create'),
      id: z.uuid(),
      input: createTaskRequestSchema.strict(),
    }),
    z.strictObject({
      entity: z.literal('task'),
      kind: z.literal('update'),
      id: z.uuid(),
      input: updateTaskRequestSchema.strict(),
    }),
    z.strictObject({
      entity: z.literal('task'),
      kind: z.literal('delete'),
      id: z.uuid(),
      clientUpdatedAt: isoDateTime,
    }),
  ]),
  z.discriminatedUnion('kind', [
    z.strictObject({
      entity: z.literal('goal'),
      kind: z.literal('create'),
      id: z.uuid(),
      input: createGoalRequestSchema.strict(),
    }),
    z.strictObject({
      entity: z.literal('goal'),
      kind: z.literal('update'),
      id: z.uuid(),
      input: updateGoalRequestSchema.strict(),
    }),
    z.strictObject({
      entity: z.literal('goal'),
      kind: z.literal('delete'),
      id: z.uuid(),
      clientUpdatedAt: isoDateTime,
    }),
  ]),
])
export type ItemCommand = z.infer<typeof itemCommandSchema>
export function isEventCommand(command: ItemCommand): command is EventCommand {
  return !('entity' in command)
}
const eventStateSchema = z.object({
  event: eventRowSchema,
  deleted: z.boolean(),
  cancelled: z.boolean(),
})
const taskStateSchema = z.object({
  entity: z.literal('task'),
  task: taskRowSchema,
  deleted: z.boolean(),
})
const goalStateSchema = z.object({
  entity: z.literal('goal'),
  goal: goalRowSchema,
  deleted: z.boolean(),
})
/** 方案工具的公开输出；次数仅对应明确列出的核对区间。 */
export const agentPlanPreviewSchema = z.object({
  saved: z.literal(false),
  preview: z.array(
    z.union([
      z.object({
        event: eventRowSchema,
        deleted: z.boolean(),
        cancelled: z.boolean(),
        checkedFrom: isoDateTime.nullable(),
        checkedTo: isoDateTime.nullable(),
        occurrenceCount: z.number().int().nonnegative(),
        firstStarts: z.array(isoDateTime),
      }),
      taskStateSchema,
      goalStateSchema,
    ]),
  ),
})
export type AgentPlanPreview = z.infer<typeof agentPlanPreviewSchema>
export const agentPlanRequestSchema = z.strictObject({
  plan: z.array(itemCommandSchema).min(1).max(30),
  clientUpdatedAt: isoDateTime,
})
export type AgentPlanRequest = z.infer<typeof agentPlanRequestSchema>
export const agentApplyRequestSchema = z.strictObject({ clientUpdatedAt: isoDateTime })
export const agentEditRequestSchema = z.strictObject({
  requestId: z.uuid(),
  message: z.string().trim().min(1).max(8_000),
  plan: z.array(itemCommandSchema).min(1).max(30),
})
export type AgentEditRequest = z.infer<typeof agentEditRequestSchema>

export const agentTaskStatusSchema = z.enum([
  'running',
  'needs_input',
  'preview',
  'verified',
  'verification_pending',
  'failed',
  'stopped',
  'interrupted',
  'undone',
])
export const agentTaskMessageSchema = z.strictObject({
  requestId: z.uuid(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  mode: z.enum(['preview', 'execute']).optional(),
  schoolAccess: z.literal('stored').optional(),
  conversationId: z.uuid().optional(),
  workItemId: z.uuid().optional(),
  executionTarget: z
    .strictObject({ deviceId: z.uuid(), workspaceId: z.uuid() })
    .nullable()
    .optional(),
  attachments: z.array(agentArtifactSchema).optional(),
})
export const agentTaskRequestSchema = z.strictObject({
  requestId: z.uuid(),
  message: z.string().trim().min(1).max(8_000),
  mode: z.enum(['preview', 'execute']),
  // 入口只能收窄这次请求，不能通过字段授予额外权限。
  schoolAccess: z.literal('stored').optional(),
  conversationId: z.uuid().optional(),
  workItemId: z.uuid().optional(),
  executionTarget: z
    .strictObject({ deviceId: z.uuid(), workspaceId: z.uuid() })
    .nullable()
    .optional(),
  attachments: z.array(z.uuid()).optional(),
})
export const agentActivitySchema = z.object({
  id: z.uuid(),
  at: isoDateTime,
  kind: z.enum([
    'started',
    'tool_started',
    'tool_completed',
    'tool_failed',
    'reply',
    'reasoning',
    'saving',
    'verified',
    'completed',
    'failed',
    'stopped',
    'undone',
  ]),
  label: z.string(),
  toolCallId: z.string().optional(),
  step: z.number().int().nonnegative().optional(),
  details: z.unknown().optional(),
})
export type AgentActivity = z.infer<typeof agentActivitySchema>
export const agentTaskSchema = z.object({
  id: z.uuid(),
  conversationId: z.uuid().nullable().optional(),
  workItemId: z.uuid().nullable().optional(),
  workRevision: z.number().int().positive().optional(),
  summary: z.string().nullable().optional(),
  memoryVersions: z
    .array(z.object({ id: z.uuid(), version: z.number().int().positive() }))
    .optional(),
  superseded: z.boolean().optional(),
  source: z.literal('feishu').optional(),
  status: agentTaskStatusSchema,
  mode: z.enum(['preview', 'execute']),
  messages: z.array(agentTaskMessageSchema),
  permissions: z.array(agentPermissionSchema).optional(),
  automation: agentAutomationStateSchema.nullable().optional(),
  schoolSubmissions: z.array(agentSchoolSubmissionSchema).optional(),
  schoolIntake: schoolIntakeCardSchema.nullable().optional(),
  artifacts: z.array(agentArtifactSchema).optional(),
  activity: z.array(agentActivitySchema),
  plan: z.array(itemCommandSchema).nullable(),
  preview: agentPlanPreviewSchema.shape.preview.nullable().default(null),
  changes: z.array(
    z.union([
      z.object({ before: eventStateSchema.nullable(), after: eventStateSchema }),
      z.object({ before: taskStateSchema.nullable(), after: taskStateSchema }),
      z.object({ before: goalStateSchema.nullable(), after: goalStateSchema }),
    ]),
  ),
  changedEventIds: z.array(z.uuid()),
  changedItems: z
    .array(z.object({ entity: z.enum(['event', 'task', 'goal']), id: z.uuid() }))
    .optional(),
  committedAt: isoDateTime.nullable(),
  error: z.string().nullable(),
  result: agentQueryResponseSchema
    .omit({ mode: true })
    .extend({ feishuChanges: agentFeishuChangesSchema.optional() })
    .nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
})
export const agentTaskResponseSchema = z.object({ task: agentTaskSchema })
export type AgentTask = z.infer<typeof agentTaskSchema>
export type AgentTaskRequest = z.infer<typeof agentTaskRequestSchema>
export const agentConversationQuerySchema = z.object({
  conversationId: z.uuid().optional(),
  before: z.uuid().optional(),
  search: z.string().trim().min(1).max(200).optional(),
})
export const agentConversationResponseSchema = z.object({
  tasks: z.array(agentTaskSchema),
  nextBefore: z.uuid().nullable(),
})
export type AgentConversationQuery = z.infer<typeof agentConversationQuerySchema>
export type AgentConversationResponse = z.infer<typeof agentConversationResponseSchema>
export * from './agentMemory.js'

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
export * from './agentAutomation.js'
export * from './agentSchool.js'
export * from './feishu.js'
