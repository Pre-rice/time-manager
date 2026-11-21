import { RRuleTemporal } from 'rrule-temporal'
import { createBusinessTimeZone } from '../time/index.js'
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
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 实测补充（P1，2026-09-13，本次实现时用真实库跑出来的，不是推测）
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * | 实测项 | 结果 | 对本模块的影响 |
 * |---|---|---|
 * | 缺 `DTSTART` 时给垃圾规则串 | 报 `dtstart is required` —— **真正的解析错误被掩盖** | 所以本模块**总是自己拼 `DTSTART`**，绝不把「缺 DTSTART」留给库去发现 |
 * | 有 `DTSTART` + 垃圾规则 | 报 `RRULE must include FREQ` | 这才是可用的错误信息 |
 * | `DTSTART` 写两次 | **静默取第一个**，不报错 | 必须自己检出重复，否则「哪个算数」变成库的实现细节 |
 * | 无法解析的小节（如 `X-BOGUS:1`） | **静默忽略** | 同上：本模块只接受 `DTSTART` 与 `RRULE` 两种行，其余行一律抛错 |
 * | 无穷规则 `all()` | 抛 `all() requires iterator when no COUNT/UNTIL` | 用 `between()`，不用 `all()` |
 * | 无穷规则 + `between(窗口)` | 有界且快（周规则 1 ms、年规则 2 ms、秒规则 11 条 0 ms） | 窗口查询是安全的，无需 `maxIterations` 逃生阀 |
 * | `COUNT` 与 `UNTIL` 同时存在 | 取**交集**（两者都生效） | 合成 `UNTIL` 时若原规则已有 `COUNT`，不会把 `COUNT` 顶掉 |
 * | `between(a, b, false)` | 两端**都不含** | 窗口半开语义要自己去重算（见下） |
 * | 展开出的时刻 | `ZonedDateTime`，有 `epochMilliseconds` / `toPlainDateTime()` / `offset` | 取 `epochMilliseconds` 建 `Date`，不解析字符串 |
 *
 * ⚠️ **一处规格修正（见下文 `expandOccurrences` 的「向前补窗」一段）**：
 * 文档原写「`rrule` 缺 `DTSTART` → 抛错」与「总是自己拼 `DTSTART`」是矛盾的。
 * 实际实现取后者：**缺了是我们自己补，带了则校验一致性**。理由见该段。
 */

/** 展开窗口。`start` 含、`end` **不含**（半开区间，与数据库查询口径一致） */
export interface ExpansionWindow {
  start: Date
  end: Date
}

/** 一分钟的毫秒数 */
const MS_PER_MINUTE = 60_000

/**
 * `FREQ` × `INTERVAL` → 相邻两次发生之间的**最大间隔**（毫秒）。
 *
 * 用途只有一个：窗口查询时**向前补窗**（见 `expandOccurrences`）。
 * 依据是 RFC 5545 §3.3.10 —— 展开结果按时间升序、且相邻两次的间隔
 * 不超过一个「频率周期」（`FREQ` 乘以 `INTERVAL`）。`BYxxx` 只会让
 * 某个周期内**更密**，或让某些周期为空，但**不会超过一个周期**。
 *
 * 日历年月按 31 天算 —— 这是刻意的**上界**（补多不会错，补少会漏）。
 */
const FREQ_MAX_GAP_MS: Record<string, number> = {
  SECONDLY: 1_000,
  MINUTELY: MS_PER_MINUTE,
  HOURLY: 60 * MS_PER_MINUTE,
  DAILY: 24 * 60 * MS_PER_MINUTE,
  WEEKLY: 7 * 24 * 60 * MS_PER_MINUTE,
  // 月份/年份长度不一，取上界而不是平均值
  MONTHLY: 31 * 24 * 60 * MS_PER_MINUTE,
  YEARLY: 366 * 24 * 60 * MS_PER_MINUTE,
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
  // createBusinessTimeZone 对非法 tzid 会**立即抛错**（不静默退化为 UTC），
  // 这里不 catch —— 「配置写错了」和「规则算不出来」是两类问题，
  // 前者应当以原始错误冒泡，不该被包装成 RecurrenceError 让人以为是数据问题。
  const zone = createBusinessTimeZone(tzid)

  if (!zone.isFixedOffsetZone(from, to)) {
    throw new RecurrenceError(
      `时区 ${tzid} 在 ${from.toISOString()} – ${to.toISOString()} 期间存在 UTC 偏移跳变` +
        `（夏令时）。重复展开依赖「整个规则期间偏移恒定」，` +
        `拿一个会变的偏移当常量用会让部分发生时刻整体漂移 —— ` +
        `本项目不支持把有夏令时的时区按固定偏移展开。`,
      { rrule: null },
    )
  }

  return zone.offsetSegment(from)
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
  /**
   * **这一次的原始时刻** —— 例外行的锚点。
   *
   * 规则直接展开出来的发生，它等于 `startAt`；被例外替换掉之后，
   * `startAt` 是新时刻，而它**仍然是原始时刻**（所以 `applyExceptions`
   * 之后再做一次合并也能匹配上，而且 `occurrenceId` 不会变）。
   */
  recurrenceAt: Date
  /**
   * 覆盖这一次的那条**例外行**的 id；`null` = 这一次是规则直接生成的。
   *
   * 由 `applyExceptions()` 填。规则展开本身给不出它 —— 库不知道例外的存在。
   */
  exceptionId: string | null
  /**
   * **这一次被取消了**（「这一次不上了」）。
   *
   * ## ⚠️ 2026-09-17：它从「被丢掉」改成了「照样返回、打上标记」
   *
   * 在这之前，取消的那一次在 `applyExceptions()` 里是 `continue` —— **直接从结果里消失**。
   * 后果是三端**根本不知道它存在**，于是界面上做不出「恢复这一次」：
   * 用户按了「这一次不上了」，那一次就**再也回不来**。
   *
   * 现在照样返回，**保留它原本的时刻与时长**（不是取消那条例外行的 ——
   * 那条例外行的 `startAt` / `durationMin` 都是 null，而成对校验要求时长必须为正）。
   * 所以这个条目的语义是「**那一次发生，它被取消了**」，而不是「一条没有时间的记录」。
   *
   * **客户端负责把它从正常视图里滤掉** —— 用户看到的行为与以前完全一致，
   * 只是多了一个可以「恢复」的入口（走 `DELETE /events/:id/occurrence`）。
   */
  cancelled: boolean
}

