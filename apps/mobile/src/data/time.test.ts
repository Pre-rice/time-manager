import { describe, expect, it } from 'vitest'
import {
  addDays,
  businessDateOf,
  businessDayRange,
  clockOf,
  dayOfWeek,
  daysInMonth,
  firstDayOfWeekOfMonth,
  fullDayLabel,
  humanizeDuration,
  humanizeSince,
  parseBusinessDate,
  relativeDayLabel,
  startOfMonth,
  startOfWeek,
  weekdayName,
} from './time.js'

/**
 * 界面侧日期工具的单测。
 *
 * 为什么必须有：这些函数算错的表现是「日期差一天」或「星期几错位」，
 * 在界面上看着完全正常（数字就在那儿），只有跨月/跨年/闰年/周日这些边界才会暴露。
 * 旧项目把截止时间在 4 个地方各解析一遍，格式假设不一致，
 * 于是同一个 DDL 在列表和日历上显示成不同的日子 —— 正是这类错误。
 *
 * ⚠️ 业务时区恒为 `Asia/Shanghai`（无夏令时），所以这里的期望值是确定的。
 * 若将来支持有 DST 的时区，这些用例需要按 DST 重写（`shared/time` 的二分算法已支持）。
 */

describe('parseBusinessDate', () => {
  it('解析 YYYY-MM-DD', () => {
    expect(parseBusinessDate('2026-03-04')).toEqual({ year: 2026, month: 3, day: 4 })
  })

  it('格式不对立即抛错，不猜', () => {
    expect(() => parseBusinessDate('2026/03/04')).toThrow(/非法日期/)
    expect(() => parseBusinessDate('2026-3-4')).toThrow(/非法日期/)
    expect(() => parseBusinessDate('')).toThrow(/非法日期/)
  })
})

describe('businessDateOf —— UTC 时刻落在业务时区的哪一天', () => {
  it('UTC 前一天 16:00 = 北京当天 00:00，算**当天**', () => {
    expect(businessDateOf(new Date('2026-03-03T16:00:00.000Z'))).toBe('2026-03-04')
  })

  it('UTC 前一天 15:59:59 = 北京当天 23:59:59，仍算**前一天**', () => {
    expect(businessDateOf(new Date('2026-03-03T15:59:59.000Z'))).toBe('2026-03-03')
  })

  it('跨年边界：UTC 12-31 16:00 = 北京次年 01-01', () => {
    expect(businessDateOf(new Date('2025-12-31T16:00:00.000Z'))).toBe('2026-01-01')
  })
})

describe('businessDayRange —— 业务日的 UTC 区间（半开）', () => {
  it('业务日 2026-03-04 对应 UTC [03-03T16:00, 03-04T16:00)', () => {
    const range = businessDayRange('2026-03-04')
    expect(range.start.toISOString()).toBe('2026-03-03T16:00:00.000Z')
    expect(range.end.toISOString()).toBe('2026-03-04T16:00:00.000Z')
  })

  it('区间是**半开**的：end 恰好是次日 start（相邻日不重叠也不留缝）', () => {
    const today = businessDayRange('2026-03-04')
    const tomorrow = businessDayRange('2026-03-05')
    expect(today.end.getTime()).toBe(tomorrow.start.getTime())
  })

  it('时长恒为 24 小时（中国无夏令时）', () => {
    const range = businessDayRange('2026-03-04')
    expect(range.end.getTime() - range.start.getTime()).toBe(86_400_000)
  })
})

describe('clockOf —— 业务时区的 HH:MM', () => {
  it('UTC 01:00 = 北京 09:00', () => {
    expect(clockOf(new Date('2026-03-04T01:00:00.000Z'))).toBe('09:00')
  })

  it('补零到两位（09:05 而不是 9:5）', () => {
    expect(clockOf(new Date('2026-03-04T01:05:00.000Z'))).toBe('09:05')
  })
})

describe('addDays —— 跨月/跨年/闰日', () => {
  it('普通加减', () => {
    expect(addDays('2026-03-04', 1)).toBe('2026-03-05')
    expect(addDays('2026-03-04', -1)).toBe('2026-03-03')
  })

  it('跨月', () => {
    expect(addDays('2026-03-31', 1)).toBe('2026-04-01')
    expect(addDays('2026-04-01', -1)).toBe('2026-03-31')
  })

  it('跨年', () => {
    expect(addDays('2025-12-31', 1)).toBe('2026-01-01')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
  })

  it('闰年 2 月 29 日存在（2028 是闰年）', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2028-02-29', 1)).toBe('2028-03-01')
  })

  it('平年 2 月没有 29 日（2026 不是闰年）', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01')
  })

  it('加 0 返回原日期', () => {
    expect(addDays('2026-03-04', 0)).toBe('2026-03-04')
  })
})

