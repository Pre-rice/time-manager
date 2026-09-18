import type { EventOccurrence } from '@tm/shared/contracts'
import type { Clock } from './time.js'
import { daysBetween } from './time.js'

/**
 * 从一串发生里挑出**该显示的**那些 —— 也就是滤掉被取消的。
 *
 * ## ⚠️ 为什么需要它（2026-09-17）
 *
 * 契约 `eventOccurrenceSchema` 从这一版起多了 `cancelled`，**取消掉的那一次照样返回**。
 * 为什么改：以前它被服务端直接丢掉，三端**根本不知道它存在** ——
 * 界面上做不出「恢复这一次」，用户按了「这一次不上了」就再也回不来。
 *
 * 代价是**每个视图都要自己滤一次**。所以这里给一个统一的入口，
 * 而不是让每个页面各写一遍 `filter((o) => !o.cancelled)`（那就是同一件事抄 N 份，
 * 迟早有一处漏掉 —— 抄漏的后果是取消掉的日程又冒出来）。
 *
 * **凡是要"给用户看"的地方都从这里过。** 唯一不该过的是"恢复这一次"的入口 ——
 * 它要的正是那条被取消的。
 */
export function visibleOccurrences(occurrences: readonly EventOccurrence[]): EventOccurrence[] {
  return occurrences.filter((occ) => !occ.cancelled)
}

/**
 * 日程的按日归属与分组。
 *
 * 归属规则：**跨日的日程算在它开始的那一天**。
 * 为什么：日程不是「占据整段时间的资源」，它是「从某个时刻开始的一件事」。
 * 一条 23:00–01:00 的日程算今天开始，明天的时间轴上不再重复出现
 * （否则同一件事会出现两次，用户会以为有两条）。
 */
export function occurrencesOnDay(
  occurrences: readonly EventOccurrence[],
  clock: Clock,
  isoDate: string,
): EventOccurrence[] {
  return visibleOccurrences(occurrences)
    .filter((occ) => clock.businessDate(new Date(occ.startAt)) === isoDate)
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

/** 全天日程（它们不进时间轴，单独一行显示） */
export function allDayOnDay(
  occurrences: readonly EventOccurrence[],
  clock: Clock,
  isoDate: string,
): EventOccurrence[] {
  return occurrencesOnDay(occurrences, clock, isoDate).filter((occ) => occ.isAllDay)
}

/** 有时刻的日程（进时间轴的那些） */
export function timedOnDay(
  occurrences: readonly EventOccurrence[],
  clock: Clock,
  isoDate: string,
): EventOccurrence[] {
  return occurrencesOnDay(occurrences, clock, isoDate).filter((occ) => !occ.isAllDay)
}

/**
 * 「接下来」：未来 N 天内的考试（含准备时段）。
 *
 * 依据 `docs/视图与交互设计.md` §1.2：考试要提前准备，所以**哪怕一周后也显示**。
 * 用户已明确「新建考试不做特殊处理」（C5），但那说的是**创建流程**；
 * 这里只是把已有的 `type='exam'` 挑出来提示，不改变任何数据。
 */
export function upcomingExams(
  occurrences: readonly EventOccurrence[],
  clock: Clock,
  today: string,
  withinDays: number,
): EventOccurrence[] {
  return occurrences
    .filter((occ) => occ.type === 'exam')
    .filter((occ) => {
      const day = clock.businessDate(new Date(occ.startAt))
      const delta = daysBetween(today, day)
      return delta >= 0 && delta <= withinDays
    })
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

/**
 * 某个日程的「准备时段」。
 *
 * 判定**只看父引用**，不看布尔标记 —— 这是已定案的规则
 * （`is_preparation` 那个冗余标记之所以取消，正是因为旧项目用它造出了
 * 「标记为准备但没有父」的孤儿记录）。
 */
export function preparationsOf(
  occurrences: readonly EventOccurrence[],
  parentEventId: string,
): EventOccurrence[] {
  return occurrences
    .filter((occ) => occ.parentEventId === parentEventId)
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

/**
 * **某一次发生**的准备时段：属于整条系列的（`forOccurrenceAt` 为 `null`）
 * 加上专门为这一次排的。
 *
 * 为什么不能把整条系列的准备全都列出来：父是重复日程时，一条准备是**绝对时刻**
 * —— 第 8 次的准备显示 9 月 14 日，挂到第 3 次上一次也没有意义
 * （契约里 `forOccurrenceAt` 那条注释写的就是这个理由）。
 *
 * ⚠️ 这个筛选**依赖 `eventOccurrenceSchema.forOccurrenceAt`**（2026-09-14 才加到
 * 「发生」对象上）。在那之前客户端拿不到锚点，只能把整条系列的准备都列出来 ——
 * 契约补齐之后这里才真的筛得动。
 *
 * @param recurrenceAt 这一次的**原始**时刻（`EventOccurrence.recurrenceAt`）；
 *                     不重复的日程传 `null`，那时只取没有锚点的那些
 */
export function preparationsForOccurrence(
  occurrences: readonly EventOccurrence[],
  parentEventId: string,
  recurrenceAt: string | null,
): EventOccurrence[] {
  return preparationsOf(occurrences, parentEventId).filter(
    (prep) => prep.forOccurrenceAt === null || prep.forOccurrenceAt === recurrenceAt,
  )
}

/**
 * 「为谁准备」的候选：当前窗口内**顶层**的日程发生。
 *
 * 准备时段自己必然挂着父，所以被 `parentEventId === null` 这一条滤掉了；
 * 重复系列会按**每一次发生**各列一条 —— 那正是需要的：父重复时，
 * `forOccurrenceAt` 必须指定是**哪一次**（契约要求）。
 */
export function preparationParentCandidates(
  occurrences: readonly EventOccurrence[],
  excludeSourceEventId?: string,
): EventOccurrence[] {
  return occurrences
    .filter((occ) => occ.parentEventId === null && occ.parentTaskId === null)
    .filter((occ) => occ.sourceEventId !== excludeSourceEventId)
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

/** 从一个日程算出它在业务时区的结束时刻 */
export function endAtOf(occ: EventOccurrence): Date {
  return new Date(new Date(occ.startAt).getTime() + occ.durationMin * 60_000)
}

/**
 * 一条系列里**被取消的那几次**（「这一次不上了」）。
 *
 * ## 为什么它必须单独有一个入口
 *
 * `visibleOccurrences()` 把取消掉的那一次滤掉了 —— 那是对的（日历上不该显示
 * 一件不存在的事）。但**恢复它的入口也得有地方拿到它**，否则「撤销单次修改」
 * 那个按钮永远见不着（用户按了「这一次不上了」就再也回不来）。
 * 这就是上面 `visibleOccurrences` 注释里说的「唯一不该过的那条路」。
 *
 * ⚠️ **范围如实说明**：它只看得见**已经加载进内存的那些窗口**里的发生
 * （今天页是自己的范围，日历页是可见的 6 周）。所以取消得**很远**的那一次
 * 可能不在列表里 —— 与「准备」那一行是同一个口径，不另造一套取数。
 */
export function cancelledOccurrencesOf(
  occurrences: readonly EventOccurrence[],
  sourceEventId: string,
): EventOccurrence[] {
  return occurrences
    .filter((occ) => occ.sourceEventId === sourceEventId && occ.cancelled)
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

/* `eachDay`（把日期区间切成按天的窗口）2026-09-13 删掉了：
 * 全项目没有任何地方调用它 —— 「接下来」的备考提示直接用了别的方式。
 * 注释里写着它是为「跨日展示」准备的，但那个用法一直没落地。 */