/**
 * 一条例外行 —— **只声明合并需要的字段**。
 *
 * 刻意不 import `contracts`：本模块是纯函数、不依赖契约包，
 * 这样服务端、Web 的假数据源、移动端才能共用同一份实现
 * （「同一逻辑只写一处」是这个项目的既有纪律，见 `docs/架构复核.md`）。
 */
export interface OccurrenceException {
  /** 例外行的 id */
  id: string
  /**
   * **锚点**：被它替换的那一次的**原始**时刻。
   *
   * 用原始时刻而不是新时刻 —— 挪走一次之后锚点不变，
   * `<源id>@<原始时刻>` 这个 `occurrenceId` 也就不会变。
   */
  recurrenceAt: Date
  /** `true` = 这一次不上了（其余字段忽略） */
  cancelled: boolean
  /** 例外行自己的时刻与时长（`cancelled` 时忽略） */
  startAt: Date
  durationMin: number
}

/** `applyExceptions()` 的结果 */
export interface ApplyExceptionsResult {
  occurrences: ExpandedOccurrence[]
  /**
   * **锚点对不上任何一次发生**的例外行 id。
   *
   * 什么时候会这样：教务把整门课挪了时间 / 用户改了系列的「从」——
   * 规则变了之后，原来那个原始时刻不再被枚举出来。
   *
   * ⚠️ **必须把这个列表交出去让上层报冲突**，不能吞掉：
   * 那条例外行的数据还在库里，但用户已经看不到它了
   * （「显示不出来」和「不存在」在界面上没有区别，而它们不是一回事）。
   * 上层**不得自动重锚** —— 按第 N 次重锚在周次变了之后会错配，那是造数据。
   */
  staleExceptionIds: string[]
}

/**
 * 把例外行合并进展开结果。
 *
 * ## 三件事
 *
 * | 例外的状态 | 结果 |
 * |---|---|
 * | `cancelled` | 那一次**丢掉** |
 * | 有覆盖 | 那一次被**整条替换**（用例外行自己的 `startAt` / `durationMin`） |
 * | 锚点对不上 | 不动发生列表，把 id 收进 `staleExceptionIds` |
 *
 * ## 为什么是「整条替换」而不是「逐字段覆盖」
 *
 * 例外行是一条**完整的 `events` 行**（建时从系列拷一份，然后改）。
 * 「逐字段覆盖」表达不了「这一次地点为空」—— `null` 已经被"继承系列"占用了，
 * 只能再给每个字段配一个 flag，或者上 JSONB。CalDAV / Google 用的也是整条替换。
 *
 * ## 锚点匹配用**时刻相等**，不是"第几次"
 *
 * 序号会错（`EXDATE` 一插，后面全移位），时刻不会。
 */
