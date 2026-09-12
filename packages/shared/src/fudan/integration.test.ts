import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expandOccurrences } from '../recurrence/index.js'
import { parsePrintData } from './parse/print-data.js'
import { parseSemesters } from './parse/semesters.js'
import { buildRecurrence, scheduleActivity } from './time.js'
import { FudanValidationError } from './errors.js'
import type { EventRow } from '../contracts/index.js'

/**
 * **端到端闭环测试**：从 fixture 一路走到「具体哪几天有课」。
 *
 * ```
 * print-data.json ──parsePrintData──→ FudanCourse（周次已解析）
 *                                        │
 * course-table.html ──parseSemesters──→ FudanSemester（第 1 周从哪天开始）
 *                                        │
 *                                   scheduleActivity
 *                                        │
 *                                   buildRecurrence ──→ RRULE 字符串
 *                                        │
 *                        packages/shared/recurrence ──→ 展开后的具体时刻
 * ```
 *
 * 这条链是 P1 里最容易「各段都对、接起来错」的地方：
 * 周次解析对了、RRULE 生成对了、展开也对了，但**三者的相位对不上**，
 * 结果就是日历上的课整体错一周 —— 而且每段的单测都是绿的。
 * 所以必须有一条测试真的把它们串起来数一遍。
 */

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), 'utf8')
}

const courses = parsePrintData(fixture('print-data.json'))
const semesters = parseSemesters(fixture('course-table.html'))
const semester = semesters[0]!

