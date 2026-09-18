import { describe, expect, it } from 'vitest'
import {
  compareBusinessDate,
  createBusinessTimeZone,
  formatBusinessDate,
  type BusinessDate,
} from './index.js'

const SH = createBusinessTimeZone('Asia/Shanghai')

describe('createBusinessTimeZone', () => {
  it('非法时区标识在创建时立即抛错，不静默退化为 UTC', () => {
    expect(() => createBusinessTimeZone('Not/AZone')).toThrow(/非法时区标识/)
    expect(() => createBusinessTimeZone('')).toThrow(/非法时区标识/)
  })

  it('暴露传入的 tzid', () => {
    expect(SH.tzid).toBe('Asia/Shanghai')
  })
})

describe('businessDate —— 北京时间比 UTC 早 8 小时', () => {
  it('UTC 15:59 仍是北京当天', () => {
    expect(SH.businessDate(new Date('2026-09-12T15:59:59Z'))).toEqual({
      year: 2026,
      month: 9,
      day: 12,
    })
  })

  it('UTC 16:00 已跨到北京次日 —— 这正是「今天」最容易算错的地方', () => {
    expect(SH.businessDate(new Date('2026-09-12T16:00:00Z'))).toEqual({
      year: 2026,
      month: 9,
      day: 13,
    })
  })

  it('UTC 当天 00:00 在北京是当天 08:00，仍属当天', () => {
    expect(SH.businessDate(new Date('2026-09-12T00:00:00Z'))).toEqual({
      year: 2026,
      month: 9,
      day: 12,
    })
  })
})

describe('toBusinessDateTime', () => {
  it('给出业务时区的墙钟时刻', () => {
    expect(SH.toBusinessDateTime(new Date('2026-09-12T00:00:00Z'))).toEqual({
      year: 2026,
      month: 9,
      day: 12,
      hour: 8,
      minute: 0,
      second: 0,
    })
  })

  it('跨日后的墙钟时刻仍是 00:00（不是 24:00）', () => {
    const p = SH.toBusinessDateTime(new Date('2026-09-12T16:00:00Z'))
    expect(p.hour).toBe(0)
    expect(p.day).toBe(13)
  })
})

describe('businessDayRange', () => {
  it('北京 2026-09-12 的一天 = UTC 2026-09-11T16:00Z 到 2026-09-12T16:00Z', () => {
    const { start, end } = SH.businessDayRange({ year: 2026, month: 9, day: 12 })
    expect(start.toISOString()).toBe('2026-09-11T16:00:00.000Z')
    expect(end.toISOString()).toBe('2026-09-12T16:00:00.000Z')
  })

  it('区间是左闭右开：起点落在本日内，终点落在次日', () => {
    const date: BusinessDate = { year: 2026, month: 9, day: 12 }
    const { start, end } = SH.businessDayRange(date)
    expect(SH.businessDate(start)).toEqual(date)
    expect(compareBusinessDate(SH.businessDate(end), date)).toBe(1)
  })

  it('整天恰为 24 小时（Asia/Shanghai 无夏令时）', () => {
    const { start, end } = SH.businessDayRange({ year: 2026, month: 9, day: 12 })
    expect(end.getTime() - start.getTime()).toBe(86_400_000)
  })

  it('跨月边界正确', () => {
    const { start, end } = SH.businessDayRange({ year: 2026, month: 8, day: 31 })
    expect(start.toISOString()).toBe('2026-08-30T16:00:00.000Z')
    expect(end.toISOString()).toBe('2026-08-31T16:00:00.000Z')
  })

  it('跨年边界正确', () => {
    const { start, end } = SH.businessDayRange({ year: 2026, month: 12, day: 31 })
    expect(start.toISOString()).toBe('2026-12-30T16:00:00.000Z')
    expect(end.toISOString()).toBe('2026-12-31T16:00:00.000Z')
  })

  it('闰日存在且正确', () => {
    const { start, end } = SH.businessDayRange({ year: 2028, month: 2, day: 29 })
    expect(start.toISOString()).toBe('2028-02-28T16:00:00.000Z')
    expect(end.toISOString()).toBe('2028-02-29T16:00:00.000Z')
  })
})

describe('夏令时时区（验证对 DST 的处理，Asia/Shanghai 本身无 DST）', () => {
  const NY = createBusinessTimeZone('America/New_York')

  it('春季跳变日只有 23 小时，且不假设「加 24 小时」', () => {
    // 2026-03-08 美东 02:00 → 03:00
    const { start, end } = NY.businessDayRange({ year: 2026, month: 3, day: 8 })
    expect(end.getTime() - start.getTime()).toBe(23 * 3_600_000)
  })

  it('秋季回拨日有 25 小时', () => {
    // 2026-11-01 美东 02:00 → 01:00
    const { start, end } = NY.businessDayRange({ year: 2026, month: 11, day: 1 })
    expect(end.getTime() - start.getTime()).toBe(25 * 3_600_000)
  })
})

describe('format / formatBusinessDate', () => {
  it('formatBusinessDate 补零到两位', () => {
    expect(formatBusinessDate({ year: 2026, month: 1, day: 5 })).toBe('2026-01-05')
  })

  it('format 默认给出日期 + 时刻', () => {
    expect(SH.format(new Date('2026-01-05T00:00:00Z'))).toBe('2026-01-05 08:00:00')
  })

  it("format(at, 'date') 只给日期", () => {
    expect(SH.format(new Date('2026-01-05T00:00:00Z'), 'date')).toBe('2026-01-05')
  })
})

describe('compareBusinessDate', () => {
  it('按年、月、日依次比较', () => {
    expect(
      compareBusinessDate({ year: 2026, month: 1, day: 1 }, { year: 2026, month: 1, day: 2 }),
    ).toBe(-1)
    expect(
      compareBusinessDate({ year: 2026, month: 2, day: 1 }, { year: 2026, month: 1, day: 9 }),
    ).toBe(1)
    expect(
      compareBusinessDate({ year: 2026, month: 1, day: 1 }, { year: 2026, month: 1, day: 1 }),
    ).toBe(0)
  })
})

describe('默认参数', () => {
  it('不传 at 时取当前时刻（不抛错、结构完整）', () => {
    const now = SH.toBusinessDateTime()
    expect(Number.isInteger(now.year)).toBe(true)
    expect(now.month).toBeGreaterThanOrEqual(1)
    expect(now.month).toBeLessThanOrEqual(12)
    expect(now.hour).toBeGreaterThanOrEqual(0)
    expect(now.hour).toBeLessThanOrEqual(23)
  })
})