export function applyExceptions(
  occurrences: readonly ExpandedOccurrence[],
  exceptions: readonly OccurrenceException[],
): ApplyExceptionsResult {
  if (exceptions.length === 0) {
    // 绝大多数日程没有例外 —— 这条快路径让它们零成本
    return {
      occurrences: occurrences.map((o) =>
        o.exceptionId === null ? o : { ...o, exceptionId: null },
      ),
      staleExceptionIds: [],
    }
  }

  const byAnchor = new Map<number, OccurrenceException>()
  for (const exception of exceptions) {
    const key = exception.recurrenceAt.getTime()
    if (byAnchor.has(key)) {
      // 同一锚点两条例外 = 数据错误。不猜哪条算数，直接抛。
      throw new RecurrenceError(
        `同一次发生上挂了多条例外行（锚点 ${exception.recurrenceAt.toISOString()}）。` +
          `哪一条算数是数据问题，本模块不替它选。`,
        { rrule: null },
      )
    }
    byAnchor.set(key, exception)
  }

  const merged: ExpandedOccurrence[] = []
  const matched = new Set<number>()

  for (const occurrence of occurrences) {
    // 例外的锚点是**原始时刻**；合并之后 `startAt` 可能已经变了，
    // 所以匹配要用 `recurrenceAt`（没有它时就是 `startAt` 自己）。
    const anchor = occurrence.recurrenceAt.getTime()
    const exception = byAnchor.get(anchor)

    if (exception === undefined) {
      merged.push(occurrence.cancelled ? { ...occurrence, cancelled: false } : occurrence)
      continue
    }
    matched.add(anchor)
    /*
     * 「这一次不上了」—— ⚠️ **2026-09-17 起不再丢掉它**。
     *
     * 原来这里是 `continue`，那一次直接从结果里消失，于是三端不知道它存在、
     * 界面上做不出「恢复这一次」。现在**保留发生原本的时刻与时长、只打上取消标记**。
     *
     * 为什么用 `occurrence` 而不是例外行的 `startAt` / `durationMin`：
     * 取消那条例外行的这两个字段都是 `null`（它只表达"不上"，不表达"什么时候"），
     * 而契约要求时长必须为正 —— 拿它的值会直接违反成对校验。
     * 语义上也更对：取消的是**那一次发生**，它本来是什么时候、多久，都还成立。
     */
    merged.push({
      startAt: exception.cancelled ? occurrence.startAt : exception.startAt,
      // 锚点仍是**原始**时刻 —— 所以重复合并、以及 occurrenceId 都稳定
      recurrenceAt: exception.recurrenceAt,
      durationMin: exception.cancelled ? occurrence.durationMin : exception.durationMin,
      exceptionId: exception.id,
      cancelled: exception.cancelled,
    })
  }

  const staleExceptionIds: string[] = []
  for (const [anchor, exception] of byAnchor) {
    if (!matched.has(anchor)) staleExceptionIds.push(exception.id)
  }

  return { occurrences: merged, staleExceptionIds }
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
 * （见 `docs/drafts/客户端主干与鉴权设计.md` §8.2 的修订）。
 * 重复发生的判定同理：按**这次发生的结束时刻**是否超过窗口起点来算。
 *
 * ## 「向前补窗」—— 一次发生可能**起点在窗口之前**
 *
 * 光用 `between(window.start, window.end)` 会漏掉「起点在窗口前、结束在窗口内」
 * 的那次发生：库只按起点过滤，看不到它。
 *
 * 所以要向前多取一段。取多长？**一个频率周期**（`FREQ` × `INTERVAL`）就是上界：
 * RFC 5545 §3.3.10 规定展开结果的时间间隔不超过一个周期，`BYxxx` 只会更密。
 * 所以窗口起点往前推一个周期，就能保证所有可能相交的发生都被枚举到，
 * 再按「与窗口相交」过滤一次即可。
 *
 * 用「一个周期」而不是「`durationMin`」：长日程配稀疏规则时（例如时长一个月的
 * 日程，配上每季度一次的规则），`durationMin` 与周期的较大者才是真正的上界。
 * 这里两者取大。
 *
 * ## 失败语义（铁律：绝不降级顶替）
 *
 * | 情形 | 行为 |
 * |---|---|
 * | `rrule` 字符串无法解析 | **抛错**（带原始字符串）。不返回 `[]`、不当作「不重复」 |
 * | `rrule` 缺 `DTSTART` | **本模块自己拼**（见下），不抛错、不算失败 |
 * | `rrule` 带的 `DTSTART` 与源记录 `startAt` 不一致 | **抛错**。两者必须指的是同一时刻，否则整条规则错位 |
 * | `rrule` 带了 `DTSTART` 但用的偏移与业务时区不符 | **抛错**。那说明写入方按别的偏移算过，静默按我们的偏移重算会整体错位 |
 * | `rrule` 里有两行 `DTSTART`、两行 `RRULE`、或出现其他小节 | **抛错**。库对这些是**静默忽略/取第一个**的，等于让「哪条算数」变成库的实现细节 |
 * | `rrule` 里没有 `FREQ` | **抛错**。没有频率的规则没有意义 |
 * | `tzid` 无法解析为固定偏移段 | **抛错**。不兜底成 `+00:00`（那会让所有发生时刻整体漂移） |
 * | 展开结果非严格递增或出现重复 | **抛错**。这是库或本模块的 bug，静默去重会掩盖它 |
 * | `FREQ=SECONDLY` | **抛错**。日程场景下没有意义，且是「误写规则把函数拖死」的最短路径 |
 *
 * ## 为什么「缺 `DTSTART`」不抛错（**对原规格的一处修正**）
 *
 * 原规格写的是「`rrule` 缺 `DTSTART` → **抛错**：没有首发的重复规则无法确定相位，
 * 猜一个等于造数据」。这条与「`events.rrule` 只存规则部分，不存 `DTSTART`」
 * **直接矛盾** —— 按后者，所有正常的重复日程都不带 `DTSTART`，
 * 那条规则会让全部重复日程都查不出来。
 *
 * 而且实测发现「缺 `DTSTART`」这条错误会**掩盖真正的错误**：
 * 传一个垃圾规则串，库报的是 `dtstart is required` 而不是「规则解析失败」——
 * 抱着「必填」的思路写，会把解析 bug 伪装成数据 bug。
 *
 * 所以取「自己拼」：缺失是我们**从 `startAt` 与 `tzid` 算出来的**，
 * 不是猜的（`startAt` 就是首发时刻，这正是 RFC 5545 对 `DTSTART` 的定义）。
 * 带了则校验一致 —— 防御没删干净的历史数据，也防御未来的写入方擅自写入。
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
  const { id, rrule } = event

  // ── ① 时间字段的配对：不配对就抛错，不猜 ────────────────────────────────
  const startAtIso = event.startAt
  const durationMin = event.durationMin

  if (startAtIso === null && durationMin === null) {
    // 「数据源明确没有时间」—— 合法状态。有没有 rrule 都返回 []：
    // 一个没有首发时刻的规则无从展开，而这不是错误。
    return []
  }

  if (startAtIso === null || durationMin === null) {
    throw new RecurrenceError(
      `日程 ${id} 的 startAt 与 durationMin 必须成对出现，` +
        `实为 startAt=${String(startAtIso)}、durationMin=${String(durationMin)}。` +
        `这是数据损坏，不猜缺失的那一半。`,
      { eventId: id, rrule },
    )
  }

  const startAt = new Date(startAtIso)
  const startMs = startAt.getTime()

  // ── ② 不重复：直接判相交，不走库 ────────────────────────────────────────
  if (rrule === null) {
    if (overlapsWindow(startMs, durationMin, window)) {
      // 规则直接展开出来的发生不可能是取消态（取消只有例外行能表达）
      return [{ startAt, durationMin, recurrenceAt: startAt, exceptionId: null, cancelled: false }]
    }
    return []
  }

  // ── ③ 重复：拼 DTSTART、交给库、再按相交过滤 ────────────────────────────

  // 规则期间必须偏移恒定，否则抛错（见 fixedOffsetSegmentFor）
  const offsetSegment = fixedOffsetSegmentFor(event.tzid, startAt, window.end)

  const spec = parseRuleString(rrule, id)
  assertStartAgreesWithRule(spec, startAt, offsetSegment, id, rrule)

  const freq = readFreq(spec.rruleLine, id, rrule)
  if (freq === 'SECONDLY') {
    throw new RecurrenceError(
      `日程 ${id} 的重复规则用了 FREQ=SECONDLY。日程场景下没有意义，` +
        `且会让展开次数爆炸。原始规则：${rrule}`,
      { eventId: id, rrule },
    )
  }

  // 向前补窗：一个频率周期与本次时长取大（见函数注释「向前补窗」一段）
  const interval = readInterval(spec.rruleLine)
  const periodMs = FREQ_MAX_GAP_MS[freq] ?? Number.NaN
  if (Number.isNaN(periodMs)) {
    throw new RecurrenceError(`日程 ${id} 的重复规则频率 ${freq} 无法识别，原始规则：${rrule}`, {
      eventId: id,
      rrule,
    })
  }
  const lookbackMs = Math.max(periodMs * interval, Math.ceil(durationMin) * MS_PER_MINUTE)
  const paddedStartMs = window.start.getTime() - lookbackMs

  // 拼出完整规则串：DTSTART（固定偏移）+ RRULE + 规范化后的 RDATE / EXDATE。
  //
  // 用 between() 而不是 all()：无穷规则（无 COUNT / UNTIL）调 all() 会直接抛错，
  // 而 between() 在窗口内是**有界**的（实测：周规则 1 ms、年规则 2 ms）。
  const rruleString = buildRuleString(spec, startAt, offsetSegment)

  let occurrences
  try {
    const rule = new RRuleTemporal({ rruleString, tzid: offsetSegment })
    // inc=false：两端都不含，由我们自己的相交判定负责边界语义
    occurrences = rule.between(new Date(paddedStartMs), window.end, false)
  } catch (cause) {
    throw new RecurrenceError(
      `日程 ${id} 的重复规则展开失败：${cause instanceof Error ? cause.message : String(cause)}。` +
        `原始规则：${rrule}`,
      { eventId: id, rrule },
    )
  }

  // ── ④ 自检：严格递增、无重复 ────────────────────────────────────────────
  // 静默去重会掩盖库或本模块的 bug，所以这里抛错而不是过滤。
  const result: ExpandedOccurrence[] = []
  let previousMs = Number.NEGATIVE_INFINITY

  for (const occurrence of occurrences) {
    const ms = occurrence.epochMilliseconds
    if (ms <= previousMs) {
      throw new RecurrenceError(
        `日程 ${id} 的展开结果不是严格递增（出现 ${new Date(ms).toISOString()}，` +
          `前一条是 ${previousMs === Number.NEGATIVE_INFINITY ? '（首条）' : new Date(previousMs).toISOString()}）。` +
          `这是展开实现的 bug，不做静默去重。原始规则：${rrule}`,
        { eventId: id, rrule },
      )
    }
    previousMs = ms

    if (overlapsWindow(ms, durationMin, window)) {
      // 规则直接展开出来的发生：原始时刻就是它自己的时刻，没有例外、也不可能被取消
      result.push({
        startAt: new Date(ms),
        durationMin,
        recurrenceAt: new Date(ms),
        exceptionId: null,
        cancelled: false,
      })
    }
  }

  return result
}

