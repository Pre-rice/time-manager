import type { EventOccurrence } from '@tm/shared/contracts'

/**
 * 时间轴的**布局计算** —— 与渲染分开的纯函数。
 *
 * 分开的理由不是「整洁」，而是**这一层必须能被单测**：
 * 重叠日程的列分配、跨小时块的高度、全天日程的排除，
 * 这些是布局里唯一会算错的部分，而它们在界面上表现为「看着有点怪」，
 * 人工检查很容易漏过（旧项目前端 3371 行里 0 个测试）。
 */

export interface BlockLayout {
  occurrence: EventOccurrence
  /** 距时间轴顶部的像素 */
  top: number
  /** 像素高度（有最小值，否则 15 分钟的块会看不见） */
  height: number
  /** 同一时间槽内的列序号（从 0 起） */
  column: number
  /** 同一时间槽内的总列数 */
  columns: number
}

/** 日程块的最小可见高度 —— 比这个矮的块看不出内容，等于没画 */
export const MIN_BLOCK_HEIGHT = 22

/** 与窗口相交的判定用「半开区间」，与数据库查询口径一致 */
function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd
}

/**
 * 计算某个业务日的时间轴块。
 *
 * @param occurrences 该日的日程发生（**含全天**，本函数内部会把全天的排除掉）
 * @param dayStartUtc 该业务日 `00:00` 对应的 UTC 时刻
 * @param hourHeight 每小时像素高度
 *
 * ## 为什么全天日程不进时间轴
 * 全天日程是 1440 分钟，画出来就是「占满整列的一块」。它既没有信息量
 * （用户已经知道今天是运动会），又会把当天所有真实时刻的日程挤到旁边半列。
 * 所以全天日程单独一行显示在时间轴**上方**（见 `Timeline` 的 `allDay` 行）。
 * ⚠️ 注意：这只是**显示方式**不同 —— 全天日程在数据、准备时段、
 * 重要标记、提醒上与普通日程**完全一致**（用户决定 C4）。
 */
export function layoutDay(
  occurrences: readonly EventOccurrence[],
  dayStartUtc: Date,
  hourHeight: number,
): BlockLayout[] {
  const timed = occurrences
    .filter((o) => !o.isAllDay)
    .map((o) => {
      const start = Date.parse(o.startAt)
      return { occurrence: o, start, end: start + o.durationMin * 60_000 }
    })
    .sort((a, b) => a.start - b.start || a.end - b.end)

  const layouts: BlockLayout[] = []

  // 一个「时间槽」= 一组相互重叠（传递闭包）的日程。槽内共用同一套列。
  let slot: typeof timed = []
  let slotEnd = Number.NEGATIVE_INFINITY

  const flush = (): void => {
    if (slot.length === 0) return
    // 贪心列分配：按开始时间顺序，把每一块放进第一个「上一块已结束」的列
    const columnEnds: number[] = []
    const assignment = slot.map((item) => {
      let column = columnEnds.findIndex((end) => end <= item.start)
      if (column === -1) {
        columnEnds.push(item.end)
        column = columnEnds.length - 1
      } else {
        columnEnds[column] = item.end
      }
      return column
    })

    const columns = columnEnds.length

    slot.forEach((item, index) => {
      const top = ((item.start - dayStartUtc.getTime()) / 3_600_000) * hourHeight
      const rawHeight = (item.occurrence.durationMin / 60) * hourHeight
      layouts.push({
        occurrence: item.occurrence,
        top,
        height: Math.max(rawHeight, MIN_BLOCK_HEIGHT),
        column: assignment[index] ?? 0,
        columns,
      })
    })

    slot = []
    slotEnd = Number.NEGATIVE_INFINITY
  }

  for (const item of timed) {
    // 与当前槽**整体**相交才并入，否则另起一槽
    if (slot.length > 0 && !overlaps(item.start, item.end, slot[0]!.start, slotEnd)) {
      flush()
    }
    slot.push(item)
    slotEnd = Math.max(slotEnd, item.end)
  }
  flush()

  return layouts
}

/** 从日程发生里挑出全天的那些（按标题排序，让顺序稳定） */
export function allDayOccurrences(
  occurrences: readonly EventOccurrence[],
): EventOccurrence[] {
  return occurrences
    .filter((o) => o.isAllDay)
    .slice()
    .sort((a, b) => a.title.localeCompare(b.title))
}

/**
 * 判断某一天的日程里有没有「重要」的 —— 月视图格子里要加星标（用户决定 A3）。
 *
 * 单独一个函数而不是内联 `some`：月视图一天要算一次 × 42 格，
 * 将来要做记忆化时只改这里。
 */
export function hasImportant(occurrences: readonly EventOccurrence[]): boolean {
  return occurrences.some((o) => o.isImportant)
}

/** 某一天出现过的日程类型（去重）。月视图只用颜色标示「当天有哪些类型」，不显示名称 */
export function typesOnDay(occurrences: readonly EventOccurrence[]): string[] {
  const seen = new Set<string>()
  for (const o of occurrences) seen.add(o.type)
  return [...seen]
}
