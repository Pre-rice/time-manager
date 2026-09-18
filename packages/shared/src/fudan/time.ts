import { createBusinessTimeZone } from '../time/index.js'
import { FudanValidationError } from './errors.js'
import {
  FUDAN_TZID,
  type FudanCourseActivity,
  type FudanPeriod,
  type FudanSemester,
} from './types.js'

/**
 * 复旦侧的**纯时间换算与重复规则生成**。
 *
 * 这里不碰网络、不碰数据库。所有输入都是已解析出来的字符串 / 数字。
 *
 * ⚠️ 时区纪律：教务给的是**北京墙钟时间**（如「08:00」），我们必须把它
 * 显式换算成 UTC 再交出去。旧项目正是在这里混存 naive / aware 时间，
 * 导致课表可能整体偏移 8 小时。
 */

const MS_PER_DAY = 86_400_000

/** 业务时区换算器 —— 全局唯一做「UTC ↔ 业务日期」换算的地方 */
const ZONE = createBusinessTimeZone(FUDAN_TZID)

/** 固定的 +08:00 偏移段。中国不实行夏令时，所以这是一个常量而不是「某一刻的偏移」 */
const OFFSET_SEGMENT = ZONE.offsetSegment(new Date())

const WEEKDAY_CODES: Readonly<Record<number, string>> = {
  1: 'MO',
  2: 'TU',
  3: 'WE',
  4: 'TH',
  5: 'FR',
  6: 'SA',
  7: 'SU',
}

/** 业务时区固定偏移段的毫秒数（`+08:00` → 28800000）。由唯一的时区代码算出，不硬编码 */
const OFFSET_MS = ((): number => {
  const sign = OFFSET_SEGMENT.startsWith('-') ? -1 : 1
  const hours = Number(OFFSET_SEGMENT.slice(1, 3))
  const minutes = Number(OFFSET_SEGMENT.slice(4, 6))
  return sign * (hours * 60 + minutes) * 60_000
})()

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** `YYYY-MM-DD` → 该日的 UTC 毫秒（按 `Date.UTC` 语义，仅作载体） */
function parseIsoDate(value: string, context: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (match === null) {
    throw new FudanValidationError(
      `${context} 不是 \`YYYY-MM-DD\` 形式：${JSON.stringify(value)}`,
      { expected: 'YYYY-MM-DD', actual: value },
    )
  }
  const [, y, m, d] = match
  const year = Number(y)
  const month = Number(m)
  const day = Number(d)
  const ms = Date.UTC(year, month - 1, day)
  const probe = new Date(ms)
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new FudanValidationError(`${context} 是一个不存在的日期：${value}`, {
      expected: 'YYYY-MM-DD',
      actual: value,
    })
  }
  return ms
}

/** `HH:MM` → 当天的分钟数（0–1439） */
function parseWallClock(value: string, context: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) {
    throw new FudanValidationError(`${context} 不是 \`HH:MM\` 形式：${JSON.stringify(value)}`, {
      expected: 'HH:MM',
      actual: value,
    })
  }
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) {
    throw new FudanValidationError(`${context} 不是合法时刻：${value}`, {
      expected: '00:00 – 23:59',
      actual: value,
    })
  }
  return hours * 60 + minutes
}

/**
 * 把「北京墙钟的某一天 + 某个时刻」换算成 UTC 时刻。
 *
 * 用 `businessDayRange()` 拿到那一天的 UTC 起点，再加上当天的分钟数 ——
 * 这样换算只经过**唯一那一处**时区代码，不自己拼 `Date.UTC(y, m, d, h - 8)`。
 * 中国无夏令时，所以「当天起点 + 分钟数」不会因为跳变而算错；
 * 而且这里用的是 `businessDayRange` 而不是「减固定 8 小时」，
 * 万一将来真要支持夏令时，错的只会是这一处而不是到处都是。
 */
export function wallClockToUtc(dateIso: string, wallClock: string, context: string): Date {
  const dayMs = parseIsoDate(dateIso, context)
  const minutes = parseWallClock(wallClock, context)

  // 把「载体 UTC 毫秒」拆回日期三元组交给业务时区换算
  const carrier = new Date(dayMs)
  const { start } = ZONE.businessDayRange({
    year: carrier.getUTCFullYear(),
    month: carrier.getUTCMonth() + 1,
    day: carrier.getUTCDate(),
  })

  return new Date(start.getTime() + minutes * 60_000)
}