// ─────────────────────────────────────────────────────────────────────────────
// 内部：相交判定
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 一次发生是否与窗口**相交**（半开区间）。
 *
 * ⚠️ 一个零时长的发生（时长必须 > 0，数据库约束保证，这里只是防御）
 * 会被判为只与「恰好包含该时刻」的窗口相交，不做特殊照顾。
 */
function overlapsWindow(
  occurrenceStartMs: number,
  durationMin: number,
  window: ExpansionWindow,
): boolean {
  const occurrenceEndMs = occurrenceStartMs + durationMin * MS_PER_MINUTE
  return occurrenceEndMs > window.start.getTime() && occurrenceStartMs < window.end.getTime()
}

// ─────────────────────────────────────────────────────────────────────────────
// 内部：规则串解析
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedRuleString {
  /** 归一化后的 `RRULE:` 行（原样保留属性顺序与取值） */
  rruleLine: string
  /** 规则自带的 `DTSTART` 声明的时刻；无则 `null` */
  dtstartMs: number | null
  /** 规则自带的 `DTSTART` 用的偏移段（形如 `+08:00`）；无则 `null` */
  dtstartOffset: string | null
  /**
   * `RDATE` 的全部取值（已跨行合并、已规范化）。
   *
   * 合并是**必须**的：实测确认 `RDATE` 出现多行时，库**只用第一行**，
   * 后面的取值被静默丢弃（`RDATE:A` + `RDATE:B` 只得到 A）。
   * 而 RFC 5545 允许重复出现 `RDATE` 行 —— 也就是「合规写法 + 库静默丢数据」，
   * 正是铁律禁止的那种坑。所以这里合并成一行再交给库。
   */
  rdateValues: string[]
  /** `EXDATE` 的全部取值（同上，多行同样只有第一行生效） */
  exdateValues: string[]
}

