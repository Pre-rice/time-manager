import { createBusinessTimeZone, type BusinessTimeZone } from '@tm/shared'

/**
 * 业务时区显示层 —— 界面做「日期归属」与格式化时**唯一**的入口。
 *
 * 依据 `docs/drafts/数据一致性与任务可靠性设计.md` §四：
 *   - 存储一律 UTC；代码内部一律 UTC；
 *   - 「今天」「今日日程」这类**业务日期**按配置的业务时区计算，**只有一处**做这个换算；
 *   - 客户端**不自己猜**时区：`tzid` 来自 `GET /health` 的 `timezone` 字段。
 *
 * 换算本身在 `@tm/shared` 的 `createBusinessTimeZone`（二分实现，对 DST 正确）。
 * 本文件只负责「把它包成界面好用的形状」，**不重复实现换算**。
 */

export interface Clock {
  /** IANA 时区标识，来自服务端 `/health` */
  readonly tzid: string
  /** 原生换算器 —— 需要精确时刻时用它 */
  readonly zone: BusinessTimeZone
  /** 某个 UTC 时刻落在业务时区的哪一天（`YYYY-MM-DD`） */
  businessDate(at: Date): string
  /** 业务日期 + 该日的分钟数（0–1439）→ 该时刻的 UTC Date */
  fromBusinessDateTime(isoDate: string, minuteOfDay: number): Date
  /** 业务日期串 → 该业务日的起止（`[start, end)`，UTC） */
  businessDayRange(isoDate: string): { start: Date; end: Date }
  /** `HH:MM`（业务时区的墙钟时刻） */
  formatTime(at: Date): string
  /** `M月D日` */
  formatDate(at: Date): string
  /** `M月D日 周X` */
  formatDateWithWeekday(at: Date): string
}

/** 星期中文名。索引 0 = 周日，与 `Date.getUTCDay()` 一致 */
const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'] as const

export function weekdayName(isoDate: string): string {
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay()
  const name = WEEKDAY_NAMES[dow]
  if (name === undefined) throw new Error(`非法星期：${String(dow)}`)
  return name
}

export function weekdayShort(isoDate: string): string {
  return `周${weekdayName(isoDate)}`
}

/**
 * 业务日期串的算术（只做日期加减，不碰时刻）。
 *
 * 用 UTC 构造再取 UTC 分量：这样加减天数不会被运行环境的本地时区影响。
 */
export function addDays(isoDate: string, days: number): string {
  const base = new Date(`${isoDate}T00:00:00Z`)
  if (Number.isNaN(base.getTime())) throw new Error(`非法日期：${isoDate}`)
  base.setUTCDate(base.getUTCDate() + days)
  return base.toISOString().slice(0, 10)
}

/** 两个业务日期相差几天（`b - a`） */
export function daysBetween(a: string, b: string): number {
  const ms = new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()
  return Math.round(ms / 86_400_000)
}

/**
 * 「今天在学期里的位置」—— 今天页标题下面那行「第 N 教学周」就是它算出来的。
 *
 * ⚠️ 复旦的周次**从周日算起**（第 1 周的周日就是学期起始日，见
 * `packages/shared/src/fudan/types.ts` 的 `FudanSemester`）。
 * 但这里的算法**不需要知道一周从哪天开始**：直接从起始日数天数 ——
 * `floor((今天 − 起始日) / 7) + 1`，起始日当天就是第 1 周。
 *
 * 实测对齐：起始日 `2026-09-06`、`2026-09-18`（周五）→ 第 2 周，
 * 与教务给出的 `currentWeek: 2` 一致。
 *
 * 三种情形分开表达，**不把「不在学期内」压成一个数字**：
 * 开学前显示「学期未开始」、学期后显示「学期已结束」，
 * 都比「第 -3 教学周」或「未设置学期起始日」诚实。
 */
export type SemesterPosition =
  { kind: 'before' } | { kind: 'during'; week: number } | { kind: 'after' }

export function semesterPosition(
  todayIso: string,
  semester: { startDate: string; endDate: string },
): SemesterPosition {
  const sinceStart = daysBetween(semester.startDate, todayIso)
  if (sinceStart < 0) return { kind: 'before' }
  // 用日期比而不是周次比：总周数教务不一定给（`weekCount` 可为 null）
  if (daysBetween(semester.endDate, todayIso) > 0) return { kind: 'after' }
  return { kind: 'during', week: Math.floor(sinceStart / 7) + 1 }
}

/** 该业务日期所在周的周一（ISO 周：周一为一周之首） */
export function startOfWeek(isoDate: string): string {
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay()
  // getUTCDay: 0=周日 … 6=周六。要的是周一
  const offset = dow === 0 ? -6 : 1 - dow
  return addDays(isoDate, offset)
}

/** 某月有多少天 */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * 按**自然月**加减（不是按天数）。
 *
 * 日号超出目标月的天数时**夹到该月最后一天**（1/31 加一个月 → 2/28 或 2/29）。
 * 为什么不直接 `addDays(30)`：跨月天数不齐（31/30/2 月），加 30 天可能落到
 * 同一个月的另一天、也可能跳过一个月。日历页的「上个月/下个月」要的是自然月。
 *
 * ⚠️ 夹取是**必要的**，不是可选：1 月 31 日加一个月若不夹，
 * `Date.UTC(y, 1, 31)` 会溢出成 3 月 3 日，直接跳过 2 月。
 */
