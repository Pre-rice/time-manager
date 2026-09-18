import { describe, expect, it } from 'vitest'
import type { EventOccurrence } from '@tm/shared/contracts'
import {
  allDayOccurrences,
  hasImportant,
  layoutDay,
  MIN_BLOCK_HEIGHT,
  typesOnDay,
} from './timeline-layout.js'

/**
 * 时间轴布局的单测。
 *
 * 为什么这一层必须有测试：布局算错的表现是「块的位置看着有点怪」，
 * 人工检查很容易漏过 —— 而旧项目前端 3371 行里 **0 个测试**，
 * 于是「重复日程除首次外查不到」这类问题一直没人发现（见 `docs/架构复核.md`）。
 */

const DAY_START = new Date('2026-03-04T00:00:00+08:00')

function occurrence(
  partial: Partial<EventOccurrence> & Pick<EventOccurrence, 'id' | 'startAt'>,
): EventOccurrence {
  return {
    sourceEventId: partial.id,
    title: '测试',
    description: null,
    location: null,
    /**
     * 例外机制的两个必填键（契约 2 → 3）。
     *
     * 这些用例测的是**布局**，与「这一次是不是被例外替换过」无关：
     * 默认取「规则直接生成的一次发生」—— 原始时刻 = 它自己的时刻、没有例外行。
     * 需要例外情形的用例可以自己覆盖（`Partial` 允许）。
     */
    exceptionId: null,
    // 布局用例测的是**排布**，与「这一次是不是被取消了」无关 —— 默认都是没取消的
    cancelled: false,
    type: 'event',
    isAllDay: false,
    isImportant: false,
    durationMin: 60,
    tzid: 'Asia/Shanghai',
    rrule: null,
    source: 'manual',
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
    /**
     * 「**我为父日程的哪一次发生准备**」（2026-09-14 追加的必填键）。
     *
     * 默认 `null` 是**语义**而不是占位：只有 `type === 'preparation'` 的条目
     * 才可能指向某一次发生，其余一律为 `null` —— 这几条测试用的都是普通日程，
     * 它不是任何东西的「准备」。测布局也用不到这个锚点。
     */
    forOccurrenceAt: null,
    ...partial,
    // ⚠️ 必须排在 `...partial` **之后**：`recurrenceAt` 的语义是
    // 「这一次的原始时刻」，而 `startAt` 是「这一次的时刻」。
    // 没有例外时两者必须相等 —— 若让调用方只给 `startAt` 就能得到一个
    // 与它不一致的 `recurrenceAt`，那个对象在契约上是说不通的。
    recurrenceAt: partial.startAt,
  }
}