describe('dayOfWeek / weekdayName', () => {
  it('2026-03-04 是周三（0=周日）', () => {
    expect(dayOfWeek('2026-03-04')).toBe(3)
    expect(weekdayName('2026-03-04')).toBe('周三')
  })

  it('周日是 0，不是 7', () => {
    // 2026-03-08 是周日
    expect(dayOfWeek('2026-03-08')).toBe(0)
    expect(weekdayName('2026-03-08')).toBe('周日')
  })
})

describe('startOfWeek —— 周一为一周之首（中文习惯）', () => {
  it('周三 → 回到本周一', () => {
    expect(startOfWeek('2026-03-04')).toBe('2026-03-02')
  })

  it('周一 → 就是自己', () => {
    expect(startOfWeek('2026-03-02')).toBe('2026-03-02')
  })

  it('**周日 → 回到上一周的周一**（最容易写错的一条：周日 dow=0）', () => {
    expect(startOfWeek('2026-03-08')).toBe('2026-03-02')
  })

  it('跨月也能正确回退', () => {
    // 2026-03-01 是周日 → 本周一是 2026-02-23
    expect(startOfWeek('2026-03-01')).toBe('2026-02-23')
  })
})

describe('startOfMonth / daysInMonth / firstDayOfWeekOfMonth', () => {
  it('取月初', () => {
    expect(startOfMonth('2026-03-04')).toBe('2026-03-01')
  })

  it('月份天数：含闰年 2 月', () => {
    expect(daysInMonth(2026, 1)).toBe(31)
    expect(daysInMonth(2026, 2)).toBe(28)
    expect(daysInMonth(2028, 2)).toBe(29)
    expect(daysInMonth(2026, 4)).toBe(30)
  })

  it('某月 1 号是周几（月视图要对齐表头）', () => {
    // 2026-03-01 是周日
    expect(firstDayOfWeekOfMonth(2026, 3)).toBe(0)
    // 2026-04-01 是周三
    expect(firstDayOfWeekOfMonth(2026, 4)).toBe(3)
  })
})

describe('相对日期说法', () => {
  it('今天/明天/后天/昨天', () => {
    const today = '2026-03-04'
    expect(relativeDayLabel('2026-03-04', today)).toBe('今天')
    expect(relativeDayLabel('2026-03-05', today)).toBe('明天')
    expect(relativeDayLabel('2026-03-06', today)).toBe('后天')
    expect(relativeDayLabel('2026-03-03', today)).toBe('昨天')
  })

  it('超出范围用「M 月 D 日」', () => {
    expect(relativeDayLabel('2026-03-10', '2026-03-04')).toBe('3 月 10 日')
    expect(relativeDayLabel('2026-02-28', '2026-03-04')).toBe('2 月 28 日')
  })

  it('跨月也能算对（不是简单的字符串比较）', () => {
    expect(relativeDayLabel('2026-04-01', '2026-03-31')).toBe('明天')
  })

  it('fullDayLabel 组合「M 月 D 日 周X」', () => {
    expect(fullDayLabel('2026-03-04')).toBe('3 月 4 日 周三')
  })
})

describe('humanizeSince / humanizeDuration', () => {
  const now = new Date('2026-03-04T10:00:00.000Z')

  it('刚过去不到一分钟 → 刚刚', () => {
    expect(humanizeSince('2026-03-04T09:59:30.000Z', now)).toBe('刚刚')
  })

  it('分钟 / 小时 / 天', () => {
    expect(humanizeSince('2026-03-04T09:55:00.000Z', now)).toBe('5 分钟前')
    expect(humanizeSince('2026-03-04T07:00:00.000Z', now)).toBe('3 小时前')
    expect(humanizeSince('2026-03-01T10:00:00.000Z', now)).toBe('3 天前')
  })

  it('时间在未来（客户端时钟偏差）→ 说「刚刚」，不显示负数', () => {
    expect(humanizeSince('2026-03-04T11:00:00.000Z', now)).toBe('刚刚')
  })

  it('非法时间串 → 「时间未知」，不抛错（界面不该因为一个脏字段崩掉）', () => {
    expect(humanizeSince('不是时间', now)).toBe('时间未知')
  })

  it('时长说法', () => {
    expect(humanizeDuration(45)).toBe('45 分钟')
    expect(humanizeDuration(60)).toBe('1 小时')
    expect(humanizeDuration(95)).toBe('1 小时 35 分')
    expect(humanizeDuration(1440)).toBe('24 小时')
  })
})
