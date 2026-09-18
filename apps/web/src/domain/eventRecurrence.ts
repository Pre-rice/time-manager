import { expandOccurrences } from '@tm/shared/recurrence'
import type { EventRow } from '@tm/shared/contracts'
import type { Clock } from './time.js'

/**
 * 「重复」那一行的**界面状态 ↔ RRULE 字符串**的换算。
 *
 * ## 为什么单独一个模块
 *
 * 界面上「重复」是三个框（频率 / 起始日期 / 结束逻辑），而库里存的是
 * RFC 5545 的整行文本。两边互转的规则必须**逐条可测** —— 它踩错一步
 * 就是「用户以为排了 10 次，实际排了别的次数」这类不报错的错。
 *
 * ## 三条硬规则
 *
 * 1. **只写规则、不写 `DTSTART`** —— P1 冻结的契约（`DTSTART` 与
 *    `startAt`/`tzid` 是同一件事的两种表示，存两份必然漂移）。
 * 2. **原样保留 `RDATE` / `EXDATE` 附加行**。演示数据里的「离散数学·第 3 周停课」
 *    就靠 `EXDATE` 表达。如果重建规则时把它丢了，用户改一次频率就会
 *    **静默地**把那几周的停课取消掉 —— 那是丢数据，不是降级。
 * 3. **界面上表达不了的规则一律标成 `custom` 并原样保留**，不硬套进
 *    五个预设里。无穷规则（既无 `COUNT` 也无 `UNTIL`）、`FREQ=YEARLY`、
 *    `INTERVAL=3`、带了 `DTSTART` 的历史数据，都属于这一类。
 *    「套一个最接近的预设」会把用户的规则改掉而不告诉他。
 */

/** 频率档位。「按周次」已删掉（用户定案），这里不再有它 */
export type RepeatFreq = 'none' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'custom'

/** `BYDAY` 的取值。顺序固定为周一 → 周日，与界面上七个格子一致 */
export const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const
export type WeekdayCode = (typeof WEEKDAY_CODES)[number]

/** 七个格子上的字 */
export const WEEKDAY_LABEL: Record<WeekdayCode, string> = {
  MO: '一',
  TU: '二',
  WE: '三',
  TH: '四',
  FR: '五',
  SA: '六',
  SU: '日',
}

/** 结束逻辑 —— **只有两种**（用户定案）。「永不结束」界面上表达不了 */
export type RepeatEnd =
  | { kind: 'count'; count: number }
  | { kind: 'until'; date: string }

export interface RepeatState {
  freq: RepeatFreq
  /** `BYDAY` 的七个格子。仅 `weekly` / `biweekly` 有意义 */
  bydays: readonly WeekdayCode[]
  end: RepeatEnd
  /** **整条系列的起始日**（= 源记录 `startAt` 所在业务日），不是「这一次」的日期 */
  startDate: string
  /** `RDATE` / `EXDATE` 等附加行，原样保留（见模块头第 2 条） */
  extras: readonly string[]
  /** 原始规则串。`freq === 'custom'` 时原样回写 */
  raw: string | null
}

/** 界面上能表达的五档 + 「不重复」*/
export const FREQ_OPTIONS: readonly { key: RepeatFreq; label: string }[] = [
  { key: 'none', label: '不重复' },
  { key: 'daily', label: '每天' },
  { key: 'weekly', label: '每周' },
  { key: 'biweekly', label: '每两周' },
  { key: 'monthly', label: '每月' },
]

/** 频率框里显示的四个字 */
export function freqLabel(freq: RepeatFreq): string {
  return FREQ_OPTIONS.find((o) => o.key === freq)?.label ?? '自定义规则'
}

/**
 * 一行摘要（用于抬头那条「重复日程 · 每周一 · 共 10 次」）。
 *
 * 与 `freqLabel` 分开：频率框里只写「每周」（周几由旁边七个格子表达），
 * 而摘要里必须把周几说出来，否则抬头读不出这条系列到底怎么重复。
 */
export function repeatSummary(state: RepeatState): string {
  const days = state.bydays.map((c) => WEEKDAY_LABEL[c]).join('、')
  switch (state.freq) {
    case 'none':
      return '不重复'
    case 'daily':
      return '每天'
    case 'weekly':
      return days.length === 0 ? '每周' : `每周${days}`
    case 'biweekly':
      return days.length === 0 ? '每两周' : `每两周的周${days}`
    case 'monthly':
      return '每月'
    case 'custom':
      return '自定义规则'
  }
}

