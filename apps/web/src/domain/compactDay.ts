import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { DAY_MIN_BAR_WIDTH_PCT } from '../styles/tokens.js'
import type { Clock } from './time.js'

/**
 * 日视图横轴的布局 —— 把「一天」投影到一条 24 小时的刻度带上。
 *
 * ## 形态是用户逐轮定稿的
 *
 * 规格全文见 `docs/视图与交互设计.md` §八。这里只记**与本文件有关**的两条：
 *
 * 1. **刻度带是固定高度的一条**，不随重叠数变化。
 * 2. **重叠不分层** —— 用户的原话：「时间有重叠的任务直接让它重叠就好了，
 *    晚的任务盖在早的上面即可（一是重叠本来就不常见，二是两层反而还不好看）」。
 *    所以这里**不再算行号**，渲染层按开始时刻升序画，后画的自然盖住先画的。
 *    （旧实现为此写了一整套贪心分行算法，已随这条决定删除。）
 *
 * ## 这一层是纯函数
 *
 * 输入数据与几何常量，输出百分比坐标，不碰 DOM。所以能在 vitest 里直接测 ——
 * **精确到分钟的比例计算、跨午夜截断、最小宽度**这几件事最容易写错，必须能测。
 *
 * ## 为什么用百分比而不是像素
 *
 * 横轴宽度由容器决定（桌面、窄屏各不相同），而纯函数不该知道容器多宽。
 * 用 0–100 的比例表达，宽度的事交给 CSS。
 */

/** 位置用「横轴上的百分比」表达，0 = 00:00，100 = 24:00 */
export interface TimedBar {
  occurrence: EventOccurrence
  /** 左端（`left` 百分比） */
  leftPct: number
  /** 宽度百分比。**已应用最小宽度**，否则 5 分钟的事在轴上会看不见 */
  widthPct: number
}

/** 待办在横轴上的位置：一根竖线 */
export interface DeadlineMark {
  taskId: string
  title: string
  /** 截止时刻在横轴上的百分比 */
  atPct: number
  timeLabel: string
}

/** 一天的横轴布局 */
export interface DayBandLayout {
  /** 按开始时刻升序 —— 渲染时**照这个顺序画**，晚的才会盖住早的 */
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

export function layoutDayBand(
  occurrences: readonly EventOccurrence[],
  tasks: readonly TaskRow[],
  clock: Clock,
  /** 要布局的是哪一天（业务日期串）。「现在」竖线只在它等于今天时才画 */
  isoDate: string,
  now: Date,
): DayBandLayout {
  const sorted = [...occurrences].sort((a, b) => a.startAt.localeCompare(b.startAt))

  const bars: TimedBar[] = sorted.map((occ) => {
    const startMinute = minuteOfDay(clock, new Date(occ.startAt))
    // 跨午夜的**右端截到 24:00**
    const endMinute = Math.min(startMinute + occ.durationMin, MINUTES_PER_DAY)
    const leftPct = pctOfMinute(startMinute)
    const rawWidth = pctOfMinute(endMinute - startMinute)
    // 最小宽度可能把右端顶出 24:00 之外，所以要**再夹一次**：
    // 宁可这条看起来短一点，也不能让横条溢出容器。
    const widthPct = Math.min(
      Math.max(rawWidth, DAY_MIN_BAR_WIDTH_PCT),
      100 - leftPct,
    )
    return { occurrence: occ, leftPct, widthPct }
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
 * 刻度带上的整数刻度（0…24 共 25 个）。
 *
 * 每个整数时刻都有一根「尺子式」突出；**数字**只每 3 小时写一个
 * （见 `DAY_LABEL_STEP_HOURS` 与 `DAY_STRONG_HOURS`），渲染层自己挑。
 */
export function hourNotches(): { hour: number; leftPct: number }[] {
  const out: { hour: number; leftPct: number }[] = []
  for (let hour = 0; hour <= 24; hour += 1) {
    out.push({ hour, leftPct: pctOfMinute(hour * 60) })
  }
  return out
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