/**
 * 本模块**故意只接受这四种行**。
 *
 * 其余小节一律拒绝。依据是实测：库对不认识的小节（`X-BOGUS`、`EXRULE`）
 * 是**静默忽略**的 —— 存下来的规则与实际生效的规则可以不一致。
 * 最危险的是 `EXRULE`：写入方以为排除了某几次发生，实际上一次都没排除。
 */
const ACCEPTED_SECTIONS = ['DTSTART', 'RRULE', 'RDATE', 'EXDATE'] as const

/** 同日改钟点时迁移规则的截止时刻与排除；独立 RDATE 保持实际时间。 */
export function retimeSeriesRule(
  source: Pick<EventRow, 'id' | 'startAt' | 'durationMin' | 'rrule' | 'tzid'>,
  deltaMs: number,
): string {
  if (source.rrule === null)
    throw new RecurrenceError('没有重复规则，不能迁移排除日期', { eventId: source.id })
  const spec = parseRuleString(source.rrule, source.id)
  if (source.startAt === null)
    throw new RecurrenceError('重复日程没有开始时间', { eventId: source.id })
  const start = new Date(source.startAt)
  assertStartAgreesWithRule(
    spec,
    start,
    fixedOffsetSegmentFor(source.tzid, start, new Date(+start + 1)),
    source.id,
    source.rrule,
  )
  const base = { ...source, rrule: spec.rruleLine }
  const utc = (ms: number) =>
    new Date(ms)
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z')
  const rule = spec.rruleLine.replace(
    /([:;])UNTIL=([^;]+)/i,
    (_match, prefix: string, value: string) => {
      const parsed = parseInstantValue(value, {
        context: 'UNTIL',
        requirement: 'offset-required',
        eventId: source.id,
        rrule: source.rrule!,
      })
      return `${prefix}UNTIL=${utc(parsed.ms + deltaMs)}`
    },
  )
  const lines = [rule]
  if (spec.rdateValues.length) lines.push(`RDATE:${spec.rdateValues.join(',')}`)
  if (spec.exdateValues.length) {
    const added = new Set(
      spec.rdateValues.map(
        (value) =>
          parseInstantValue(value, {
            context: 'RDATE',
            requirement: 'offset-required',
            eventId: source.id,
            rrule: source.rrule!,
          }).ms,
      ),
    )
    const values = spec.exdateValues.flatMap((value) => {
      const parsed = parseInstantValue(value, {
        context: 'EXDATE',
        requirement: 'offset-required',
        eventId: source.id,
        rrule: source.rrule!,
      })
      const occurs = expandOccurrences(base, {
        start: new Date(parsed.ms - 1),
        end: new Date(parsed.ms + 1),
      }).some((occurrence) => +occurrence.recurrenceAt === parsed.ms)
      // 显式写 UTC Z；库会将 +0000 的墙钟误套到业务时区。
      return occurs ? [utc(parsed.ms + deltaMs), ...(added.has(parsed.ms) ? [value] : [])] : [value]
    })
    lines.push(`EXDATE:${values.join(',')}`)
  }
  return lines.join('\n')
}

/**
 * 解析 `events.rrule` 里存的规则串。
 *
 * **只接受 `DTSTART` / `RRULE` / `RDATE` / `EXDATE` 四种行**，其余一律抛错 ——
 * 因为实测确认库对无法识别的小节是**静默忽略**的，对重复的 `DTSTART`
 * 是**静默取第一个**的，对多行 `RDATE` / `EXDATE` 是**只用第一行**的。
 * 静默忽略意味着「库里存的东西」和「实际生效的东西」可以不一致，
 * 那正是铁律禁止的糊弄。
 *
 * 容忍：空行、`#` 开头的注释行、行尾的 `\r`（跨平台换行）。
 * 对折行（RFC 5545 的续行）是**拒绝**的 —— 见 `assertNoContinuationLines`。
 */