/** 结束逻辑的摘要。**算不出总次数时如实说「自定义结束」，不编一个数** */
export function endSummary(state: RepeatState): string {
  if (state.freq === 'custom') return '自定义结束'
  if (state.end.kind === 'count') return `共 ${String(state.end.count)} 次`
  const [, m, d] = state.end.date.split('-')
  return `到 ${String(Number(m))}月${String(Number(d))}日`
}

/** 抬头那条标识：「每周一 · 共 10 次」 */
export function seriesIdentity(state: RepeatState): string {
  if (state.freq === 'none') return '不重复'
  return `${repeatSummary(state)} · ${endSummary(state)}`
}

/**
 * 某个业务日期对应的 `BYDAY` 码。
 *
 * ⚠️ 用**日期串**算，不用 `Date` 的 `getUTCDay()` —— 业务日期的星期与运行环境
 * 时区、与 UTC 都可能差一天（与 `EventForm.buildRrule` 原来那条注释同一条理由）。
 */
export function weekdayCodeOf(isoDate: string): WeekdayCode {
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay()
  // getUTCDay: 0=周日 … 6=周六。WEEKDAY_CODES 从周一开始
  const index = dow === 0 ? 6 : dow - 1
  const code = WEEKDAY_CODES[index]
  if (code === undefined) throw new Error(`非法星期：${String(dow)}`)
  return code
}

// ─────────────────────────────────────────────────────────────────────────────
// 解析
// ─────────────────────────────────────────────────────────────────────────────

/** `RRULE` 行里我们认得的键。出现别的键 → `custom`（界面上表达不了） */
const KNOWN_PARTS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'COUNT', 'UNTIL'])

/**
 * RRULE 文本 → 界面状态。
 *
 * @param rrule 库里存的规则串（`null` = 不重复）
 * @param startDate **整条系列的起始日**（业务日期串）。由调用方从源记录的
 *                  `startAt` 算好传进来 —— 本函数不自己算「今天」，也不猜
 * @param clock 用于把 `UNTIL` 的 UTC 时刻还原成业务日期
 */
