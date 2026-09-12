import { createBusinessTimeZone, type BusinessDate } from '@tm/shared/time'
import { DEFAULT_TZID } from '../data/config.js'

/**
 * 界面侧的日期与时刻格式化。
 *
 * 依据 `ARCHITECTURE.md` 数据节：**「今天」「今天是几号」这类业务日期一律按业务时区算**，
 * 且换算只允许有一处实现。所以这里的每个函数都走 `@tm/shared/time` 的
 * `createBusinessTimeZone`，**不自己拼日期字符串、不自己减时区偏移**。
 *
 * 旧项目的对应错误：截止时间被 4 个地方各解析一遍、格式假设不一致，
 * 于是同一个 DDL 在列表和日历上显示成不同的日子。
 */

/**
 * 业务时区换算器（单例）。
 *
 * 时区标识目前是常量；拿到服务端 `/health` 的 `timezone` 后，
 * 应用会以服务端为准（见 `src/data/session.tsx`）。这里保留可变性是为了那一步，
 * 但**创建只在模块加载时发生一次**（`Intl.DateTimeFormat` 不便宜）。
 */
let tzid = DEFAULT_TZID
let tz = createBusinessTimeZone(tzid)

/** 服务端的业务时区与本地默认不同时，在这里切过去（换算口径以服务端为准） */
export function setBusinessTimeZone(nextTzid: string): void {
  if (nextTzid === tzid) return
  tzid = nextTzid
  tz = createBusinessTimeZone(nextTzid)
}

export function getBusinessTimeZone() {
  return tz
}

export function currentTzid(): string {
  return tzid
}

/** UTC 时刻 → 业务日期（`YYYY-MM-DD`） */
export function businessDateOf(at: Date): string {
  const d = tz.businessDate(at)
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`
}

/** `YYYY-MM-DD` → 业务日期结构。非法字符串直接抛错，不猜 */
export function parseBusinessDate(value: string): BusinessDate {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (m === null) throw new Error(`非法日期字符串：${value}`)
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

/** 业务日 `00:00` 对应的 UTC 区间 `[start, end)` */
export function businessDayRange(date: string): { start: Date; end: Date } {
  return tz.businessDayRange(parseBusinessDate(date))
}

/** 在业务日期上加减天数（用 UTC 算术移动「日历格子」，与时刻无关） */
export function addDays(date: string, days: number): string {
  const d = parseBusinessDate(date)
  const shifted = new Date(Date.UTC(d.year, d.month - 1, d.day) + days * 86_400_000)
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(
    shifted.getUTCDate(),
  ).padStart(2, '0')}`
}

/** 业务日期的星期（0=周日 … 6=周六），用 UTC 日历字段算，不涉时刻 */
export function dayOfWeek(date: string): number {
  const d = parseBusinessDate(date)
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay()
}

/** 周一为一周之首（中文习惯），返回该周周一的业务日期 */
export function startOfWeek(date: string): string {
  const dow = dayOfWeek(date)
  // 周日的 dow 是 0，按 ISO 周算它属于上一周的末尾，所以要往前 6 天
  const back = dow === 0 ? 6 : dow - 1
  return addDays(date, -back)
}

export function startOfMonth(date: string): string {
  const d = parseBusinessDate(date)
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-01`
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 该月 1 号是周几（0=周日） */
export function firstDayOfWeekOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

export function weekdayName(date: string): string {
  return WEEKDAY_NAMES[dayOfWeek(date)] ?? ''
}

/** 紧凑的周几，用于月视图表头（`日 一 二 …`） */
export const WEEKDAY_HEADS = ['日', '一', '二', '三', '四', '五', '六'] as const

/**
 * UTC 时刻 → 业务时区的 `HH:MM`。
 *
 * 用 `tz.toBusinessDateTime()`，**不用 `Date.prototype.getHours()`** ——
 * 后者取的是**设备**时区，用户手机时区与业务时区不一致时会整体偏移。
 */
export function clockOf(at: Date): string {
  const p = tz.toBusinessDateTime(at)
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

/** 「今天」「明天」「昨天」等相对说法；超出这个范围返回 `M月D日` */
export function relativeDayLabel(date: string, today: string): string {
  const diff = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  )
  if (diff === 0) return '今天'
  if (diff === 1) return '明天'
  if (diff === 2) return '后天'
  if (diff === -1) return '昨天'
  const d = parseBusinessDate(date)
  return `${d.month} 月 ${d.day} 日`
}

/** 「3 月 4 日 周三」 */
export function fullDayLabel(date: string): string {
  const d = parseBusinessDate(date)
  return `${d.month} 月 ${d.day} 日 ${weekdayName(date)}`
}

/** 「相差几天」的友好说法，用于 DDL 与「X 分钟前同步」 */
export function humanizeSince(thenIso: string, now: Date): string {
  const diffMs = now.getTime() - Date.parse(thenIso)
  if (Number.isNaN(diffMs)) return '时间未知'
  if (diffMs < 0) return '刚刚'

  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`

  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return `${Math.floor(days / 30)} 个月前`
}

/** 时长 → `2 小时` / `1 小时 30 分` / `45 分钟` */
export function humanizeDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} 分钟`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}

/** DDL 的说法：今天 22:00 / 明天 09:00 / 3 月 10 日 */
export function deadlineLabel(deadlineIso: string, today: string, now: Date): string {
  const date = businessDateOf(new Date(deadlineIso))
  const rel = relativeDayLabel(date, today)
  if (date === today) return `今天 ${clockOf(new Date(deadlineIso))}`
  if (rel === '明天' || rel === '后天' || rel === '昨天') {
    return `${rel} ${clockOf(new Date(deadlineIso))}`
  }
  // 已过去的天数用「逾期 N 天」，但不在这里判断——交给调用方（它知道 today）
  void now
  return rel
}
