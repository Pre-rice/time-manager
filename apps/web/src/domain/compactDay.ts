import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import {
  COMPACT_LINE_MIN_BAR_WIDTH_PCT,
  COMPACT_LINE_TICK_STEP_HOURS,
} from '../styles/tokens.js'
import type { Clock } from './time.js'

/**
 * 紧凑横向分布线的布局 —— 把「一天」投影到一条 24 小时的横轴上。
 *
 * ## 为什么取代了原来的垂直时间轴
 *
 * 用户看过实际界面后的原话：
 *
 * > 每日视图不要采用现在这种模式。应该用上方一条线，简洁地标明一天内的事务分布、
 * > 当前时间，用颜色区分事务类型。如果是日程就是一条，待办就是一竖标明截止时间。
 * > 然后这条线下方再依次列出今天的事项，这样空间利用更高效。
 *
 * 原来的垂直轴每小时 56 px、全天 18 小时 = 1008 px，还要自己内部滚动；
 * 一条横轴只要几十像素，具体信息交给下方的列表 —— 同样的屏幕能装下更多东西。
 *
 * ## 这一层是纯函数
 *
 * 输入数据与几何常量，输出百分比坐标，不碰 DOM。所以能在 vitest 里直接测 ——
 * **精确到分钟的比例计算、跨午夜截断、重叠错开**这三件事最容易写错，必须能测。
 *
 * ## 为什么用百分比而不是像素
 *
 * 横轴宽度由容器决定（桌面侧栏、全宽、窄屏各不相同），而纯函数不该知道容器多宽。
 * 用 0–100 的比例表达，宽度的事交给 CSS。
 */

/** 位置用「横轴上的百分比」表达，0 = 00:00，100 = 24:00 */
export interface TimedBar {
  occurrence: EventOccurrence
  /** 左端（`left` 百分比） */
  leftPct: number
  /** 宽度百分比。**已应用最小宽度**，否则 5 分钟的事在轴上会看不见 */
  widthPct: number
  /** 重叠时错开到第几行（0 起）。同一行内互不重叠 */
  row: number
  /** 该轴带实际用了几行 —— 渲染时按它算每行的高度与纵向位置 */
  rowCount: number
}

/** 待办在横轴上的位置：一根竖线 */
export interface DeadlineMark {
  taskId: string
  title: string
  /** 截止时刻在横轴上的百分比 */
  atPct: number
  timeLabel: string
}

/**
 * 一天的横轴布局。
 *
 * @param occurrences 当天**有时刻**的日程（全天日程不进横轴，它们有单独一行）
 * @param tasks 当天到期的待办（**只传有 DDL 的**；无 DDL 的没有时间点，放不上来）
 */
export interface CompactDayLayout {
  bars: TimedBar[]
  deadlines: DeadlineMark[]
  /** 当前时刻的百分比；不在当天时为 `null`（不画那根线） */
  nowPct: number | null
}

const MINUTES_PER_DAY = 24 * 60

/** 一天的墙钟分钟数（业务时区） */
export function minuteOfDay(clock: Clock, at: Date): number {
  const wall = clock.zone.toBusinessDateTime(at)
  return wall.hour * 60 + wall.minute
}

function pctOfMinute(minute: number): number {
  return (minute / MINUTES_PER_DAY) * 100
}

/**
 * 重叠错开：贪心放进**第一条放得下的行**。
 *
 * ⚠️ **不设行数上限** —— 行数就是该簇的同时重叠数。原来的设计想「超过 3 条就均分」，
 * 但那会让「有几个重叠」这件事在一眼看上去时失真（3 条和 6 条长得一样密）。
 * 现在渲染层按 `rowCount` 算每行高度，因此**轴带最多长到 `COMPACT_LINE_BAND_HEIGHT_PX`
 * 就不再长高，超出的行只是每条变矮** —— 既不遮住谁，也不会把页面撑开。
 */