describe('端到端：课表 fixture → RRULE → 展开', () => {
  it('前置 fixture 数据符合预期（先确认输入对了，再谈输出）', () => {
    expect(courses).toHaveLength(2)
    expect(semester.startDate).toBe('2026-03-02') // 第 1 周的周一
    expect(semester.weekCount).toBe(16)
  })

  it('高等数学 A 周一 1-2 节（1-8,10-16 周）：**15 次课，一次不少**', () => {
    const math = courses.find((c) => c.courseName === '高等数学 A')!
    const monday = math.activities.find((a) => a.weekday === 1)!

    // 周次不连续：1-8 + 10-16 = 15 周（旧项目这里只剩第 1 周）
    expect(monday.weeks).toHaveLength(15)

    const schedule = scheduleActivity(monday, semester, '高等数学 A 周一 1-2 节')
    // 第 1 周周一 = 2026-03-02，第 1 节 08:00 北京 → 00:00 UTC
    expect(schedule.firstStartAt.toISOString()).toBe('2026-03-02T00:00:00.000Z')
    // 第 1-2 节：08:00 到 09:40（第 2 节 08:55 + 45 分钟）= 100 分钟
    expect(schedule.durationMin).toBe(100)

    const { rrule } = buildRecurrence({
      context: '高等数学 A 周一 1-2 节',
      firstStartAt: schedule.firstStartAt,
      weekday: monday.weekday,
      startWallClock: schedule.startWallClock,
      weeks: monday.weeks,
    })

    // 连到学期的最后一周（第 16 周），排除第 9 周
    expect(rrule).toContain('FREQ=WEEKLY;BYDAY=MO;COUNT=16')
    expect(rrule).toContain('EXDATE:20260427T080000+0800')

    // ── 用真正会被服务端调用的那个函数展开 ──────────────────────────────
    const event: Pick<EventRow, 'id' | 'startAt' | 'durationMin' | 'rrule' | 'tzid'> = {
      id: '11111111-1111-4111-8111-111111111111',
      startAt: schedule.firstStartAt.toISOString(),
      durationMin: schedule.durationMin,
      rrule,
      tzid: 'Asia/Shanghai',
    }

    const occurrences = expandOccurrences(event, {
      start: new Date('2026-03-01T00:00:00.000Z'),
      end: new Date('2026-07-01T00:00:00.000Z'),
    })

    // ★ 最关键的一条断言：15 次
    expect(occurrences).toHaveLength(15)

    // 第 9 周（4/27）必须被排除
    const startsIso = occurrences.map((o) => o.startAt.toISOString())
    expect(startsIso).not.toContain('2026-04-27T00:00:00.000Z')

    // 第 8 周（4/20）与第 10 周（5/4）都必须还在
    expect(startsIso).toContain('2026-04-20T00:00:00.000Z')
    expect(startsIso).toContain('2026-05-04T00:00:00.000Z')

    // 最后一次是第 16 周（6/15）
    expect(startsIso.at(-1)).toBe('2026-06-15T00:00:00.000Z')

    // 展开次数与 scheduleActivity 自己算出来的一致（两条路必须同一个答案）
    expect(startsIso).toEqual(schedule.occurrenceStarts.map((d) => d.toISOString()))
  })

  it('线性代数 周二 5-6 节（1-16 周）：连续周次不带 EXDATE，16 次', () => {
    const linear = courses.find((c) => c.courseName === '线性代数')!
    const tuesday = linear.activities[0]!

    const schedule = scheduleActivity(tuesday, semester, '线性代数 周二 5-6 节')
    const { rrule } = buildRecurrence({
      context: '线性代数 周二 5-6 节',
      firstStartAt: schedule.firstStartAt,
      weekday: tuesday.weekday,
      startWallClock: schedule.startWallClock,
      weeks: tuesday.weeks,
    })

    expect(rrule).toBe('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=16')
    expect(rrule).not.toContain('EXDATE')

    const occurrences = expandOccurrences(
      {
        id: '22222222-2222-4222-8222-222222222222',
        startAt: schedule.firstStartAt.toISOString(),
        durationMin: schedule.durationMin,
        rrule,
        tzid: 'Asia/Shanghai',
      },
      { start: new Date('2026-03-01T00:00:00.000Z'), end: new Date('2026-07-01T00:00:00.000Z') },
    )
    expect(occurrences).toHaveLength(16)
  })

  it('窗口只取第 7 周那一周时，只返回那一次课（且时刻正确）', () => {
    const math = courses.find((c) => c.courseName === '高等数学 A')!
    const monday = math.activities.find((a) => a.weekday === 1)!
    const schedule = scheduleActivity(monday, semester, 'x')
    const { rrule } = buildRecurrence({
      context: 'x',
      firstStartAt: schedule.firstStartAt,
      weekday: monday.weekday,
      startWallClock: schedule.startWallClock,
      weeks: monday.weeks,
    })

    // 第 7 周周一 = 3/2 + 6 周 = 4/13
    const occurrences = expandOccurrences(
      {
        id: '33333333-3333-4333-8333-333333333333',
        startAt: schedule.firstStartAt.toISOString(),
        durationMin: schedule.durationMin,
        rrule,
        tzid: 'Asia/Shanghai',
      },
      { start: new Date('2026-04-13T00:00:00.000Z'), end: new Date('2026-04-14T00:00:00.000Z') },
    )

    expect(occurrences).toHaveLength(1)
    expect(occurrences[0]?.startAt.toISOString()).toBe('2026-04-13T00:00:00.000Z')
    expect(occurrences[0]?.durationMin).toBe(100)
  })
})