function parseRuleString(rrule: string, eventId: string): ParsedRuleString {
  const lines = rrule.split('\n').map((raw) => raw.replace(/\r$/, ''))

  let dtstartLine: string | null = null
  let rruleLine: string | null = null
  const rdateLines: string[] = []
  const exdateLines: string[] = []

  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue

    assertNoContinuationLine(line, index, eventId, rrule)

    const colon = line.indexOf(':')
    if (colon === -1) {
      throw new RecurrenceError(
        `日程 ${eventId} 的重复规则第 ${index + 1} 行不是「名字:取值」形式：${JSON.stringify(line)}。` +
          `原始规则：${rrule}`,
        { eventId, rrule },
      )
    }

    const namePart = line.slice(0, colon).trim()
    const value = line.slice(colon + 1)
    const semicolon = namePart.indexOf(';')
    const baseName = (semicolon === -1 ? namePart : namePart.slice(0, semicolon)).toUpperCase()
    const params = semicolon === -1 ? '' : namePart.slice(semicolon)

    switch (baseName) {
      case 'DTSTART': {
        if (dtstartLine !== null) {
          throw new RecurrenceError(
            `日程 ${eventId} 的重复规则里有**两行 DTSTART**。` +
              `实测确认 RRULE 库对这种情况是**静默取第一个**的，` +
              `等于让「哪一行算数」变成库的实现细节 —— 所以这里直接拒绝。` +
              `原始规则：${rrule}`,
            { eventId, rrule },
          )
        }
        rejectNamedTimeZoneParam(params, 'DTSTART', eventId, rrule)
        dtstartLine = value
        break
      }

      case 'RRULE': {
        if (rruleLine !== null) {
          throw new RecurrenceError(
            `日程 ${eventId} 的重复规则里有**两行 RRULE**，无法确定哪一行生效。原始规则：${rrule}`,
            { eventId, rrule },
          )
        }
        rruleLine = `RRULE:${value.trim()}`
        break
      }

      case 'RDATE': {
        rdateLines.push(readRdateLikeValue(params, value, 'RDATE', eventId, rrule))
        break
      }

      case 'EXDATE': {
        exdateLines.push(readRdateLikeValue(params, value, 'EXDATE', eventId, rrule))
        break
      }

      default: {
        throw new RecurrenceError(
          `日程 ${eventId} 的重复规则里出现本模块不接受的小节 \`${baseName}\`。` +
            `实测确认 RRULE 库会**静默忽略**它 —— 那会让「存下来的规则」与` +
            `「实际生效的规则」不一致（\`EXRULE\` 尤其危险：以为排除了，实际没排除）。` +
            `本项目只接受 ${ACCEPTED_SECTIONS.join(' / ')} 四种行。` +
            `原始规则：${rrule}`,
          { eventId, rrule },
        )
      }
    }
  }

  if (rruleLine === null) {
    throw new RecurrenceError(`日程 ${eventId} 的重复规则里没有 RRULE 行。原始规则：${rrule}`, {
      eventId,
      rrule,
    })
  }

  const parsed: ParsedRuleString = {
    rruleLine,
    dtstartMs: null,
    dtstartOffset: null,
    rdateValues: splitRdateValues(rdateLines),
    exdateValues: splitRdateValues(exdateLines),
  }

  if (dtstartLine !== null) {
    const dtstart = parseInstantValue(dtstartLine, {
      context: 'DTSTART',
      requirement: 'offset-required',
      eventId,
      rrule,
    })
    parsed.dtstartMs = dtstart.ms
    parsed.dtstartOffset = dtstart.offset
  }

  return parsed
}

/**
 * 拒绝 RFC 5545 的折行（续行以空格或制表符开头）。
 *
 * **这是刻意的拒绝，不是没实现。** 实测确认 `rrule-temporal` **不处理折行**：
 * 它按 `\n` 切分后只对 `DTSTART` / `RRULE` / `RDATE` / `EXDATE` 这几个名字
 * 做匹配，续行会被当成一个无法识别的小节丢掉。因为库丢弃时是**静默**的
 * （不报错），多行 `RDATE` 的结果是「少几次发生」而不是「报错」。
 *
 * 引号会让错误信息中文化，但折行的 `行首空格` 是判断依据，必须说清楚。
 */
