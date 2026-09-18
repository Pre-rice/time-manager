import { describe, expect, it } from 'vitest'
import {
  createClock,
  addDays,
  addMonths,
  daysBetween,
  daysInMonth,
  semesterPosition,
  startOfWeek,
  weekdayShort,
} from '../domain/time.js'
import { createMockApiClient } from '../data/mock/mockApiClient.js'
import type { Clock } from '../domain/time.js'

/**
 * 「第几教学周」—— 今天页标题下面那行。
 *
 * 用的是真实学期的日期：起始日 `2026-09-06`（周日）、结束日 `2027-01-09`。
 * 关键那条是「今天 2026-09-18 → 第 2 周」：它与教务自己给的 `currentWeek: 2`
 * 必须一致，不一致就说明我们把周次算错了（而且看起来很正常）。
 */
describe('semesterPosition', () => {
  const semester = { startDate: '2026-09-06', endDate: '2027-01-09' }

  it('★ 起始日当天就是第 1 周，周日算起（与教务的 currentWeek 对齐）', () => {
    expect(semesterPosition('2026-09-06', semester)).toEqual({ kind: 'during', week: 1 })
    // 第 1 周的最后一天（周六）
    expect(semesterPosition('2026-09-12', semester)).toEqual({ kind: 'during', week: 1 })
    // 第 2 周第一天（周日）
    expect(semesterPosition('2026-09-13', semester)).toEqual({ kind: 'during', week: 2 })
    // ★ 教务在同一天给出的 currentWeek 就是 2
    expect(semesterPosition('2026-09-18', semester)).toEqual({ kind: 'during', week: 2 })
  })

  it('学期最后一天还算「在学期内」，第二天才是「已结束」', () => {
    expect(semesterPosition('2027-01-09', semester)).toEqual({ kind: 'during', week: 18 })
    expect(semesterPosition('2027-01-10', semester)).toEqual({ kind: 'after' })
  })

  it('开学前 → before（不返回负数周次）', () => {
    expect(semesterPosition('2026-09-05', semester)).toEqual({ kind: 'before' })
    expect(semesterPosition('2026-01-01', semester)).toEqual({ kind: 'before' })
  })

  it('跨学期也成立：换一份学期，同一套算法照样对', () => {
    const spring = { startDate: '2026-03-01', endDate: '2026-07-04' }
    expect(semesterPosition('2026-03-01', spring)).toEqual({ kind: 'during', week: 1 })
    expect(semesterPosition('2026-03-15', spring)).toEqual({ kind: 'during', week: 3 })
    expect(semesterPosition('2026-02-28', spring)).toEqual({ kind: 'before' })
  })
})

/**
 * 业务时区显示层的测试。
 *
 * ⚠️ 这里测的是**这一层的换算与格式化**，不是 `@tm/shared` 的时区实现本身
 * （那 20 个测试在 `packages/shared/src/time/index.test.ts`，且我无权改那个包）。
 */

const clock: Clock = createClock('Asia/Shanghai')

/**
 * 纯日期算术 —— `addMonths` 与「月视图网格覆盖范围」。
 *
 * 这两处出错以后症状是「某些日期凭空消失」，属于最难查的一类 bug：
 * 用户实测报过一次「9 月 1 号和 6 号完全看不到」。所以逐月钉住。
 */
describe('addMonths —— 按自然月加减', () => {
  it('普通情况：日号保持不变', () => {
    expect(addMonths('2026-09-12', 1)).toBe('2026-10-12')
    expect(addMonths('2026-09-12', -1)).toBe('2026-08-12')
    expect(addMonths('2026-09-01', 1)).toBe('2026-10-01')
  })

  it('跨年', () => {
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15')
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15')
    expect(addMonths('2026-06-15', 12)).toBe('2027-06-15')
    expect(addMonths('2026-06-15', -12)).toBe('2025-06-15')
  })

  it('**月末夹取**：目标月没有那一天时落到该月最后一天', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29')
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28')
    expect(addMonths('2026-05-31', 1)).toBe('2026-06-30')
  })

  it('不夹取会跳过整月 —— 这条是防回归的', () => {
    // `Date.UTC(2026, 1, 31)` 会溢出成 3 月 3 日，从而**跳过 2 月**。
    // 不夹取的实现会在这里返回 '2026-03-03'。
    expect(addMonths('2026-01-31', 1)).not.toBe('2026-03-03')
  })

  it('月份数字补零', () => {
    expect(addMonths('2026-09-05', -8)).toBe('2026-01-05')
    expect(addMonths('2026-09-05', -9)).toBe('2025-12-05')
  })

  it('非法日期串抛错，不猜', () => {
    expect(() => addMonths('2026-09', 1)).toThrow(/非法业务日期/)
    expect(() => addMonths('', 1)).toThrow(/非法业务日期/)
  })
})

