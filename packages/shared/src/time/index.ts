/**
 * 业务时区换算 —— 全项目**唯一**做「UTC ↔ 业务日期」换算的地方。
 *
 * 规则（见 ARCHITECTURE.md 数据节）：
 *   - 存储一律 UTC；代码内部一律 UTC。
 *   - 「今天」「今日日程」这类**业务日期**，按配置的业务时区（默认 Asia/Shanghai）换算。
 *   - 换算只允许在这一处发生；别处不得自己拼日期。
 *
 * 为什么不用 dayjs / date-fns-tz：Node 24 与各客户端运行时都已内置完整 ICU，
 * `Intl.DateTimeFormat` 能直接做 IANA 时区换算。少一个依赖，少一处版本漂移。
 *
 * 为什么用二分而不是「格式化后减偏移」：后者在夏令时切换日会算错（偏移在一天之内变了）。
 * 二分对 DST 天然正确，且 Asia/Shanghai 无 DST 时退化为常数级开销。
 */

/** 业务日期（不含时刻） */
export interface BusinessDate {
  year: number
  /** 1–12 */
  month: number
  /** 1–31 */
  day: number
}

/** 业务时区里的墙钟时刻 */
export interface BusinessDateTime extends BusinessDate {
  /** 0–23 */
  hour: number
  /** 0–59 */
  minute: number
  /** 0–59 */
  second: number
}

const MS_PER_DAY = 86_400_000

