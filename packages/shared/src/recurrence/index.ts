import type { EventRow } from '../contracts/index.js'

/**
 * 重复规则展开 —— **全项目唯一**做「RRULE 字符串 → 具体发生次数」的地方。
 *
 * ⚠️ **为什么放在 `packages/shared` 而不是服务端**
 *
 * 服务端要展开（区间查询 `GET /events?from&to` 必须包含重复日程的第 2 次以后发生 ——
 * 旧项目正是这里没做，导致重复日程除首次外一条都查不到）。
 * 客户端**也要**展开：客户端按年/月缓存 `EventRow[]`，界面要显示某一天有什么，
 * 必须在本地算出发生次数，不能每翻一页就请求服务端。
 * 若两边各写一遍，两边的展开结果迟早不一致 —— 那就是「同一件事有两个答案」。
 *
 * ⚠️ **库选型**：`rrule-temporal` 2.2.5（见 `docs/重复规则库选型.md`）。
 * 只在本模块内 import 该库；其他模块一律通过本模块的函数使用，
 * 这样将来换库只改这一个文件。
 *
 * ⚠️ **一处实测修订（P1，2026-09-13）—— 用法与选型文档记的不一样，必须按这里来**
 *
 * 选型文档 D2 的结论是「`DTSTART` 存固定偏移 `+0800`，不写 `TZID=`，以绕开
 * Hermes 的 `Intl` 风险」。**意图正确，但做法不成立**，实测证据：
 *
 * | 写法 | 首次发生的 epoch | 结果 |
 * |---|---|---|
 * | `DTSTART:20260302T090000+0800`（不传 `tzid`） | 北京 09:00 被当成 **UTC** 09:00 | ❌ **整体晚 8 小时** |
 * | `DTSTART;TZID=Asia/Shanghai:20260302T090000` | 正确 | ✅ 但用了命名时区 |
 * | `DTSTART:20260302T090000+0800` + **`tzid: '+08:00'`** | 正确 | ✅ **且完全不用 `Intl`** |
 *
 * **所以正确写法是：RRULE 字符串里的 `DTSTART` 按选型文档存固定偏移，
 * 同时在展开时把 `tzid` 参数传成同值的固定偏移段（`'+08:00'`）。**
 *
 * 两个经实测确认的性质：
 *
 * 1. `tzid: '+08:00'` 是**纯算术固定偏移**，不查时区库、不碰 `Intl` ——
 *    实测把 `Intl.DateTimeFormat` 打桩计数，调用次数为 **0**。
 *    跨日星期判定（北京周一 00:30，UTC 侧是周日 16:30）与 `Asia/Shanghai`
 *    **epoch 完全一致**。→ D2 想绕开的那个风险，这样绕是对的。
 * 2. `tzid` 传非法值会**抛错**（`Out-of-bounds offset` / `Invalid time zone`），
 *    不会静默退化。所以**不要**给 `tzid` 加兜底。
 *
 * ⚠️ **另一个必须防的坑**：`DTSTART` 结尾若写成 `Z`，库会**按 UTC 解释**
 * （`20260302T090000Z` → 北京 17:00，静默漂移 8 小时）。
 *
 * **所以 `events.rrule` 只存规则部分，不存 `DTSTART`**（`DTSTART` 与
 * `start_at` / `tzid` 是同一件事的两种表示，存两份必然漂移）。展开时由本模块
 * 从 `start_at` + `fixedOffsetSegmentFor(tzid, …)` 现场拼出 `DTSTART` 再交给库。
 *
 * 作为防御，若传进来的 `rrule` 里**确实带了** `DTSTART`，则必须校验它声明的时刻
 * 与源记录 `startAt` 一致；不一致就抛错，**不允许静默按某种解释跑下去**。
 */

/** 展开窗口。`start` 含、`end` **不含**（半开区间，与数据库查询口径一致） */
export interface ExpansionWindow {
  start: Date
  end: Date
}

/**
 * 从 IANA 时区标识得到**该规则期间恒定**的固定偏移段（形如 `'+08:00'`），
 * 供 `expandOccurrences` 作为 RRULE 库的 `tzid` 使用。
 *
 * 步骤（三步都必须做，缺一步就会出错）：
 *   1. 取该时区在 `[from, to)` 内的偏移。用 `createBusinessTimeZone(tzid)`，
 *      **不自己拼字符串**（业务时区换算只允许一处）。
 *   2. 用 `isFixedOffsetZone(from, to)` 确认期间**没有跳变**。
 *      有跳变（如 `America/New_York`）→ **抛 `RecurrenceError`**。
 *      理由：固定偏移段只能表达没有夏令时的时区；拿一个会变的偏移当常量用，
 *      会让部分发生时刻整体漂移 —— 那是造数据，不是降级。
 *   3. 返回 `offsetSegment(from)` 的结果。
 *
 * @throws {RecurrenceError} 该时区在 `[from, to)` 内存在 UTC 偏移跳变时
 */