function assertNoContinuationLine(
  line: string,
  index: number,
  eventId: string,
  rrule: string,
): void {
  if (line.startsWith(' ') || line.startsWith('\t')) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则第 ${index + 1} 行以空格或制表符开头，` +
        `这是 RFC 5545 的折行（续行）写法。` +
        `**实测确认 RRULE 库不处理折行**：续行会被当作无法识别的小节**静默丢弃**。` +
        `本模块只接受不折行的规则串 —— 写库时应把 RDATE/EXDATE 的多个取值用逗号写在一行里。` +
        `原始规则：${rrule}`,
      { eventId, rrule },
    )
  }
}

/** `DTSTART;TZID=Asia/Shanghai:…` —— 命名时区与本项目「固定偏移」的契约冲突 */
function rejectNamedTimeZoneParam(
  params: string,
  section: string,
  eventId: string,
  rrule: string,
): void {
  if (params.length === 0) return

  const tzid = /;TZID=([^;]+)/i.exec(params)?.[1]
  if (tzid === undefined) return

  throw new RecurrenceError(
    `日程 ${eventId} 的重复规则里 ${section} 用了命名时区 TZID=${tzid}。` +
      `本项目的契约是**固定偏移**（见 docs/重复规则库选型.md D2 与本文件顶部修订），` +
      `命名时区在 React Native 的 Hermes 上存在 Intl 解析风险。` +
      `原始规则：${rrule}`,
    { eventId, rrule },
  )
}

/**
 * 解析并**规范化**一行 `RDATE` 或 `EXDATE` 的取值，返回逗号分隔的规范形式。
 *
 * 为什么要自己规范化、而不是原样透传给库：
 *
 * | 库的行为（实测） | 本模块的处理 |
 * |---|---|
 * | 无偏移的裸时刻（`20260316T090000`）按**库的时区上下文**解释 | **拒绝**。它确实是 RFC 5545 的正确行为（继承 `DTSTART` 的时区），但「隐式继承」正是最容易漂移的地方；写入方必须显式写偏移 |
 * | `VALUE=DATE`（`20260316`）在 `RDATE` 上被解释为**当天本地 00:00** | **拒绝**。写入方只给了日期，库却编出一个时刻 —— 这是造值 |
 * | `VALUE=DATE` 在 `EXDATE` 上**完全不生效** | **拒绝**。实测确认被排除的那次照样出现，且不报错 |
 * | `;TZID=…` 参数 | **拒绝**。同 `DTSTART`，与固定偏移契约冲突 |
 *
 * 规范化的形式与 `DTSTART` 一致：`YYYYMMDDTHHMMSS±HHMM`。
 */
function readRdateLikeValue(
  params: string,
  rawValue: string,
  section: 'RDATE' | 'EXDATE',
  eventId: string,
  rrule: string,
): string {
  if (params.length > 0) {
    if (/;VALUE\s*=\s*DATE\b/i.test(params)) {
      const consequence =
        section === 'EXDATE'
          ? '**实测确认库会完全忽略它**：你以为排除了那一次，它照样出现，而且不报错'
          : '**实测确认库会把它当成当天本地 00:00**：你只给了日期，库却替你编出一个时刻'
      throw new RecurrenceError(
        `日程 ${eventId} 的重复规则里 ${section} 用了 \`VALUE=DATE\`。${consequence}。` +
          `本项目要求 ${section} 的取值写成**带偏移的完整时刻**（如 \`20260316T090000+0800\`）。` +
          `原始规则：${rrule}`,
        { eventId, rrule },
      )
    }
    rejectNamedTimeZoneParam(params, section, eventId, rrule)

    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则里 ${section} 带了不支持的参数 \`${params}\`。` +
        `本模块只接受不带参数的 ${section}。原始规则：${rrule}`,
      { eventId, rrule },
    )
  }

  const values = rawValue
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0)

  if (values.length === 0) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则里 ${section} 行没有取值。原始规则：${rrule}`,
      { eventId, rrule },
    )
  }

  const normalized = values.map((value) => {
    // 只**校验**（会抛错），不重写。
    //
    // ⚠️ 这里曾写成 `formatInstant(parsed.ms, parsed.offset)` 把它规范化成
    // `YYYYMMDDTHHMMSS±HHMM`，那是**错的**：`RDATE:20260316T010000Z`（UTC 写法，
    // 本意就是北京 09:00）会被重新格式化成 `20260316T010000+0000`，
    // 而库拿到的是 `+0800` 的时区上下文，于是它把 `01:00` 当成**北京** 01:00 ——
    // 整体错了 8 小时。单测 `RDATE 用 Z 写法` 抓到了这个 bug。
    //
    // 根因：`RDATE` / `EXDATE` 的取值是**绝对时刻**，偏移只是它的书面写法之一。
    // 重写偏移并不改变时刻，但库不是按「时刻」解析这些字符串的 —— 它按**墙钟+上下文**。
    // 所以带偏移的取值必须**原样保留**，一个字符都不动。
    parseInstantValue(value, {
      context: section,
      // 必须自己写明偏移：允许裸时刻会让「按哪个时区解释」变成库的隐式行为
      requirement: 'offset-required',
      eventId,
      rrule,
    })
    return value
  })

  return normalized.join(',')
}

/** 把多行 `RDATE` / `EXDATE` 的取值合并成一份扁平列表（见 `ParsedRuleString` 的说明） */
function splitRdateValues(lines: string[]): string[] {
  return lines.flatMap((line) =>
    line
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v.length > 0),
  )
}

/**
 * 拼出交给 RRULE 库的完整规则串。
 *
 * 顺序固定为 `DTSTART` → `RRULE` → `RDATE` → `EXDATE`，取值全部规范化。
 * 这样做的好处是**输入决定输出**：库里存什么、实际跑什么，是同一个字符串
 * 由我们的代码算出来的，不经过库的任何隐式解释。
 */
function buildRuleString(spec: ParsedRuleString, startAt: Date, offsetSegment: string): string {
  const lines = [`DTSTART:${formatInstant(startAt.getTime(), offsetSegment)}`, spec.rruleLine]
  if (spec.rdateValues.length > 0) lines.push(`RDATE:${spec.rdateValues.join(',')}`)
  if (spec.exdateValues.length > 0) lines.push(`EXDATE:${spec.exdateValues.join(',')}`)
  return lines.join('\n')
}

/**
 * 解析一个 iCalendar 时刻取值。
 *
 * 接受 `YYYYMMDDTHHMMSS` 后跟 `Z` / `±HHMM`，以及库自己 `toString()` 出来的
 * `YYYYMMDDTHHMMSS±HH:MM[zone]` 形式（容忍历史数据里存了库的输出）。
 *
 * 三种时区情形都必须**显式判定**，不留「让库去解释」的余地：
 *   - 带偏移 → 按该偏移算 UTC
 *   - 带 `Z`   → 按 UTC 算（`DTSTART` 上会因偏移与业务时区不符而被后面的校验拦下，
 *                这正是要拦的「静默漂移 8 小时」）
 *   - 都不带   → 按 `requirement` 决定：`DTSTART` / `RDATE` / `EXDATE` 一律拒绝
 */
function parseInstantValue(
  value: string,
  options: {
    context: string
    requirement: 'offset-required'
    eventId: string
    rrule: string
  },
): { ms: number; offset: string } {
  const { context, eventId, rrule } = options
  const raw = value.trim()

  const match =
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|[+-]\d{2}:?\d{2})?(?:\[[^\]]*\])?$/.exec(raw)
  if (match === null) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则里 ${context} 取值无法解析：${JSON.stringify(raw)}。` +
        `期望 iCalendar 的 \`YYYYMMDDTHHMMSS\` 后跟固定偏移（如 \`+0800\`）。` +
        `原始规则：${rrule}`,
      { eventId, rrule },
    )
  }

  const [, y, mo, d, h, mi, s, zone] = match
  if (
    y === undefined ||
    mo === undefined ||
    d === undefined ||
    h === undefined ||
    mi === undefined ||
    s === undefined
  ) {
    // noUncheckedIndexedAccess 下需要显式收窄；正则已保证这 6 组一定存在
    throw new RecurrenceError(`日程 ${eventId} 的重复规则里 ${context} 解析出现内部错误：${raw}`, {
      eventId,
      rrule,
    })
  }

  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(h)
  const minute = Number(mi)
  const second = Number(s)

  // 合法性校验：库对 2026-02-30 会报 `Invalid day: 30`，但错误信息不带我们的上下文。
  // 自己先检一遍，报错才能指到具体日程与具体小节。
  const wallClockMs = Date.UTC(year, month - 1, day, hour, minute, second)
  const probe = new Date(wallClockMs)
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  ) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则里 ${context} 是一个不存在的时刻：${raw}。原始规则：${rrule}`,
      { eventId, rrule },
    )
  }

  if (zone === undefined) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则里 ${context} 没有时区信息（既无固定偏移也无 Z）：${raw}。` +
        `RFC 5545 允许这种写法并让它继承 DTSTART 的时区，但那是**隐式**的 ——` +
        `写入方必须显式写明偏移，否则「按哪个时区解释」就变成了库的行为细节。` +
        `原始规则：${rrule}`,
      { eventId, rrule },
    )
  }

  if (zone === 'Z') {
    return { ms: wallClockMs, offset: '+00:00' }
  }

  const sign = zone.startsWith('-') ? -1 : 1
  const digits = zone.slice(1).replace(':', '')
  const offsetHours = Number(digits.slice(0, 2))
  const offsetMinutes = Number(digits.slice(2, 4))
  const totalMinutes = sign * (offsetHours * 60 + offsetMinutes)
  const offset = `${sign < 0 ? '-' : '+'}${pad2(offsetHours)}:${pad2(offsetMinutes)}`

  // 本地墙钟 - 偏移 = UTC
  return { ms: wallClockMs - totalMinutes * MS_PER_MINUTE, offset }
}