export function addMonths(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  if (y === undefined || m === undefined || d === undefined) {
    throw new Error(`非法业务日期：${isoDate}`)
  }
  const targetMonthIndex = m - 1 + months
  const targetYear = y + Math.floor(targetMonthIndex / 12)
  const normalizedMonthIndex = ((targetMonthIndex % 12) + 12) % 12
  const lastDay = daysInMonth(targetYear, normalizedMonthIndex + 1)
  const day = Math.min(d, lastDay)
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  return `${pad(targetYear, 4)}-${pad(normalizedMonthIndex + 1)}-${pad(day)}`
}

/** `YYYY-MM` 月份串 */
export function monthKey(isoDate: string): string {
  return isoDate.slice(0, 7)
}

export function createClock(tzid: string): Clock {
  const zone = createBusinessTimeZone(tzid)

  function businessDate(at: Date): string {
    const p = zone.businessDate(at)
    return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(
      p.day,
    ).padStart(2, '0')}`
  }

  return {
    tzid,
    zone,
    businessDate,

    fromBusinessDateTime(isoDate, minuteOfDay) {
      const [y, m, d] = isoDate.split('-').map(Number)
      if (y === undefined || m === undefined || d === undefined) {
        throw new Error(`非法业务日期：${isoDate}`)
      }
      if (minuteOfDay < 0 || minuteOfDay > 1440) {
        throw new Error(`钟面分钟数超出 [0, 1440]：${String(minuteOfDay)}`)
      }

      // 该业务日的真实边界（半开区间）。用它来**夹住**结果 —— 见下面那段说明。
      const { start: dayStart, end: dayEnd } = zone.businessDayRange({ year: y, month: m, day: d })

      // ⚠️ **不能只用「墙钟分钟」做修正**。这是实测踩到的 bug：
      //
      // 初始估算 `Date.UTC(y, m-1, d) + minuteOfDay` 会把钟面时间先当成 UTC，
      // 于是对 23:59 这类接近日界的时刻，估算结果落在**次日**。而
      // 「次日 23:59 的墙钟分钟」也等于 1439 —— 修正循环于是**在错误的那一天收敛**，
      // 返回一个「钟面时间对、日期错一天」的时刻。
      //
      // 实测（Asia/Shanghai，2026-09-12）：
      //   m=720  → 2026-09-12T04:00Z  ✅（12:00 北京）
      //   m=1439 → 2026-09-13T15:59Z  ❌ 应为 2026-09-12T15:59Z，**晚了一整天**
      //
      // 所以同时校验**日期**：候选必须落在本业务日内。用「目标分钟 − 业务日内的分钟」
      // 做修正量，这个量不会把候选推出本日之外。
      let candidate = new Date(Date.UTC(y, m - 1, d, 0, 0, 0) + minuteOfDay * 60_000)
      for (let i = 0; i < 3; i++) {
        const offsetMinutes = Math.round((candidate.getTime() - dayStart.getTime()) / 60_000)
        const delta = minuteOfDay - offsetMinutes
        if (delta === 0) return candidate
        candidate = new Date(candidate.getTime() + delta * 60_000)
      }

      const finalOffset = Math.round((candidate.getTime() - dayStart.getTime()) / 60_000)
      if (finalOffset !== minuteOfDay) {
        // 不猜：钟面时间在该日不存在（DST 跳变）时如实抛错，由调用方决定
        throw new Error(
          `业务时区 ${tzid} 的 ${isoDate} 不存在钟面时刻 ${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`,
        )
      }

      // `minuteOfDay === 1440` 表示「当日 24:00」，按半开区间即次日的 00:00。
      if (candidate.getTime() >= dayEnd.getTime()) return dayEnd
      return candidate
    },

    businessDayRange(isoDate) {
      const [y, m, d] = isoDate.split('-').map(Number)
      if (y === undefined || m === undefined || d === undefined) {
        throw new Error(`非法业务日期：${isoDate}`)
      }
      return zone.businessDayRange({ year: y, month: m, day: d })
    },

    formatTime(at) {
      const p = zone.toBusinessDateTime(at)
      return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
    },

    formatDate(at) {
      const p = zone.toBusinessDateTime(at)
      return `${p.month}月${p.day}日`
    },

    formatDateWithWeekday(at) {
      const p = zone.toBusinessDateTime(at)
      const iso = `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(
        p.day,
      ).padStart(2, '0')}`
      return `${p.month}月${p.day}日 ${weekdayShort(iso)}`
    },
  }
}

/**
 * 相对时间（「3 分钟前」）。
 *
 * ⚠️ **未来时刻显示为「刚刚」，不显示「-2 分钟前」**：这只发生在
 * 客户端时钟比服务端慢的情况下，说明本机时钟有偏差；显示负数会让人困惑。
 * 时钟本身的偏差在设置页如实提示，不在这里掩盖。
 */
export function formatRelative(at: Date, now: Date = new Date()): string {
  const diffMs = now.getTime() - at.getTime()
  if (diffMs < 60_000) return '刚刚'
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月前`
  return `${Math.floor(months / 12)} 年前`
}

/* `formatDuration`（分钟 → 「1 小时 30 分」）2026-09-13 删掉了：
 * 它唯一的用处是竖向时间轴的日程块（`EventBlock`，已删）。
 * 日视图里时间是「07:00–07:45」这种起止形式，不需要时长文案。 */
