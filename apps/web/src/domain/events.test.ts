import { describe, expect, it } from 'vitest'
import type { EventOccurrence } from '@tm/shared/contracts'
import {
  cancelledOccurrencesOf,
  preparationParentCandidates,
  preparationsForOccurrence,
  preparationsOf,
  visibleOccurrences,
} from './events.js'

/**
 * 准备时段的两个筛选函数。
 *
 * 这一层错**不会报错**，只会让「这一次的准备」显示成整条系列的、或者反过来 ——
 * 用户看到的是几条不该出现的准备，而没有任何提示。所以两条规则都钉住。
 */

function occ(partial: Partial<EventOccurrence> & { id: string }): EventOccurrence {
  return {
    sourceEventId: 'series-1',
    recurrenceAt: '2026-09-01T02:00:00.000Z',
    exceptionId: null,
    cancelled: false,
    title: 'x',
    description: null,
    location: null,
    type: 'event',
    isAllDay: false,
    isImportant: false,
    startAt: '2026-09-01T02:00:00.000Z',
    durationMin: 60,
    tzid: 'Asia/Shanghai',
    rrule: null,
    source: 'manual',
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
    forOccurrenceAt: null,
    ...partial,
  }
}

describe('某一次发生的准备时段', () => {
  const FIRST = '2026-09-08T02:00:00.000Z'
  const SECOND = '2026-09-15T02:00:00.000Z'

  const list: EventOccurrence[] = [
    occ({ id: 'a', title: '整条系列共用', type: 'preparation', parentEventId: 'P' }),
    occ({
      id: 'b',
      title: '为第一次',
      type: 'preparation',
      parentEventId: 'P',
      forOccurrenceAt: FIRST,
    }),
    occ({
      id: 'c',
      title: '为第二次',
      type: 'preparation',
      parentEventId: 'P',
      forOccurrenceAt: SECOND,
    }),
    occ({ id: 'd', title: '别人家的准备', type: 'preparation', parentEventId: 'Q' }),
  ]

  it('取「这一次」时，系列共用的也带上，别的次数的不要', () => {
    const titles = preparationsForOccurrence(list, 'P', FIRST).map((o) => o.title)
    expect(titles).toEqual(['整条系列共用', '为第一次'])
  })

  it('不重复的日程（锚点传 null）只取系列共用的那些', () => {
    expect(preparationsForOccurrence(list, 'P', null).map((o) => o.title)).toEqual(['整条系列共用'])
  })

  it('父引用不同的不混进来', () => {
    expect(preparationsOf(list, 'Q').map((o) => o.title)).toEqual(['别人家的准备'])
  })
})

describe('「为谁准备」的候选', () => {
  const list: EventOccurrence[] = [
    occ({ id: 'e1', title: '课 A', sourceEventId: 'A' }),
    occ({ id: 'e2', title: '课 A', sourceEventId: 'A' }),
    occ({ id: 'p1', title: '某条准备', type: 'preparation', parentEventId: 'A' }),
  ]

  it('只列顶层日程，准备时段自己不出现在候选里', () => {
    const titles = preparationParentCandidates(list).map((o) => o.title)
    expect(titles).toEqual(['课 A', '课 A'])
    expect(titles).not.toContain('某条准备')
  })

  it('编辑自己时，自己那条系列不出现在候选里', () => {
    expect(preparationParentCandidates(list, 'A')).toEqual([])
  })
})

/**
 * 被取消的那几次（「这一次不上了」）。
 *
 * 这一对函数的**分工**就是这条测试要钉住的：`visibleOccurrences` 把它们滤掉
 * （日历上不该显示一件不存在的事），`cancelledOccurrencesOf` 专门把它们捞出来
 * （否则「恢复」那个按钮永远见不着 —— 用户按了就再也回不来）。
 */
describe('被取消的那几次', () => {
  const LATER = '2026-09-15T02:00:00.000Z'
  const LATER2 = '2026-09-22T02:00:00.000Z'

  const list: EventOccurrence[] = [
    occ({ id: 'n1', title: '正常的一次' }),
    occ({ id: 'c2', title: '取消的第二次', startAt: LATER, recurrenceAt: LATER, cancelled: true }),
    occ({
      id: 'c3',
      title: '取消的第三次',
      startAt: LATER2,
      recurrenceAt: LATER2,
      cancelled: true,
    }),
    occ({ id: 'other', title: '另一条系列', sourceEventId: 'series-2', cancelled: true }),
  ]

  it('只捞这一条系列里被取消的，按时刻排', () => {
    expect(cancelledOccurrencesOf(list, 'series-1').map((o) => o.id)).toEqual(['c2', 'c3'])
  })

  it('别的系列、正常的那一次都不算', () => {
    const ids = cancelledOccurrencesOf(list, 'series-1').map((o) => o.id)
    expect(ids).not.toContain('n1')
    expect(ids).not.toContain('other')
  })

  it('与 visibleOccurrences 正好互补：一个滤掉、一个捞出来，合起来是全部', () => {
    const visible = visibleOccurrences(list).filter((o) => o.sourceEventId === 'series-1')
    const cancelled = cancelledOccurrencesOf(list, 'series-1')
    expect([...visible, ...cancelled].length).toBe(
      list.filter((o) => o.sourceEventId === 'series-1').length,
    )
  })
})