export function fixedOffsetSegmentFor(tzid: string, from: Date, to: Date): string {
  throw new RecurrenceError(
    `fixedOffsetSegmentFor 尚未实现（P1-A 交付）：时区 ${tzid}，` +
      `区间 ${from.toISOString()} – ${to.toISOString()}`,
    { rrule: null },
  )
}

/**
 * 展开结果 —— 一次具体发生。
 *
 * `startAt` 而非 `dtstart`：这是**某一次发生**的时刻，不是重复规则的首发时刻。
 */
export interface ExpandedOccurrence {
  startAt: Date
  /** 这一次发生的时长（分钟）。等于源记录的 `durationMin` */
  durationMin: number
}

/**
 * 展开一个日程记录在窗口内的全部发生。
 *
 * ## 输入形态（三种，必须都支持）
 *
 * | `startAt` | `durationMin` | `rrule` | 行为 |
 * |---|---|---|---|
 * | `null` | `null` | `null` | 返回 `[]` —— 这是「数据源明确没有时间」的合法状态（如只有 DDL 的待办派生的日程），**不是错误** |
 * | 有值 | 有值 | `null` | 不重复：与窗口相交则返回 1 条，否则 `[]` |
 * | 有值 | 有值 | 有值 | 按规则展开，只枚举窗口内的发生 |
 *
 * `startAt` 与 `durationMin` 的配对已由数据库 `ck_events_time_pair` 保证，
 * 但本函数**不假设**调用方一定来自数据库：配对不成立时抛错，不猜。
 *
 * ## 判定口径：与窗口**相交**，不是「起点落在窗口内」
 *
 * 一个从窗口前一天开始、延续到窗口内的日程**属于这个窗口**。
 * 只比 `startAt` 会漏掉它 —— 调研草稿里就写错过一次
 * （见 `docs/客户端主干与鉴权设计.md` §8.2 的修订）。
 * 重复发生的判定同理：按**这次发生的结束时刻**是否超过窗口起点来算。
 *
 * ## 失败语义（铁律：绝不降级顶替）
 *
 * | 情形 | 行为 |
 * |---|---|
 * | `rrule` 字符串无法解析 | **抛错**（带原始字符串）。不返回 `[]`、不当作「不重复」 |
 * | `rrule` 缺 `DTSTART` | **抛错**。没有首发的重复规则无法确定相位，猜一个等于造数据 |
 * | `DTSTART` 声明的时刻与源记录 `startAt` 不一致 | **抛错**。两者必须指的是同一时刻，否则整条规则错位 |
 * | `tzid` 无法解析为固定偏移段 | **抛错**。不兜底成 `+00:00`（那会让所有发生时刻整体漂移） |
 * | 展开结果非严格递增或出现重复 | **抛错**。这是库或本模块的 bug，静默去重会掩盖它 |
 * | 展开次数撞上库的上限 | **抛错**。返回被截断的结果＝悄悄少给数据 |
 *
 * @param event 源记录。只读取 `id` / `startAt` / `durationMin` / `rrule` / `tzid` 五个字段
 * @param window 展开窗口（半开区间：含 `start`、不含 `end`）。
 *               **必须有上界** —— 无穷规则配无上界展开会一直算下去，
 *               所以这里不给「省略上界」这个选项。
 * @throws {RecurrenceError} 规则非法或展开结果自相矛盾时
 */
export function expandOccurrences(
  event: Pick<EventRow, 'id' | 'startAt' | 'durationMin' | 'rrule' | 'tzid'>,
  window: ExpansionWindow,
): ExpandedOccurrence[] {
  throw new RecurrenceError(
    `expandOccurrences 尚未实现（P1-A 交付）：事件 ${event.id}（时区 ${event.tzid}），` +
      `窗口 ${window.start.toISOString()} – ${window.end.toISOString()}`,
    { eventId: event.id, rrule: event.rrule },
  )
}

/**
 * 展开错误 —— 带**原始信息**，便于落 `ingest_failures` 或直接给人看。
 *
 * 为什么不用普通 `Error`：铁律要求「把原始出错内容交给人」，
 * 而调用方需要知道**是哪条记录的哪个规则**出的问题，好定位。
 */
export class RecurrenceError extends Error {
  /** 出问题的日程 id（手动展开时可能没有） */
  readonly eventId: string | null
  /** 原始 RRULE 字符串（可能很长，调用方负责按 4 KB 截断后再落库） */
  readonly rrule: string | null

  constructor(message: string, options: { eventId?: string | null; rrule?: string | null }) {
    super(message)
    this.name = 'RecurrenceError'
    this.eventId = options.eventId ?? null
    this.rrule = options.rrule ?? null
  }
}