/**
 * 把某一 UTC 时刻按给定固定偏移段格式化成 iCalendar 取值，
 * 形如 `20260302T090000+0800`。
 *
 * **绝不写 `Z`** —— 实测确认库会把 `Z` 按 UTC 解释，导致整体漂移 8 小时。
 */
function formatInstant(atMs: number, offsetSegment: string): string {
  const sign = offsetSegment.startsWith('-') ? -1 : 1
  const hours = Number(offsetSegment.slice(1, 3))
  const minutes = Number(offsetSegment.slice(4, 6))
  const offsetMs = sign * (hours * 60 + minutes) * MS_PER_MINUTE

  // 墙钟 = UTC 时刻 + 偏移
  const wall = new Date(atMs + offsetMs)

  return (
    `${String(wall.getUTCFullYear()).padStart(4, '0')}` +
    `${pad2(wall.getUTCMonth() + 1)}${pad2(wall.getUTCDate())}` +
    `T${pad2(wall.getUTCHours())}${pad2(wall.getUTCMinutes())}${pad2(wall.getUTCSeconds())}` +
    offsetSegment.replace(':', '')
  )
}

/**
 * 校验规则自带的 `DTSTART` 与源记录的 `startAt` / `tzid` 是否一致。
 *
 * 两种不一致都必须抛错：
 *   1. **时刻不同** —— 规则的首发时刻与 `start_at` 指的是两个时刻，整条规则错位
 *   2. **偏移不同** —— 时刻可能碰巧相同，但写入方是按另一个偏移算的。
 *      这会让「跨日的星期判定」在边界上出错（北京周一 00:30 在 UTC 侧是周日），
 *      而且暴露了写入方没按契约走。
 */
function assertStartAgreesWithRule(
  spec: ParsedRuleString,
  startAt: Date,
  offsetSegment: string,
  eventId: string,
  rrule: string,
): void {
  if (spec.dtstartMs === null) return

  if (spec.dtstartMs !== startAt.getTime()) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则自带的 DTSTART（${new Date(spec.dtstartMs).toISOString()}）` +
        `与源记录 start_at（${startAt.toISOString()}）**不是同一时刻**。` +
        `两者必须一致，否则整条规则错位。` +
        `契约是「rrule 只存规则、不存 DTSTART」——若这条数据是历史遗留，请清掉 rrule 里的 DTSTART。` +
        `原始规则：${rrule}`,
      { eventId, rrule },
    )
  }

  if (spec.dtstartOffset !== offsetSegment) {
    throw new RecurrenceError(
      `日程 ${eventId} 的重复规则自带的 DTSTART 用的偏移是 ${spec.dtstartOffset}，` +
        `而业务时区在该期间的固定偏移是 ${offsetSegment}。` +
        `时刻虽然相同，但写入方是按另一个偏移算的 —— 跨日的星期判定会在边界上出错。` +
        `原始规则：${rrule}`,
      { eventId, rrule },
    )
  }
}

/** 取 `RRULE` 行的 `FREQ` 取值（大写）。缺失即抛错 */
function readFreq(rruleLine: string, eventId: string, rrule: string): string {
  const body = rruleLine.slice(rruleLine.indexOf(':') + 1)
  for (const part of body.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim().toUpperCase() === 'FREQ') {
      const value = part
        .slice(eq + 1)
        .trim()
        .toUpperCase()
      if (value.length === 0) break
      return value
    }
  }
  throw new RecurrenceError(
    `日程 ${eventId} 的重复规则里没有 FREQ（频率），无法展开。原始规则：${rrule}`,
    { eventId, rrule },
  )
}

/** 取 `RRULE` 行的 `INTERVAL` 取值；缺失或非法按 RFC 5545 默认值 1 处理 */
function readInterval(rruleLine: string): number {
  const body = rruleLine.slice(rruleLine.indexOf(':') + 1)
  for (const part of body.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim().toUpperCase() === 'INTERVAL') {
      const value = Number(part.slice(eq + 1).trim())
      if (Number.isInteger(value) && value >= 1) return value
      // 非法 INTERVAL（0 / 负数 / 非数字）按默认 1 —— 这只是**补窗长度**的估算，
      // 补多不会出错（返回值仍由相交判定过滤）。真正的规则合法性交给库去判。
      return 1
    }
  }
  return 1
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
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