export function parseRepeat(rrule: string | null, startDate: string, clock: Clock): RepeatState {
  const empty = (freq: RepeatFreq, raw: string | null): RepeatState => ({
    freq,
    bydays: [],
    end: { kind: 'count', count: 1 },
    startDate,
    extras: [],
    raw,
  })

  if (rrule === null || rrule.trim().length === 0) return empty('none', null)

  const lines = rrule
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim().length > 0 && !line.trimStart().startsWith('#'))

  const ruleLines = lines.filter((line) => sectionName(line) === 'RRULE')
  const extras = lines.filter((line) => sectionName(line) !== 'RRULE')

  /** 表达不了的形态一律 `custom`：原样保留，绝不硬套预设（见模块头第 3 条） */
  const custom = (): RepeatState => ({
    freq: 'custom',
    bydays: [],
    end: { kind: 'count', count: 1 },
    startDate,
    extras,
    raw: rrule,
  })

  if (ruleLines.length !== 1) return custom()
  // 带了 `DTSTART` 的历史数据：重建会和它打架，所以整条按自定义处理
  if (extras.some((line) => sectionName(line) === 'DTSTART')) return custom()

  const ruleLine = ruleLines[0]
  if (ruleLine === undefined) return custom()
  const body = ruleLine.slice(ruleLine.indexOf(':') + 1)

  const parts = new Map<string, string>()
  for (const piece of body.split(';')) {
    if (piece.trim().length === 0) continue
    const eq = piece.indexOf('=')
    if (eq === -1) return custom()
    const key = piece.slice(0, eq).trim().toUpperCase()
    if (!KNOWN_PARTS.has(key)) return custom()
    if (parts.has(key)) return custom() // 同一个键出现两次 → 哪次算数是库的实现细节，不猜
    parts.set(key, piece.slice(eq + 1).trim())
  }

  const freqValue = parts.get('FREQ')
  const interval = Number(parts.get('INTERVAL') ?? '1')
  const bydayValue = parts.get('BYDAY')
  const countValue = parts.get('COUNT')
  const untilValue = parts.get('UNTIL')

  let freq: RepeatFreq
  if (freqValue === 'DAILY' && interval === 1) freq = 'daily'
  else if (freqValue === 'WEEKLY' && interval === 1) freq = 'weekly'
  else if (freqValue === 'WEEKLY' && interval === 2) freq = 'biweekly'
  else if (freqValue === 'MONTHLY' && interval === 1) freq = 'monthly'
  else return custom()

  // `每天` / `每月` 上挂 `BYDAY` 表达不了，不套
  if (freq !== 'weekly' && freq !== 'biweekly' && bydayValue !== undefined) return custom()

  const bydays: WeekdayCode[] = []
  if (bydayValue !== undefined) {
    for (const raw of bydayValue.split(',')) {
      const code = raw.trim().toUpperCase()
      if (!(WEEKDAY_CODES as readonly string[]).includes(code)) return custom()
      if (!bydays.includes(code as WeekdayCode)) bydays.push(code as WeekdayCode)
    }
    if (bydays.length === 0) return custom()
    // 固定成周一→周日的顺序：否则同一份规则会因为书写顺序不同而显示成两种样子
    bydays.sort((a, b) => WEEKDAY_CODES.indexOf(a) - WEEKDAY_CODES.indexOf(b))
  }

  let end: RepeatEnd
  if (countValue !== undefined && untilValue === undefined) {
    const count = Number(countValue)
    if (!Number.isInteger(count) || count < 1) return custom()
    end = { kind: 'count', count }
  } else if (untilValue !== undefined && countValue === undefined) {
    // `COUNT` 与 `UNTIL` 同时存在时展开器取交集（两者都生效），界面上表达不了 → custom
    const date = businessDateOfIcs(untilValue, clock)
    if (date === null) return custom()
    end = { kind: 'until', date }
  } else {
    // 既无 COUNT 也无 UNTIL = 永不结束。展开器支持，但界面**只画两种**
    // （用户定案），所以按自定义处理，不替用户编一个次数
    return custom()
  }

  return { freq, bydays, end, startDate, extras, raw: rrule }
}

function sectionName(line: string): string {
  const colon = line.indexOf(':')
  if (colon === -1) return ''
  return line.slice(0, colon).split(';')[0]?.trim().toUpperCase() ?? ''
}

/** ICS 的 UTC 取值（`20261116T155959Z`）→ 业务日期串。解析不了返回 `null`（不猜） */
function businessDateOfIcs(value: string, clock: Clock): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|[+-]\d{2}:?\d{2})$/.exec(
    value.trim(),
  )
  if (match === null) return null
  const [, y, mo, d, h, mi, s, zone] = match
  if (
    y === undefined ||
    mo === undefined ||
    d === undefined ||
    h === undefined ||
    mi === undefined ||
    s === undefined ||
    zone === undefined
  ) {
    return null
  }
  const wall = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  )
  let ms = wall
  if (zone !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1
    const digits = zone.slice(1).replace(':', '')
    const offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)))
    ms = wall - offsetMin * 60_000
  }
  return clock.businessDate(new Date(ms))
}

// ─────────────────────────────────────────────────────────────────────────────
// 生成
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 界面状态 → RRULE 文本（`null` = 不重复）。
 *
 * @throws 每周 / 每两周一天都没选、次数不是正整数时**抛错**。
 *         这两件事都不许替用户猜一个值 —— 猜出来的规则会安静地排错次数。
 */