describe('端到端：学期日期是「第几周」的唯一依据', () => {
  it('第 1 周第 1 天 = semester.startDate 当天', () => {
    const monday = { weekday: 1, startUnit: 1, endUnit: 2, weeks: [1] }
    const schedule = scheduleActivity(monday, semester, 'x')
    expect(schedule.firstStartAt.toISOString()).toBe('2026-03-02T00:00:00.000Z')
  })

  it('第 16 周的第 7 天（周日）落在学期最后一天或之前', () => {
    const sunday = { weekday: 7, startUnit: 1, endUnit: 2, weeks: [16] }
    const schedule = scheduleActivity(sunday, semester, 'x')
    expect(schedule.firstStartAt.toISOString()).toBe('2026-06-21T00:00:00.000Z')
    // semester.endDate 是 2026-06-21，正好对上 —— 说明「第 1 周 = 起始日那一周」这个假设
    // 与 fixture 里的 weekCount / endDate 是自洽的
    expect(semester.endDate).toBe('2026-06-21')
  })

  it('周次超出学期总周数 → 抛错，**不悄悄丢掉越界的周次**', () => {
    const overflow = { weekday: 1, startUnit: 1, endUnit: 2, weeks: [1, 17] }
    expect(() => scheduleActivity(overflow, semester, 'x')).toThrowError(FudanValidationError)
  })

  it('节次不在「节次 → 时刻」对照表里 → 抛错，不猜一个时刻', () => {
    const outOfTable = { weekday: 1, startUnit: 1, endUnit: 99, weeks: [1] }
    expect(() => scheduleActivity(outOfTable, semester, 'x')).toThrowError(/对照表/)
  })

  it('周次为空 → 抛错（不生成一条「无时间的日程」顶替）', () => {
    const empty = { weekday: 1, startUnit: 1, endUnit: 2, weeks: [] }
    expect(() => scheduleActivity(empty, semester, 'x')).toThrowError(/周次为空/)
  })
})

describe('端到端：无规律的稀疏周次用 RDATE 表达', () => {
  it('1,3,7,11 周 → COUNT=1 + RDATE，展开后正好 4 次', () => {
    const sparse = { weekday: 1, startUnit: 1, endUnit: 2, weeks: [1, 3, 7, 11] }
    const schedule = scheduleActivity(sparse, semester, 'x')
    const { rrule } = buildRecurrence({
      context: 'x',
      firstStartAt: schedule.firstStartAt,
      weekday: sparse.weekday,
      startWallClock: schedule.startWallClock,
      weeks: sparse.weeks,
    })

    expect(rrule).toContain('COUNT=1')
    expect(rrule).toContain('RDATE:')
    // RDATE 列出后三次（首发由 COUNT=1 出）
    expect(rrule.split('RDATE:')[1]?.split(',').length).toBe(3)

    const occurrences = expandOccurrences(
      {
        id: '44444444-4444-4444-8444-444444444444',
        startAt: schedule.firstStartAt.toISOString(),
        durationMin: schedule.durationMin,
        rrule,
        tzid: 'Asia/Shanghai',
      },
      { start: new Date('2026-03-01T00:00:00.000Z'), end: new Date('2026-07-01T00:00:00.000Z') },
    )
    expect(occurrences).toHaveLength(4)
    expect(occurrences.map((o) => o.startAt.toISOString())).toEqual([
      '2026-03-02T00:00:00.000Z', // 第 1 周
      '2026-03-16T00:00:00.000Z', // 第 3 周
      '2026-04-13T00:00:00.000Z', // 第 7 周
      '2026-05-11T00:00:00.000Z', // 第 11 周
    ])
  })

  it('首发不在第 1 周（如只有 5-8 周）→ 走 RDATE 路线，次数不丢', () => {
    const fromWeek5 = { weekday: 3, startUnit: 3, endUnit: 4, weeks: [5, 6, 7, 8] }
    const schedule = scheduleActivity(fromWeek5, semester, 'x')
    const { rrule } = buildRecurrence({
      context: 'x',
      firstStartAt: schedule.firstStartAt,
      weekday: fromWeek5.weekday,
      startWallClock: schedule.startWallClock,
      weeks: fromWeek5.weeks,
    })

    // 首发在学期中期，用 COUNT=lastWeek 会错位，所以必须走 RDATE
    expect(rrule).toContain('COUNT=1')

    const occurrences = expandOccurrences(
      {
        id: '55555555-5555-4555-8555-555555555555',
        startAt: schedule.firstStartAt.toISOString(),
        durationMin: schedule.durationMin,
        rrule,
        tzid: 'Asia/Shanghai',
      },
      { start: new Date('2026-03-01T00:00:00.000Z'), end: new Date('2026-07-01T00:00:00.000Z') },
    )
    expect(occurrences).toHaveLength(4)
  })
})