/** 把 -?YYYY-MM-DD 形式的 year 归一化为正数（Intl 用 "era" 区分公元前，本项目用不到） */
function toPositiveYear(y: number): number {
  return y > 0 ? y : 1 - y
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

/** 业务日期的 ISO 形式（YYYY-MM-DD） */
export function formatBusinessDate(d: BusinessDate): string {
  return `${pad(d.year, 4)}-${pad(d.month)}-${pad(d.day)}`
}

/** 比较两个业务日期，返回 -1 / 0 / 1 */
export function compareBusinessDate(a: BusinessDate, b: BusinessDate): -1 | 0 | 1 {
  if (a.year !== b.year) return a.year < b.year ? -1 : 1
  if (a.month !== b.month) return a.month < b.month ? -1 : 1
  if (a.day !== b.day) return a.day < b.day ? -1 : 1
  return 0
}

export interface BusinessTimeZone {
  /** IANA 时区标识，例如 Asia/Shanghai */
  readonly tzid: string

  /**
   * 某一 UTC 时刻落在业务时区的哪一天。
   * @param at 默认取当前时刻
   */
  businessDate(at?: Date): BusinessDate

  /**
   * 某一 UTC 时刻在业务时区里的墙钟时刻。
   * @param at 默认取当前时刻
   */
  toBusinessDateTime(at?: Date): BusinessDateTime

  /**
   * 业务日期的起点（该日 00:00:00.000 在业务时区）对应的 UTC 时刻。
   * 返回 `[startInclusive, endExclusive)`，即该业务日的完整时间区间，
   * 可直接用于「按业务日查日程」的区间查询。
   *
   * 夏令时切换日可能是 23 小时或 25 小时 —— 这里返回真实的区间边界，
   * 不做「加 24 小时」这种假设。
   */
  businessDayRange(date: BusinessDate): { start: Date; end: Date }

  /**
   * 用业务时区把某一 UTC 时刻格式化为人类可读字符串（用于界面展示与日志）。
   * 注意：**不要**用它参与业务判断，业务判断用 businessDate()。
   */
  format(at: Date, style?: 'date' | 'datetime'): string
}

/**
 * 创建一个业务时区换算器。
 *
 * @param tzid IANA 时区标识。传入非法标识会在创建时立即抛错（不静默退化为 UTC）——
 *             这是「禁止用默认值顶替真实数据」在配置层的落地。
 */
export function createBusinessTimeZone(tzid: string): BusinessTimeZone {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch (cause) {
    throw new Error(`非法时区标识：${tzid}`, { cause })
  }

  const partsCache = new Map<number, BusinessDateTime>()

  function partsOf(at: Date = new Date()): BusinessDateTime {
    const key = at.getTime()
    const cached = partsCache.get(key)
    if (cached !== undefined) return cached

    const parts = formatter.formatToParts(at)
    const get = (type: Intl.DateTimeFormatPartTypes): string => {
      const found = parts.find((p) => p.type === type)
      if (found === undefined) {
        // 结构不符预期时立即抛错，不猜测、不兜底
        throw new Error(`Intl 未能给出 ${type} 部分（时区 ${tzid}）`)
      }
      return found.value
    }

    const value: BusinessDateTime = {
      year: toPositiveYear(Number(get('year'))),
      month: Number(get('month')),
      day: Number(get('day')),
      hour: Number(get('hour')),
      minute: Number(get('minute')),
      second: Number(get('second')),
    }

    // 只缓存最近若干个时刻，避免长跑进程里 Map 无限增长
    if (partsCache.size > 512) partsCache.clear()
    partsCache.set(key, value)
    return value
  }

  function businessDate(at: Date = new Date()): BusinessDate {
    const { year, month, day } = partsOf(at)
    return { year, month, day }
  }

  /**
   * 在 [lo, hi] 内二分，找出第一个「业务日期 >= target」的 UTC 时刻。
   * 业务日期的字典序与 UTC 时刻同向单调，故二分成立。
   */
  function firstInstantAtOrAfter(target: BusinessDate, lo: number, hi: number): number {
    let low = lo
    let high = hi
    // 不变量：high 满足条件；low 未必
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2)
      if (compareBusinessDate(businessDate(new Date(mid)), target) >= 0) {
        high = mid
      } else {
        low = mid + 1
      }
    }
    return low
  }

  /** 该业务日的起点对应的 UTC 毫秒 */
  function startOfBusinessDayMs(date: BusinessDate): number {
    const approx = Date.UTC(date.year, date.month - 1, date.day)
    const lo = approx - MS_PER_DAY
    const hi = approx + MS_PER_DAY

    // 前提校验：二分要求「业务日期 >= target」在 hi 处成立。
    if (compareBusinessDate(businessDate(new Date(hi)), date) < 0) {
      throw new Error(
        `内部错误：二分上界未覆盖目标业务日 ${formatBusinessDate(date)}（时区 ${tzid}）`,
      )
    }

    const found = firstInstantAtOrAfter(date, lo, hi)
    const actual = partsOf(new Date(found))
    // 二分找到的是「该业务日的第一个时刻」。若它不是 00:00:00，
    // 说明当天在午夜发生了时间跳变（DST 跳变等）。这时**不静默接受**：
    // 业务日的起点定义会变得含糊（是跳变前的 00:00 还是跳变后的 01:00？），
    // 交给调用方决策，而不是我们替它猜。
    if (actual.hour !== 0 || actual.minute !== 0 || actual.second !== 0) {
      throw new Error(
        `业务日 ${formatBusinessDate(date)} 在时区 ${tzid} 的起点不是午夜` +
          `（实为 ${pad(actual.hour)}:${pad(actual.minute)}:${pad(actual.second)}）。` +
          `该时区当天存在时间跳变，需显式定义业务日起点。`,
      )
    }
    return found
  }

  return {
    tzid,
    businessDate,
    toBusinessDateTime: partsOf,

    businessDayRange(date) {
      const start = new Date(startOfBusinessDayMs(date))
      const nextDay: BusinessDate = (() => {
        const d = new Date(Date.UTC(date.year, date.month - 1, date.day) + MS_PER_DAY)
        return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
      })()
      const end = new Date(startOfBusinessDayMs(nextDay))
      return { start, end }
    },

    format(at, style = 'datetime') {
      const p = partsOf(at)
      const datePart = formatBusinessDate(p)
      if (style === 'date') return datePart
      return `${datePart} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`
    },
  }
}