describe('startOfWeek —— 周一起算', () => {
  it('周中的日期回退到本周一', () => {
    expect(startOfWeek('2026-09-12')).toBe('2026-09-07') // 周六
    expect(startOfWeek('2026-09-07')).toBe('2026-09-07') // 本身就是周一
  })

  it('周日回退 6 天（**不是**回到当天）—— 周日属于上一周', () => {
    expect(startOfWeek('2026-09-13')).toBe('2026-09-07')
  })

  it('跨月与跨年', () => {
    expect(startOfWeek('2026-09-01')).toBe('2026-08-31')
    expect(startOfWeek('2027-01-01')).toBe('2026-12-28')
  })
})

describe('daysInMonth —— 闰年', () => {
  it('平年 2 月 28 天、闰年 29 天', () => {
    expect(daysInMonth(2026, 2)).toBe(28)
    expect(daysInMonth(2028, 2)).toBe(29)
    expect(daysInMonth(2000, 2)).toBe(29)
    expect(daysInMonth(1900, 2)).toBe(28)
  })
})

describe('月视图网格覆盖范围（与 CalendarPage 同口径）', () => {
  /** 复刻 `CalendarPage.monthGridRange` 的算法 */
  function gridRange(anchorDate: string): { from: string; to: string } {
    const monthStart = `${anchorDate.slice(0, 7)}-01`
    const from = startOfWeek(monthStart)
    const lastDay = daysInMonth(Number(anchorDate.slice(0, 4)), Number(anchorDate.slice(5, 7)))
    const monthEnd = `${anchorDate.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`
    return { from, to: addDays(startOfWeek(monthEnd), 6) }
  }

  it('**任何一天作为锚点，当月 1 号与最后一天都在网格内**', () => {
    const anchors = [
      '2026-01-01',
      '2026-01-31',
      '2026-02-28',
      '2026-03-15',
      '2026-03-31',
      '2026-04-30',
      '2026-05-31',
      '2026-06-15',
      '2026-07-31',
      '2026-08-31',
      '2026-09-01',
      '2026-09-06',
      '2026-09-12',
      '2026-09-30',
      '2026-10-31',
      '2026-11-30',
      '2026-12-31',
    ]
    for (const anchor of anchors) {
      const { from, to } = gridRange(anchor)
      const first = `${anchor.slice(0, 7)}-01`
      const last = `${anchor.slice(0, 7)}-${String(
        daysInMonth(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7))),
      ).padStart(2, '0')}`

      expect(
        daysBetween(from, first),
        `${anchor}：当月 1 号不在网格里（from=${from}）`,
      ).toBeGreaterThanOrEqual(0)
      expect(
        daysBetween(last, to),
        `${anchor}：当月最后一天不在网格里（to=${to}）`,
      ).toBeGreaterThanOrEqual(0)
    }
  })

  it('网格以**周一**开头，天数是 7 的倍数、不超过 42', () => {
    for (const anchor of ['2026-02-15', '2026-08-31', '2026-09-12', '2027-01-01']) {
      const { from, to } = gridRange(anchor)
      expect(new Date(`${from}T00:00:00Z`).getUTCDay(), `${anchor} 的网格不是周一开始`).toBe(1)
      const days = daysBetween(from, to) + 1
      expect(days % 7).toBe(0)
      expect(days).toBeLessThanOrEqual(42)
    }
  })
})

