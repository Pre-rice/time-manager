import type { EventOccurrence } from '@tm/shared/contracts'
import type { Clock } from './time.js'
import { addDays, daysBetween } from './time.js'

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
  return occurrences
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

/** 在时间轴上，某个日程是否位于可视窗口之外（需要给「窗口外」提示） */
export function isOutsideTimelineWindow(
  occ: EventOccurrence,
  clock: Clock,
  startHour: number,
  endHour: number,
): 'before' | 'after' | null {
  const wall = clock.zone.toBusinessDateTime(new Date(occ.startAt))
  const minute = wall.hour * 60 + wall.minute
  if (minute < startHour * 60) return 'before'
  if (minute >= endHour * 60) return 'after'
  return null
}

/** 从一个日程算出它在业务时区的结束时刻 */
export function endAtOf(occ: EventOccurrence): Date {
  return new Date(new Date(occ.startAt).getTime() + occ.durationMin * 60_000)
}

/**
 * 把一个日期范围切成按天的窗口，用于跨日展示（如「接下来」的备考提示）。
 * 返回的每一天都是业务日期串。
 */
export function eachDay(from: string, to: string): string[] {
  const days: string[] = []
  let cursor = from
  // 上限保护：调用方传反了或跨度异常时**抛错而不是静默返回空数组**，
  // 否则界面会显示成「这几天什么都没有」，那是在掩盖参数错误。
  let guard = 0
  while (daysBetween(cursor, to) >= 0) {
    days.push(cursor)
    cursor = addDays(cursor, 1)
    guard += 1
    if (guard > 400) throw new Error(`日期区间跨度过大或方向反了：${from} → ${to}`)
  }
  return days
}
