import type { EventOccurrence } from '@tm/shared/contracts'
import { HOUR_HEIGHT_PX, IMPORTANT_BAR_WIDTH_PX, MINUTE_HEIGHT_PX } from '../styles/tokens.js'
import type { Clock } from './time.js'

/**
 * 时间轴布局 —— 把「一次发生」换算成矩形。
 *
 * 这一层是**纯函数**：输入数据与几何常量，输出坐标，不碰 DOM。
 * 所以它能在 vitest（node 环境）里直接测 —— 重叠分列这种逻辑最容易写错，
 * 必须能测。
 */

export interface LaidOutOccurrence {
  occurrence: EventOccurrence
  /** 相对时间轴顶部的像素偏移 */
  topPx: number
  /** 高度（像素）。**已应用最小高度**，否则 15 分钟的事会变成一条看不见的线 */
  heightPx: number
  /** 重叠分列：第几列（从 0 开始） */
  column: number
  /** 该簇共几列 */
  columnCount: number
}

/**
 * 短块的最小高度。
 *
 * 25 分钟 = 23.3 px，放不下标题。给一个下限让它仍可读、可点。
 * ⚠️ 这**不是**在伪造时长 —— 只影响显示高度，`durationMin` 原样保留，
 * 且界面在块内显示真实起止时刻。
 */
export const MIN_BLOCK_HEIGHT_PX = 22

/** 两个事件是否在时间上重叠（半开区间：首尾相接不算重叠） */
export function overlaps(
  a: { startAt: string; durationMin: number },
  b: { startAt: string; durationMin: number },
): boolean {
  const aStart = new Date(a.startAt).getTime()
  const aEnd = aStart + a.durationMin * 60_000
  const bStart = new Date(b.startAt).getTime()
  const bEnd = bStart + b.durationMin * 60_000
  return aStart < bEnd && bStart < aEnd
}

/** 一组事件里是否存在重叠（用于「今天有 N 条重叠」提示） */
export function hasOverlap(occurrences: readonly EventOccurrence[]): boolean {
  const sorted = [...occurrences].sort((x, y) => x.startAt.localeCompare(y.startAt))
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]
    const cur = sorted[i]
    if (prev === undefined || cur === undefined) continue
    if (overlaps(prev, cur)) return true
  }
  return false
}

/**
 * 把同一天的日程排成可渲染的矩形。
 *
 * 分列算法：按开始时刻排序后贪心 —— 只要与**当前簇**里已占用的列都不重叠，
 * 就放进第一个放得下的列；否则新开一列。
 *
 * 这是区间图着色的标准做法，结果列数等于该簇的最大同时重叠数，
 * 因此宽度均分后不会互相遮挡。
 *
 * @param dayStartMinute 时间轴顶部的钟面分钟数（如 6*60 表示从 06:00 开始）
 */
export function layoutDay(
  occurrences: readonly EventOccurrence[],
  clock: Clock,
  dayStartMinute: number,
): LaidOutOccurrence[] {
  const sorted = [...occurrences].sort((a, b) => a.startAt.localeCompare(b.startAt))

  /** 每一列里最后一条的结束毫秒 —— 用来判断某列是否还放得下 */
  const columns: number[] = []
  const placed: { occ: EventOccurrence; column: number; endMs: number }[] = []

  for (const occ of sorted) {
    const start = new Date(occ.startAt)
    const startMs = start.getTime()
    const endMs = startMs + occ.durationMin * 60_000

    let column = columns.findIndex((colEndMs) => colEndMs <= startMs)
    if (column === -1) {
      column = columns.length
      columns.push(endMs)
    } else {
      columns[column] = endMs
    }
    placed.push({ occ, column, endMs })
  }

  /**
   * 每个矩形属于哪个「簇」——簇 = 一连串互相（直接或间接）重叠的事件。
   * 同一个簇内的矩形均分可用宽度；簇与簇之间可以各自占满宽度。
   * 不分簇的话，一天里有两处独立重叠会让整天的块都被压窄。
   */
  const clusterOf: number[] = []
  let clusterId = -1
  let clusterEndMs = Number.NEGATIVE_INFINITY
  for (const item of placed) {
    const startMs = new Date(item.occ.startAt).getTime()
    if (startMs >= clusterEndMs) {
      clusterId += 1
      clusterEndMs = item.endMs
    } else {
      clusterEndMs = Math.max(clusterEndMs, item.endMs)
    }
    clusterOf.push(clusterId)
  }

  const clusterSizes = new Map<number, number>()
  for (const id of clusterOf) clusterSizes.set(id, (clusterSizes.get(id) ?? 0) + 1)

  return placed.map((item, index) => {
    const wall = clock.zone.toBusinessDateTime(new Date(item.occ.startAt))
    const topMinute = wall.hour * 60 + wall.minute - dayStartMinute
    const rawHeight = item.occ.durationMin * MINUTE_HEIGHT_PX
    return {
      occurrence: item.occ,
      topPx: topMinute * MINUTE_HEIGHT_PX,
      heightPx: Math.max(rawHeight, MIN_BLOCK_HEIGHT_PX),
      column: item.column,
      columnCount: clusterSizes.get(clusterOf[index] ?? 0) ?? 1,
    }
  })
}

/** 时间轴上某钟点对应的像素偏移 */
export function minuteOffsetPx(minuteOfDay: number, dayStartMinute: number): number {
  return (minuteOfDay - dayStartMinute) * MINUTE_HEIGHT_PX
}

/** 一整天的像素高度（06:00–24:00 → 18 小时） */
export function timelineHeightPx(startHour: number, endHour: number): number {
  return (endHour - startHour) * HOUR_HEIGHT_PX
}

/**
 * 「重要」标记怎么显示 —— **这一条用户尚未答复**（见 `docs/视图与交互设计.md` §七 第 1 项）。
 *
 * 按提案的默认实现：块够高时块内显示星标；太矮放不下星标，改用左侧加粗色条。
 * 用户在界面上看到实际效果后可以改这一处，不需要动别的地方。
 */
export type ImportantDecoration = 'star' | 'bar' | 'none'

export function importantDecoration(
  isImportant: boolean,
  heightPx: number,
  minStarHeightPx: number,
): ImportantDecoration {
  if (!isImportant) return 'none'
  return heightPx >= minStarHeightPx ? 'star' : 'bar'
}

/** 矮块加粗色条的宽度（供组件与测试共用，避免两处各写一个数字） */
export const IMPORTANT_BAR_PX = IMPORTANT_BAR_WIDTH_PX