function assignRows(
  items: readonly { startMinute: number; endMinute: number }[],
): { row: number; rowCount: number }[] {
  /** 每行里最后一条的结束分钟 */
  const rowEnds: number[] = []
  const rows: number[] = []

  for (const item of items) {
    let row = rowEnds.findIndex((end) => end <= item.startMinute)
    if (row === -1) {
      row = rowEnds.length
      rowEnds.push(item.endMinute)
    } else {
      rowEnds[row] = item.endMinute
    }
    rows.push(row)
  }

  const used = Math.max(rowEnds.length, 1)
  return rows.map((row) => ({ row, rowCount: used }))
}

export function layoutCompactDay(
  occurrences: readonly EventOccurrence[],
  tasks: readonly TaskRow[],
  clock: Clock,
  /** 要布局的是哪一天（业务日期串）。「现在」竖线只在它等于今天时才画 */
  isoDate: string,
  now: Date,
): CompactDayLayout {
  const sorted = [...occurrences].sort((a, b) => a.startAt.localeCompare(b.startAt))

  /** 先算每条在横轴上的区间（分钟），跨午夜的**右端截到 24:00** */
  const spans = sorted.map((occ) => {
    const start = new Date(occ.startAt)
    const startMinute = minuteOfDay(clock, start)
    const endMinuteRaw = startMinute + occ.durationMin
    const endMinute = Math.min(endMinuteRaw, MINUTES_PER_DAY)
    return { occ, startMinute, endMinute }
  })

  const rows = assignRows(spans)

  const bars: TimedBar[] = spans.map((span, i) => {
    const assigned = rows[i] ?? { row: 0, rowCount: 1 }
    const leftPct = pctOfMinute(span.startMinute)
    const rawWidth = pctOfMinute(span.endMinute - span.startMinute)
    // 最小宽度可能把右端顶出 24:00 之外，所以要**再夹一次**：
    // 宁可这条看起来短一点，也不能让横条溢出容器。
    const widthPct = Math.max(Math.min(rawWidth, 100 - leftPct), COMPACT_LINE_MIN_BAR_WIDTH_PCT)
    return {
      occurrence: span.occ,
      leftPct,
      widthPct: Math.min(widthPct, 100 - leftPct),
      row: assigned.row,
      rowCount: assigned.rowCount,
    }
  })

  const deadlines: DeadlineMark[] = tasks
    .filter((t) => t.deadline !== null)
    .map((t) => {
      const at = new Date(t.deadline as string)
      return {
        taskId: t.id,
        title: t.title,
        atPct: pctOfMinute(minuteOfDay(clock, at)),
        timeLabel: clock.formatTime(at),
      }
    })
    .filter((m) => Number.isFinite(m.atPct))
    .sort((a, b) => a.atPct - b.atPct)

  // 「现在」竖线只在**今天**的横轴上画。看别的日期时画一根「现在」线是撒谎。
  // 用 `clock.businessDate` 而不是自己拼日期串 —— 那个换算只允许有一处实现。
  const nowPct = clock.businessDate(now) === isoDate ? pctOfMinute(minuteOfDay(clock, now)) : null

  return { bars, deadlines, nowPct }
}

/**
 * 横轴上的刻度（小时）。
 *
 * 全部 24 个太密，会与轴本身抢视线；`COMPACT_LINE_TICK_STEP_HOURS`（3 小时）
 * 在 360 px 的窄屏上也能放下。
 */
export function axisTicks(): { hour: number; leftPct: number }[] {
  const ticks: { hour: number; leftPct: number }[] = []
  for (let hour = 0; hour <= 24; hour += COMPACT_LINE_TICK_STEP_HOURS) {
    ticks.push({ hour, leftPct: pctOfMinute(hour * 60) })
  }
  return ticks
}

/**
 * 某一天是否是「今天」（业务时区）。
 *
 * 抽出来是因为「现在竖线只在今天画」这条判断在几个地方要用，
 * 各写一遍必然有一天漂移。日期换算一律走 `clock.businessDate`，
 * 不自己拿 `getFullYear()` 之类的 UTC 侧取值去拼。
 */
export function isToday(clock: Clock, isoDate: string, now: Date): boolean {
  return clock.businessDate(now) === isoDate
}