describe('layoutDay —— 时间轴块定位', () => {
  it('把开始时刻换算成距顶部的像素：09:00 在 56px/小时下是 504px', () => {
    const blocks = layoutDay(
      [occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z' })], // 北京 09:00
      DAY_START,
      56,
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.top).toBe(9 * 56)
    expect(blocks[0]?.height).toBe(56)
  })

  it('15 分钟的短日程也用最小高度画出来，不会矮到看不见', () => {
    const blocks = layoutDay(
      [occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z', durationMin: 15 })],
      DAY_START,
      56,
    )
    // 15 分钟 = 14px < 22px 的下限
    expect(blocks[0]?.height).toBe(MIN_BLOCK_HEIGHT)
  })

  it('不重叠的日程各占满一整列', () => {
    const blocks = layoutDay(
      [
        occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z', durationMin: 60 }),
        occurrence({ id: 'b', startAt: '2026-03-04T03:00:00.000Z', durationMin: 60 }),
      ],
      DAY_START,
      56,
    )
    expect(blocks.map((b) => b.columns)).toEqual([1, 1])
    expect(blocks.map((b) => b.column)).toEqual([0, 0])
  })

  it('重叠的两个日程分成两列（不能互相盖住）', () => {
    const blocks = layoutDay(
      [
        occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z', durationMin: 120 }),
        occurrence({ id: 'b', startAt: '2026-03-04T02:00:00.000Z', durationMin: 60 }),
      ],
      DAY_START,
      56,
    )
    expect(blocks.map((b) => b.columns)).toEqual([2, 2])
    expect(new Set(blocks.map((b) => b.column))).toEqual(new Set([0, 1]))
  })

  it('首尾相接（不算重叠）的日程不拆列', () => {
    const blocks = layoutDay(
      [
        occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z', durationMin: 60 }),
        // 10:00 开始，与 09:00–10:00 严格相接
        occurrence({ id: 'b', startAt: '2026-03-04T02:00:00.000Z', durationMin: 60 }),
      ],
      DAY_START,
      56,
    )
    expect(blocks.map((b) => b.columns)).toEqual([1, 1])
  })

  it('三个互相重叠的日程分三列，列号不重复', () => {
    const blocks = layoutDay(
      [
        occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z', durationMin: 180 }),
        occurrence({ id: 'b', startAt: '2026-03-04T01:30:00.000Z', durationMin: 120 }),
        occurrence({ id: 'c', startAt: '2026-03-04T02:00:00.000Z', durationMin: 60 }),
      ],
      DAY_START,
      56,
    )
    expect(blocks.every((b) => b.columns === 3)).toBe(true)
    expect(blocks.map((b) => b.column).sort()).toEqual([0, 1, 2])
  })

  it('A 与 B 重叠、B 与 C 重叠、但 A 与 C 不重叠时，仍然共用同一套列（传递闭包）', () => {
    const blocks = layoutDay(
      [
        occurrence({ id: 'a', startAt: '2026-03-04T01:00:00.000Z', durationMin: 90 }), // 09:00–10:30
        occurrence({ id: 'b', startAt: '2026-03-04T02:00:00.000Z', durationMin: 90 }), // 10:00–11:30
        occurrence({ id: 'c', startAt: '2026-03-04T03:00:00.000Z', durationMin: 60 }), // 11:00–12:00
      ],
      DAY_START,
      56,
    )
    // a 与 c 不相交，但它们通过 b 属于同一个槽 → 列数一致，否则右边会突出一块
    expect(new Set(blocks.map((b) => b.columns)).size).toBe(1)
  })

  it('全天日程不进时间轴（1440 分钟画出来会占满整列且没有信息量）', () => {
    const blocks = layoutDay(
      [
        occurrence({
          id: 'allday',
          startAt: '2026-03-04T00:00:00+08:00',
          durationMin: 1440,
          isAllDay: true,
        }),
        occurrence({ id: 'timed', startAt: '2026-03-04T01:00:00.000Z' }),
      ],
      DAY_START,
      56,
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.occurrence.id).toBe('timed')
  })

  it('跨零点的日程：开始在前一天，块顶部为负（由调用方裁剪，不做静默夹取）', () => {
    // 前一天 23:00 开始、持续 2 小时
    const blocks = layoutDay(
      [occurrence({ id: 'a', startAt: '2026-03-03T15:00:00.000Z', durationMin: 120 })],
      DAY_START,
      56,
    )
    expect(blocks[0]?.top).toBe(-56)
    // ⚠️ 断言「不夹取」是刻意的：夹到 0 会让「昨天 23:00 开始的日程」
    //    看起来像「今天 00:00 开始的」，那是造数据。裁剪交给渲染层。
    expect(blocks[0]?.height).toBe(112)
  })

  it('输入顺序不影响结果（先按开始时刻排序）', () => {
    const a = occurrence({ id: 'a', startAt: '2026-03-04T03:00:00.000Z' })
    const b = occurrence({ id: 'b', startAt: '2026-03-04T01:00:00.000Z' })
    const forward = layoutDay([a, b], DAY_START, 56)
    const backward = layoutDay([b, a], DAY_START, 56)
    expect(forward.map((x) => x.occurrence.id)).toEqual(backward.map((x) => x.occurrence.id))
  })
})

describe('allDayOccurrences', () => {
  it('只挑出全天的，并按标题排序让顺序稳定', () => {
    const list = allDayOccurrences([
      occurrence({ id: '1', startAt: '2026-03-04T00:00:00+08:00', isAllDay: true, title: '乙' }),
      occurrence({ id: '2', startAt: '2026-03-04T01:00:00.000Z' }),
      occurrence({ id: '3', startAt: '2026-03-04T00:00:00+08:00', isAllDay: true, title: '甲' }),
    ])
    expect(list.map((o) => o.title)).toEqual(['乙', '甲'].sort((x, y) => x.localeCompare(y)))
  })
})

describe('月视图用的两个判定', () => {
  it('hasImportant：有一条重要就算当天有重要', () => {
    expect(hasImportant([occurrence({ id: 'a', startAt: DAY_START.toISOString() })])).toBe(false)
    expect(
      hasImportant([
        occurrence({ id: 'a', startAt: DAY_START.toISOString() }),
        occurrence({ id: 'b', startAt: DAY_START.toISOString(), isImportant: true }),
      ]),
    ).toBe(true)
  })

  it('typesOnDay：同一天多个同类日程只算一个类型（月视图一个点就是一个类型）', () => {
    const types = typesOnDay([
      occurrence({ id: 'a', startAt: DAY_START.toISOString(), type: 'class' }),
      occurrence({ id: 'b', startAt: DAY_START.toISOString(), type: 'class' }),
      occurrence({ id: 'c', startAt: DAY_START.toISOString(), type: 'exam' }),
    ])
    expect(types.sort()).toEqual(['class', 'exam'])
  })

  it('typesOnDay：没有日程时返回空数组（月视图那一格不画点）', () => {
    expect(typesOnDay([])).toEqual([])
  })
})
