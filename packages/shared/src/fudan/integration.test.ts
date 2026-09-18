import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expandOccurrences } from '../recurrence/index.js'
import { parseCourseTablePage } from './parse/course-table-page.js'
import { parsePrintData } from './parse/print-data.js'
import { buildRecurrence, scheduleActivity } from './time.js'

/**
 * **端到端闭环测试**：从 fixture 一路走到「具体哪几天有课」。
 *
 * ```
 * course-table-page.html ──parseCourseTablePage──→ 学期（第 1 周的**周日**）
 *                                                      │
 * print-data.json ──parsePrintData──→ 课程时间槽 ──────┤
 *                                                      ↓
 *                                              scheduleActivity
 *                                                      ↓
 *                                              buildRecurrence ──→ RRULE
 *                                                      ↓
 *                                  recurrence/expandOccurrences ──→ 具体时刻
 * ```
 *
 * 这条链最容易「各段都对、接起来错」：周次解析对了、RRULE 生成对了、
 * 展开也对了，但**三者的相位对不上**，结果日历上的课整体错一天或错一周，
 * 而每段的单测都是绿的。所以必须有一条测试真的把它们串起来数一遍。
 *
 * ⚠️ 这个相位尤其危险，因为**复旦的周次从周日算起**（见 types.ts 的 FudanSemester）：
 * 差一天在界面上看起来毫无异常。
 */

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), 'utf8')
}

const page = parseCourseTablePage(fixture('course-table-page.html'))
const { courses, periods } = parsePrintData(fixture('print-data.json'))
const semester = { ...page.semesters[0]!, weekCount: 18 }

const WINDOW = {
  start: new Date('2026-09-01T00:00:00.000Z'),
  end: new Date('2027-02-01T00:00:00.000Z'),
}

/** 把一条时间槽走完整条链，返回展开后的发生次数 */
function occurrencesOf(courseName: string, activityIndex = 0): number {
  const course = courses.find((item) => item.courseName === courseName)
  expect(course, `fixture 里应该有「${courseName}」`).toBeDefined()
  const activity = course!.activities[activityIndex]!
  const context = `${courseName}#${activityIndex}`

  const schedule = scheduleActivity(activity, semester, periods, context)
  const { rrule } = buildRecurrence({
    context,
    firstStartAt: schedule.firstStartAt,
    weekday: activity.weekday,
    startWallClock: schedule.startWallClock,
    weeks: activity.weeks,
  })

  return expandOccurrences(
    {
      id: 'test',
      startAt: schedule.firstStartAt.toISOString(),
      durationMin: schedule.durationMin,
      rrule,
      tzid: 'Asia/Shanghai',
    },
    WINDOW,
  ).length
}

describe('端到端：fixture → 换算 → RRULE → 展开', () => {
  it('前置 fixture 符合预期（先确认输入对了，再谈输出）', () => {
    expect(courses).toHaveLength(4)
    expect(semester.startDate).toBe('2026-09-06') // 第 1 周的**周日**
    expect(semester.weekCount).toBe(18)
  })

  it('★ 周日算起：第 1 周周一 = 2026-09-07（不是 09-06）', () => {
    const math = courses.find((course) => course.courseName === '高等数学 A')!
    const schedule = scheduleActivity(math.activities[0]!, semester, periods, '高等数学 A')

    // 2026-09-07 08:00（北京）= 2026-09-07T00:00Z
    expect(schedule.firstStartAt.toISOString()).toBe('2026-09-07T00:00:00.000Z')
    expect(new Date(schedule.firstStartAt.getTime() + 8 * 3_600_000).getUTCDay()).toBe(1) // 周一
    expect(schedule.durationMin).toBe(100)
    expect(schedule.occurrenceStarts).toHaveLength(16)
  })

  it('连续周次（1~16）：展开出 16 次，与 scheduleActivity 给的发生逐个对上', () => {
    expect(occurrencesOf('数据结构')).toBe(16)
  })

  it('★ 隔周（1~5(单),9~13(单)）不丢周次：展开 6 次，第 13 周那次还在', () => {
    const course = courses.find((item) => item.courseName === '思想道德与法治')!
    const activity = course.activities.find((a) => a.weeks.length === 6)!
    const schedule = scheduleActivity(activity, semester, periods, '思想道德与法治')
    const { rrule } = buildRecurrence({
      context: '思想道德与法治',
      firstStartAt: schedule.firstStartAt,
      weekday: activity.weekday,
      startWallClock: schedule.startWallClock,
      weeks: activity.weeks,
    })

    const expanded = expandOccurrences(
      {
        id: 'test',
        startAt: schedule.firstStartAt.toISOString(),
        durationMin: schedule.durationMin,
        rrule,
        tzid: 'Asia/Shanghai',
      },
      WINDOW,
    )

    expect(expanded).toHaveLength(6)
    expect(expanded.map((item) => item.startAt.toISOString())).toEqual(
      schedule.occurrenceStarts.map((date) => date.toISOString()),
    )
    // 第 13 周（2026-11-29 起的周）周二 18:30 北京 = 10:30Z
    expect(expanded.map((item) => item.startAt.toISOString())).toContain('2026-12-01T10:30:00.000Z')
    // 偶数周一次都不该有
    for (const week of [2, 4, 6, 8, 10, 12]) {
      const tuesday = new Date(Date.UTC(2026, 8, 6) + (week - 1) * 7 * 86_400_000 + 2 * 86_400_000)
      const day = tuesday.toISOString().slice(0, 10)
      expect(expanded.some((item) => item.startAt.toISOString().startsWith(day))).toBe(false)
    }
  })

  it('离散周次（4,8,12,15）展开 4 次', () => {
    const course = courses.find((item) => item.courseName === '思想道德与法治')!
    const index = course.activities.findIndex((a) => a.weeks.length === 4)
    expect(occurrencesOf('思想道德与法治', index)).toBe(4)
  })
})