describe('业务日期显示层', () => {
  it('UTC 时刻归属到业务时区的正确日期（跨日：UTC 16:00 = 北京次日 00:00）', () => {
    expect(clock.businessDate(new Date('2026-03-02T15:59:00Z'))).toBe('2026-03-02')
    expect(clock.businessDate(new Date('2026-03-02T16:00:00Z'))).toBe('2026-03-03')
  })

  it('钟面时刻 → UTC 时刻是往返一致的', () => {
    const at = clock.fromBusinessDateTime('2026-03-02', 9 * 60)
    expect(at.toISOString()).toBe('2026-03-02T01:00:00.000Z')
    expect(clock.formatTime(at)).toBe('09:00')
    expect(clock.businessDate(at)).toBe('2026-03-02')
  })

  it('业务日区间是半开区间，且长度为 24 小时（北京无夏令时）', () => {
    const { start, end } = clock.businessDayRange('2026-03-02')
    expect(start.toISOString()).toBe('2026-03-01T16:00:00.000Z')
    expect(end.toISOString()).toBe('2026-03-02T16:00:00.000Z')
    expect(end.getTime() - start.getTime()).toBe(24 * 60 * 60 * 1000)
  })

  it('有夏令时的时区：业务日区间是 23 小时（真实验证换算对 DST 正确）', () => {
    const ny = createClock('America/New_York')
    // 2026-03-08 是美东夏令时开始日
    const { start, end } = ny.businessDayRange('2026-03-08')
    expect(end.getTime() - start.getTime()).toBe(23 * 60 * 60 * 1000)
  })

  it('日期算术不受运行环境本地时区影响', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01')
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
    expect(daysBetween('2026-03-01', '2026-03-08')).toBe(7)
  })

  it('周一为一周之首（周日要回退 6 天而不是前进 1 天）', () => {
    // 2026-03-02 是周一
    expect(startOfWeek('2026-03-02')).toBe('2026-03-02')
    expect(startOfWeek('2026-03-08')).toBe('2026-03-02')
    expect(startOfWeek('2026-03-07')).toBe('2026-03-02')
  })

  it('星期名取自业务日期串', () => {
    expect(weekdayShort('2026-03-02')).toBe('周一')
    expect(weekdayShort('2026-03-08')).toBe('周日')
  })
})

describe('假数据源本身符合契约', () => {
  it('所有返回值都过契约校验（构造一次即可，schema.parse 会抛错）', async () => {
    const source = createMockApiClient(clock)
    const today = clock.businessDate(new Date())

    // 这几行若返回的形状不合契约，`...ResponseSchema.parse` 会直接抛错
    const events = await source.listEvents({
      from: clock.businessDayRange(addDays(today, -7)).start.toISOString(),
      to: clock.businessDayRange(addDays(today, 7)).end.toISOString(),
    })
    expect(events.instances.length).toBeGreaterThan(0)
    expect(events.tzid).toBe('Asia/Shanghai')

    const tasks = await source.listTasks({ status: 'all' })
    expect(tasks.tasks.length).toBeGreaterThan(0)

    const goals = await source.listGoals()
    expect(goals.goals.length).toBeGreaterThan(0)

    const markers = await source.listMarkers({ year: Number(today.slice(0, 4)) })
    expect(markers.markers.length).toBeGreaterThan(0)

    const sync = await source.syncStatus()
    expect(sync.failures.length).toBeGreaterThan(0)
  })

  it('演示数据里没有「教务」来源的条目（避免被误当成真实抓取结果）', async () => {
    const source = createMockApiClient(clock)
    const today = clock.businessDate(new Date())
    const events = await source.listEvents({
      from: clock.businessDayRange(addDays(today, -30)).start.toISOString(),
      to: clock.businessDayRange(addDays(today, 30)).end.toISOString(),
    })
    // `source: 'fudan'` 会让界面显示「教务」小标记 —— 演示数据不许带它
    expect(events.instances.every((e) => e.source === 'manual')).toBe(true)
  })

  it('准备时段的父引用指向同一份数据里的日程（不是悬空引用）', async () => {
    const source = createMockApiClient(clock)
    const today = clock.businessDate(new Date())
    const events = await source.listEvents({
      from: clock.businessDayRange(addDays(today, -30)).start.toISOString(),
      to: clock.businessDayRange(addDays(today, 30)).end.toISOString(),
    })

    const ids = new Set(events.instances.map((e) => e.sourceEventId))
    const preps = events.instances.filter((e) => e.type === 'preparation')
    expect(preps.length).toBeGreaterThan(0)
    for (const prep of preps) {
      expect(prep.parentEventId).not.toBeNull()
      expect(ids.has(prep.parentEventId as string)).toBe(true)
    }
  })
})