export function buildRepeat(state: RepeatState, clock: Clock): string | null {
  if (state.freq === 'none') return null
  // 表达不了的规则原样回写：没动过它就不许改它
  if (state.freq === 'custom') return state.raw

  const parts: string[] = []
  switch (state.freq) {
    case 'daily':
      parts.push('FREQ=DAILY')
      break
    case 'weekly':
      parts.push('FREQ=WEEKLY')
      break
    case 'biweekly':
      parts.push('FREQ=WEEKLY', 'INTERVAL=2')
      break
    case 'monthly':
      parts.push('FREQ=MONTHLY')
      break
  }

  if (state.freq === 'weekly' || state.freq === 'biweekly') {
    if (state.bydays.length === 0) {
      throw new Error('每周 / 每两周的重复至少要选一个日子。')
    }
    const ordered = [...state.bydays].sort(
      (a, b) => WEEKDAY_CODES.indexOf(a) - WEEKDAY_CODES.indexOf(b),
    )
    parts.push(`BYDAY=${ordered.join(',')}`)
  }

  if (state.end.kind === 'count') {
    if (!Number.isInteger(state.end.count) || state.end.count < 1) {
      throw new Error('「共几次」必须是不小于 1 的整数。')
    }
    parts.push(`COUNT=${String(state.end.count)}`)
  } else {
    // 截止日取该业务日的**最后一秒**：UNTIL 是闭区间，
    // 用户说「到 11 月 16 日」，那天的发生就该算在内。
    //
    // 用「次日 00:00 减 1 秒」而不是「当日 23:59」：`fromBusinessDateTime` 只吃
    // 分钟粒度，写 23:59 会丢掉那 59 秒 —— 恰好排在这一分钟里的发生就被截掉了。
    const nextDayStart = clock.businessDayRange(state.end.date).end
    parts.push(`UNTIL=${formatIcsUtc(new Date(nextDayStart.getTime() - 1000))}`)
  }

  const lines = [`RRULE:${parts.join(';')}`, ...state.extras]
  return lines.join('\n')
}

/**
 * UTC 时刻 → ICS 取值 `YYYYMMDDTHHMMSSZ`。
 *
 * **`UNTIL` 用 `Z` 写法是 RFC 5545 的要求**（`DTSTART` 带时区时 `UNTIL` 必须是 UTC），
 * 与 `DTSTART` 那边「绝不写 Z」的规矩不冲突 —— 后者是 bug 的成因，
 * 前者是标准写法。实测见 `eventRecurrence.test.ts` 里「到某天截止」那条往返测试。
 */
export function formatIcsUtc(at: Date): string {
  const iso = at.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, '')}T${iso.slice(11, 19).replace(/:/g, '')}Z`
}

// ─────────────────────────────────────────────────────────────────────────────
// 「第几次发生」
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 这一次是系列里的**第几次**（从 1 开始）。
 *
 * ## 为什么必须算，而不是拿列表里的下标
 *
 * 列表里只有当前窗口内的发生。8 月底开学的课，9 月 14 日那一次在窗口里
 * 可能是「第 3 条」，但它是整条系列的第 3 次 —— 这两件事只有在本窗口恰好
 * 从系列首发开始时才碰巧相同。拿下标当次数就是在编数字。
 *
 * 所以从**源记录的首发时刻**一路展开到这一次为止。规则是周级的，
 * 展开上界就是这一次的时刻，代价有界。
 *
 * @throws {RecurrenceError} 规则非法时（不静默返回一个假装算出来的序号）
 */
export function occurrenceIndexOf(
  source: Pick<EventRow, 'id' | 'startAt' | 'durationMin' | 'rrule' | 'tzid'>,
  recurrenceAtIso: string,
): number {
  const startAtIso = source.startAt
  if (startAtIso === null || source.durationMin === null || source.rrule === null) {
    throw new Error('这条日程没有重复规则，算不出「第几次发生」。')
  }
  const startMs = new Date(startAtIso).getTime()
  const targetMs = new Date(recurrenceAtIso).getTime()
  if (Number.isNaN(startMs) || Number.isNaN(targetMs)) {
    throw new Error(`时刻无法解析：startAt=${startAtIso}、recurrenceAt=${recurrenceAtIso}`)
  }

  const occurrences = expandOccurrences(
    {
      id: source.id,
      startAt: startAtIso,
      durationMin: source.durationMin,
      rrule: source.rrule,
      tzid: source.tzid,
    },
    // 半开窗口：终点必须**严格大于**这一次的时刻，它才算在窗口里
    { start: new Date(startMs), end: new Date(targetMs + 1) },
  )

  const index = occurrences.findIndex((o) => o.recurrenceAt.getTime() === targetMs)
  if (index === -1) {
    throw new Error(
      `这一次（${recurrenceAtIso}）不在规则展开出来的发生里 —— 规则与这一次的锚点对不上。`,
    )
  }
  return index + 1
}