/**
 * 该周次的**周日起始日**（`semesterStart` 就是第 1 周的周日）。
 *
 * ⚠️ 复旦的周次从**周日**算起，不是周一。依据见 `types.ts` 的 `FudanSemester`：
 * 三个学期的 `startDate` 全是周日，页面也带 `weekStartOnSunday: true`，
 * 且与「今天 2026-09-18 是第 2 周的周五」交叉验证一致。
 *
 * 这里顺带**校验**起始日确实是周日：不是就抛错。宁可整轮失败，
 * 也不能按错误的周历排出一份「看着都合理」的课表。
 */
export function weekStartDate(semesterStartIso: string, week: number): string {
  if (!Number.isInteger(week) || week < 1) {
    throw new FudanValidationError(`周次必须是 ≥1 的整数，实为 ${String(week)}`, {
      expected: '≥1 的整数',
      actual: String(week),
    })
  }
  const base = parseIsoDate(semesterStartIso, '学期起始日')
  if (new Date(base).getUTCDay() !== 0) {
    throw new FudanValidationError(
      `学期起始日 ${semesterStartIso} 不是周日。复旦的周次从周日算起（见 types.ts 的 FudanSemester），` +
        `按周一起算会让整学期的课错位一天。所以这里整轮失败，等确认周历后再抓。`,
      {
        expected: '周日',
        actual: `${semesterStartIso}（星期${'日一二三四五六'[new Date(base).getUTCDay()]}）`,
      },
    )
  }
  const ms = base + (week - 1) * 7 * MS_PER_DAY
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * 某一周次里、某个星期几的日期（`YYYY-MM-DD`）。
 *
 * @param weekday 1 = 周一 … 7 = 周日
 */
export function dateOfWeekday(semesterStartIso: string, week: number, weekday: number): string {
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
    throw new FudanValidationError(`星期几必须是 1–7，实为 ${String(weekday)}`, {
      expected: '1–7',
      actual: String(weekday),
    })
  }
  // 周日起算：周日是本周第 1 天（偏移 0），周一是第 2 天（偏移 1）……
  // 所以偏移是 `weekday % 7`，不是 `weekday - 1`。
  const ms =
    parseIsoDate(weekStartDate(semesterStartIso, week), '周起始日') + (weekday % 7) * MS_PER_DAY
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * 在教务返回的作息表里找某一节次。查不到即抛错，**不猜一个默认值**。
 *
 * 旧项目在这里硬编码过 `08:00`（`fudan_service.py:1226-1231`），
 * 于是「解析不出时间」变成「凭空造出一个 08:00 的考试」。
 *
 * 本实现连作息表本身都改成读教务的 `print-data.timeTableLayout.courseUnitList` ——
 * 旧实现自己写的那张表第 4、5、9、10 节是错的（见 `types.ts` 的 `FudanPeriod`）。
 */
export function findPeriod(
  periods: readonly FudanPeriod[],
  unit: number,
  context: string,
): FudanPeriod {
  const found = periods.find((period) => period.unit === unit)
  if (found === undefined) {
    throw new FudanValidationError(
      `${context}：节次 ${unit} 不在教务返回的作息表里` +
        `（表里是 ${periods.map((p) => p.unit).join('、') || '空'}）。` +
        `教务没给这一节，就不猜它的时刻。`,
      {
        expected: `作息表含第 ${unit} 节`,
        actual: String(unit),
      },
    )
  }
  return found
}

/** 一个上课时间槽换算出来的**日期时间结果** —— 全部是 UTC */
export interface ActivitySchedule {
  /** 第 1 周该星期几那天的上课起始时刻（UTC） */
  firstStartAt: Date
  /** 时长（分钟） */
  durationMin: number
  /** 墙钟起始时刻（`HH:MM`），用于生成 RRULE 的 EXDATE */
  startWallClock: string
  /** 展开出的每一次发生的 UTC 起始时刻，升序、去重 */
  occurrenceStarts: Date[]
}

/**
 * 把一个上课时间槽换算成具体日期时间。
 *
 * @param activity 已归并的上课时间槽
 * @param semester 学期（要 `startDate` 与 `weekCount`）
 * @param context 出错信息里用的定位标识（如课程名 + 节次）
 * @throws {FudanValidationError} 周次越界、节次不在表里、星期几非法
 */
export function scheduleActivity(
  activity: Pick<
    FudanCourseActivity,
    'weekday' | 'startUnit' | 'endUnit' | 'weeks' | 'startWallClock' | 'endWallClock'
  >,
  semester: Pick<FudanSemester, 'startDate' | 'weekCount'>,
  periods: readonly FudanPeriod[],
  context: string,
): ActivitySchedule {
  const { weekday, startUnit, endUnit, weeks } = activity

  if (!Number.isInteger(startUnit) || !Number.isInteger(endUnit) || endUnit < startUnit) {
    throw new FudanValidationError(
      `${context}：节次区间不合法（startUnit=${String(startUnit)}、endUnit=${String(endUnit)}）`,
      { expected: 'startUnit ≤ endUnit，且都是整数', actual: `${startUnit}-${endUnit}` },
    )
  }

  if (weeks.length === 0) {
    throw new FudanValidationError(
      `${context}：周次为空。没有周次就排不出任何一次课 —— 不生成一条「无时间的日程」顶替。`,
      { expected: '至少一个周次', actual: '（空）' },
    )
  }

  if (semester.weekCount !== null) {
    const overflow = weeks.filter((w) => w > semester.weekCount!)
    if (overflow.length > 0) {
      throw new FudanValidationError(
        `${context}：周次 ${overflow.join('、')} 超出学期总周数 ${semester.weekCount}。` +
          `要么是学期起始日取错了，要么是教务数据有问题 —— 两种情况都必须先查清，` +
          `不能把越界的周次悄悄丢掉。`,
        {
          expected: `周次 ≤ ${semester.weekCount}`,
          actual: overflow.join('、'),
        },
      )
    }
  }

  // ── 起止时刻：以 activity 自带的为准，作息表只做一致性校验 ──────────────
  //
  // 依据：2026-09-18 真机核对发现旧实现硬编码的作息表第 4、5、9、10 节是错的，
  // 而 activity 自带的 startTime / endTime 与教务自己的作息表**逐条一致**。
  // 所以「哪一刻上课」以 activity 为准（决策 D5 甲）。
  const activityStart = activity.startWallClock
  const activityEnd = activity.endWallClock

  if ((activityStart === null) !== (activityEnd === null)) {
    throw new FudanValidationError(
      `${context}：教务只给了半个时间（开始 ${String(activityStart)}、结束 ${String(activityEnd)}），` +
        `不拿节次表补另一半 —— 那就等于替它编一个时刻。`,
      {
        expected: '开始与结束都给，或都不给',
        actual: `start=${String(activityStart)} end=${String(activityEnd)}`,
      },
    )
  }

  let startWallClock: string
  let endWallClock: string

  if (activityStart !== null && activityEnd !== null) {
    startWallClock = activityStart
    endWallClock = activityEnd

    // 与教务自己的作息表对照。对不上说明我们理解错了 —— 报出来，不挑一个用。
    const tableStart = periods.find((period) => period.unit === startUnit)
    const tableEnd = periods.find((period) => period.unit === endUnit)
    if (tableStart !== undefined && tableStart.startWallClock !== startWallClock) {
      throw new FudanValidationError(
        `${context}：教务给的开始时刻（${startWallClock}）与它自己的作息表（第 ${startUnit} 节 ${tableStart.startWallClock}）不一致。` +
          `两处都是教务的数据，对不上必须查清，不替它挑一个。`,
        { expected: tableStart.startWallClock, actual: startWallClock },
      )
    }
    if (tableEnd !== undefined && tableEnd.endWallClock !== endWallClock) {
      throw new FudanValidationError(
        `${context}：教务给的结束时刻（${endWallClock}）与它自己的作息表（第 ${endUnit} 节 ${tableEnd.endWallClock}）不一致。` +
          `两处都是教务的数据，对不上必须查清，不替它挑一个。`,
        { expected: tableEnd.endWallClock, actual: endWallClock },
      )
    }
  } else {
    // 教务没给 activity 自己的时刻 → 用它自己的作息表。**仍然不猜**：
    // 表里没有这一节就抛错，而不是填一个默认时刻。
    startWallClock = findPeriod(periods, startUnit, context).startWallClock
    endWallClock = findPeriod(periods, endUnit, context).endWallClock
  }

  const durationMin =
    parseWallClock(endWallClock, `${context}：结束时刻`) -
    parseWallClock(startWallClock, `${context}：开始时刻`)
  if (durationMin <= 0) {
    throw new FudanValidationError(
      `${context}：结束时刻（${endWallClock}）不晚于开始时刻（${startWallClock}）`,
      { expected: '结束 > 开始', actual: `${startWallClock}–${endWallClock}` },
    )
  }

  const occurrenceStarts = weeks.map((week) =>
    wallClockToUtc(dateOfWeekday(semester.startDate, week, weekday), startWallClock, context),
  )

  const first = occurrenceStarts[0]
  if (first === undefined) {
    // weeks 已在上面判过非空，这里是给 TS 收窄用的
    throw new FudanValidationError(`${context}：周次列表为空`, { actual: '（空）' })
  }

  return { firstStartAt: first, durationMin, startWallClock, occurrenceStarts }
}

/** 生成 RRULE 所需的输入 */
export interface RecurrenceSpecInput {
  /** 用于错误定位 */
  context: string
  /** 第 1 周该星期几的上课起始时刻（UTC）。作为 RRULE 的 DTSTART */
  firstStartAt: Date
  /** 1 = 周一 … 7 = 周日 */
  weekday: number
  /** 墙钟起始时刻（`HH:MM`），用于生成 EXDATE */
  startWallClock: string
  /** 上课周次，升序去重 */
  weeks: number[]
}

/** 生成的重复规则 */
export interface GeneratedRecurrence {
  /**
   * RFC 5545 规则串。**只有 `RRULE` 与 `EXDATE` 行，没有 `DTSTART`** ——
   * `DTSTART` 由展开方从 `start_at` + `tzid` 现拼（见
   * `packages/shared/src/recurrence/index.ts` 顶部的实测修订）。
   */
  rrule: string
  /** 展开出的每一次发生（供调用方与 `rrule` 结果对照自检） */
  occurrenceStarts: Date[]
}

/**
 * 把「第几周要上课」表达成 RRULE。
 *
 * **核心要求：周次不连续时一次都不能少。** 旧项目在 `fudan_service.py:1101-1108`
 * 用连续性判断决定是否生成 RRULE，不连续就 `rrule = None` ——
 * 于是「1-4,6-16 周」的课只剩第 1 周一条，其余 15 周全丢。
 *
 * 两条路线，按「`EXDATE` 条数 vs `RDATE` 条数」选代价小的那条
 * （`docs/drafts/数据一致性与任务可靠性设计.md` §1.5 给的三种表达，这里选出最优的那种）：
 *
 * | 情形 | 表达 | 例子 |
 * |---|---|---|
 * | 连续（1–16 周） | `FREQ=WEEKLY;BYDAY=MO;COUNT=16` | 无 EXDATE / RDATE |
 * | 缺几周（1-8 + 10-16） | `COUNT=16` + `EXDATE` 排除第 9 周 | 1 条 EXDATE |
 * | 很稀疏（1,3,7,11 周） | `COUNT=1` 首发 + `RDATE` 列出其余 | 3 条 RDATE |
 *
 * 为什么要按条数选：`EXDATE` 路线的条数是「没课的周数」，`RDATE` 路线的条数
 * 是「有课的周数」。两者都正确，但极端情况下差很多 ——
 * 「第 1 周和第 30 周上课、中间全空」时 `EXDATE` 要写 28 条，`RDATE` 只要 2 条。
 *
 * ⚠️ **`COUNT` 的起算点是 `DTSTART`**（RFC 5545）。所以 `EXDATE` 路线要求
 * 第 1 周必须上课 —— 否则 `DTSTART` 不在第 1 周，`COUNT=lastWeek` 会算错。
 * 第 1 周没课时直接走 `RDATE` 路线，不硬凑。
 *
 * ⚠️ 生成的规则串**不含 `DTSTART`**（`DTSTART` 由展开方从 `start_at` + `tzid`
 * 现拼，见 `packages/shared/src/recurrence/index.ts` 顶部的实测修订）。
 * 但 `EXDATE` / `RDATE` 的取值**必须**是完整时刻（含偏移）——
 * 展开模块对不带偏移的取值会抛错，理由见那里。
 */
export function buildRecurrence(input: RecurrenceSpecInput): GeneratedRecurrence {
  const { context, firstStartAt, weekday, startWallClock, weeks } = input

  if (weeks.length === 0) {
    throw new FudanValidationError(`${context}：周次为空，无法生成重复规则`, {
      expected: '至少一个周次',
      actual: '（空）',
    })
  }

  const byDay = WEEKDAY_CODES[weekday]
  if (byDay === undefined) {
    throw new FudanValidationError(`${context}：星期几取值 ${weekday} 非法（应为 1–7）`, {
      expected: '1–7',
      actual: String(weekday),
    })
  }

  const sorted = [...new Set(weeks)].sort((a, b) => a - b)
  const firstWeek = sorted[0]
  if (firstWeek === undefined) {
    throw new FudanValidationError(`${context}：周次列表为空`, { actual: '（空）' })
  }

  // 墙钟时刻要合法（真正的值会通过 stampAt 从 firstStartAt 推出，这里只是先校验）
  parseWallClock(startWallClock, `${context}：上课墙钟时刻`)

  /** 从首发时刻往后推 n 周（同一墙钟时刻）。中国无夏令时，等价于 +7n 天 */
  const atWeekOffset = (n: number): Date => new Date(firstStartAt.getTime() + n * 7 * MS_PER_DAY)

  /** 格式化成 iCalendar 取值：`YYYYMMDDTHHMMSS±HHMM`（用业务时区的固定偏移段） */
  const stampAt = (at: Date): string => {
    const shifted = new Date(at.getTime() + OFFSET_MS)
    return (
      `${String(shifted.getUTCFullYear()).padStart(4, '0')}` +
      `${pad2(shifted.getUTCMonth() + 1)}${pad2(shifted.getUTCDate())}` +
      `T${pad2(shifted.getUTCHours())}${pad2(shifted.getUTCMinutes())}${pad2(shifted.getUTCSeconds())}` +
      OFFSET_SEGMENT.replace(':', '')
    )
  }

  const occurrenceStarts = sorted.map((week) => atWeekOffset(week - firstWeek))

  // ── 选路线：按 `EXDATE` 与 `RDATE` 的条数，取代价小的那条 ──────────────────
  //
  // 两条路线都正确，但极端情况下差很多：
  //   「第 1 周和第 30 周上课、中间全空」→ EXDATE 要写 28 条，RDATE 只要 1 条。
  //   「第 1-16 周上课、只缺第 9 周」  → EXDATE 只要 1 条，RDATE 要写 15 条。
  //
  // ⚠️ `COUNT` 的起算点是 `DTSTART`（RFC 5545），所以 EXDATE 路线还有个额外前提：
  // **首发必须落在第 1 周**，否则 `COUNT=lastWeek` 会算错。
  const canUseExdateRoute = firstWeek === 1
  const lastWeek = sorted[sorted.length - 1]!

  if (canUseExdateRoute) {
    const included = new Set(sorted)
    const missingWeeks: number[] = []
    for (let week = 1; week <= lastWeek; week++) {
      if (!included.has(week)) missingWeeks.push(week)
    }

    // rdate 数组 = 除首发以外的全部周次（首发由 COUNT 出）
    const rdateCount = sorted.length - 1

    if (missingWeeks.length <= rdateCount) {
      const lines = [`RRULE:FREQ=WEEKLY;BYDAY=${byDay};COUNT=${lastWeek}`]
      if (missingWeeks.length > 0) {
        lines.push(
          `EXDATE:${missingWeeks.map((week) => stampAt(atWeekOffset(week - 1))).join(',')}`,
        )
      }
      return { rrule: lines.join('\n'), occurrenceStarts }
    }

    // 稀疏：改用 RDATE，比列一长串 EXDATE 短得多
    const lines = [`RRULE:FREQ=WEEKLY;BYDAY=${byDay};COUNT=1`]
    if (rdateCount > 0) {
      lines.push(
        `RDATE:${sorted
          .slice(1)
          .map((week) => stampAt(atWeekOffset(week - 1)))
          .join(',')}`,
      )
    }
    return { rrule: lines.join('\n'), occurrenceStarts }
  }

  // ── 首发不在第 1 周：不能用 COUNT（会错位），主规则只出首发，其余 RDATE ──
  const lines = [`RRULE:FREQ=WEEKLY;BYDAY=${byDay};COUNT=1`]
  const laterWeeks = sorted.slice(1)
  if (laterWeeks.length > 0) {
    lines.push(
      `RDATE:${laterWeeks.map((week) => stampAt(atWeekOffset(week - firstWeek))).join(',')}`,
    )
  }
  return { rrule: lines.join('\n'), occurrenceStarts }
}
