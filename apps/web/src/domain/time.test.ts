import { describe, expect, it } from 'vitest'
import { createClock, addDays, daysBetween, startOfWeek, weekdayShort } from '../domain/time.js'
import { createMockApiClient } from '../data/mock/mockApiClient.js'
import type { Clock } from '../domain/time.js'

/**
 * 业务时区显示层的测试。
 *
 * ⚠️ 这里测的是**这一层的换算与格式化**，不是 `@tm/shared` 的时区实现本身
 * （那 20 个测试在 `packages/shared/src/time/index.test.ts`，且我无权改那个包）。
 */

const clock: Clock = createClock('Asia/Shanghai')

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
