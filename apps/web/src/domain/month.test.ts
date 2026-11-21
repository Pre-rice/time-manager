import { describe, expect, it } from 'vitest'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { createClock } from './time.js'
import { eachGridDay, monthEntries, monthGridRange, visibleSummaryCount } from './month.js'

const clock = createClock('Asia/Shanghai')
const at = '2026-10-27T02:00:00.000Z'
const event = (id: string, extra: Partial<EventOccurrence> = {}): EventOccurrence => ({
  id,
  sourceEventId: id,
  recurrenceAt: at,
  exceptionId: null,
  cancelled: false,
  title: id,
  description: null,
  location: null,
  type: 'event',
  isAllDay: false,
  isImportant: false,
  startAt: at,
  durationMin: 60,
  tzid: 'Asia/Shanghai',
  rrule: null,
  source: 'manual',
  userModified: false,
  missingFromSource: false,
  parentEventId: null,
  parentTaskId: null,
  forOccurrenceAt: null,
  ...extra,
})
const task = (id: string, extra: Partial<TaskRow> = {}): TaskRow => ({
  id,
  title: id,
  description: null,
  location: null,
  deadline: at,
  isImportant: false,
  status: 'todo',
  source: 'manual',
  externalId: null,
  userModified: false,
  missingFromSource: false,
  createdAt: at,
  updatedAt: at,
  ...extra,
})

describe('月格摘要', () => {
  it('优先显示考试与截止事务，其余保持时间顺序，同刻稳定排序', () => {
    const entries = monthEntries(
      [
        event('late', { startAt: '2026-10-27T08:00:00Z' }),
        event('early'),
        event('exam', { type: 'exam', startAt: '2026-10-27T06:00:00Z' }),
        event('all-day', { isAllDay: true }),
        event('early-b'),
      ],
      [task('ddl', { deadline: '2026-10-27T05:00:00Z' })],
      clock,
    )
    expect(entries.get('2026-10-27')?.map((entry) => entry.id)).toEqual([
      'ddl',
      'exam',
      'all-day',
      'early',
      'early-b',
      'late',
    ])
  })

  it('不把取消发生、无日期待办和已结束待办当成待处理事务', () => {
    const entries = monthEntries(
      [event('cancelled', { cancelled: true })],
      [
        task('undated', { deadline: null }),
        task('done', { status: 'done' }),
        task('missed', { status: 'missed' }),
        task('open'),
      ],
      clock,
    )
    expect(entries.get('2026-10-27')?.map((entry) => entry.id)).toEqual(['open'])
  })

  it('按业务时区归日；跨夜日程归开始日，全天保留全天语义', () => {
    const entries = monthEntries(
      [
        event('overnight', { startAt: '2026-10-26T15:30:00Z', durationMin: 120 }),
        event('all-day', { startAt: '2026-10-26T16:00:00Z', isAllDay: true }),
      ],
      [task('ddl', { deadline: '2026-10-26T16:00:00Z' })],
      clock,
    )
    expect(entries.get('2026-10-26')?.map((entry) => entry.id)).toEqual(['overnight'])
    expect(entries.get('2026-10-27')?.map((entry) => [entry.id, entry.at])).toEqual([
      ['ddl', '2026-10-26T16:00:00Z'],
      ['all-day', null],
    ])
  })
})

describe('月历容量与完整日期', () => {
  it.each([
    ['2027-02-20', '2027-02-01', '2027-02-28', 28],
    ['2026-10-27', '2026-09-28', '2026-11-01', 35],
    ['2026-11-30', '2026-10-26', '2026-12-06', 42],
  ])('完整覆盖 %s，按四、五、六周分配空间', (anchor, first, last, length) => {
    const days = eachGridDay(monthGridRange(String(anchor)))
    expect(days).toHaveLength(Number(length))
    expect(days.at(0)).toBe(first)
    expect(days.at(-1)).toBe(last)
  })

  it('格高足够时不保守截条数，溢出时为真实余数留一行', () => {
    expect(visibleSummaryCount(12, 240, 20)).toBe(12)
    expect(visibleSummaryCount(12, 239, 20)).toBe(10)
    expect(visibleSummaryCount(3, 60, 20)).toBe(3)
    expect(visibleSummaryCount(4, 60, 20)).toBe(2)
    expect(visibleSummaryCount(4, 20, 20)).toBe(0)
    expect(visibleSummaryCount(4, 0, 20)).toBe(0)
    expect(() => visibleSummaryCount(4, 100, 0)).toThrow('行高')
    expect(() => eachGridDay({ from: '2026-01-01', to: '2026-03-01' })).toThrow('超过 42 天')
  })
})
