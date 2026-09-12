import { describe, expect, it } from 'vitest'
import type { EventOccurrence } from '@tm/shared/contracts'
import { createClock } from './time.js'
import {
  hasOverlap,
  importantDecoration,
  layoutDay,
  MIN_BLOCK_HEIGHT_PX,
} from './layout.js'
import { HOUR_HEIGHT_PX } from '../styles/tokens.js'

/**
 * 时间轴布局的测试。
 *
 * 这一层是纯函数，所以能直接测 —— 而「重叠分列」与「矮块最小高度」
 * 恰恰是最容易写错、又最不容易靠肉眼看出来的两处。
 */

const clock = createClock('Asia/Shanghai')

function occ(
  id: string,
  isoDate: string,
  startMinute: number,
  durationMin: number,
): EventOccurrence {
  const start = clock.fromBusinessDateTime(isoDate, startMinute)
  return {
    id,
    sourceEventId: id,
    title: `事件 ${id}`,
    description: null,
    type: 'event',
    isAllDay: false,
    isImportant: false,
    startAt: start.toISOString(),
    durationMin,
    tzid: 'Asia/Shanghai',
    rrule: null,
    source: 'manual',
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
  }
}

const DAY = '2026-03-02'
const TIMELINE_START = 6 * 60

describe('重叠检测', () => {
  it('首尾相接不算重叠（半开区间）', () => {
    const a = occ('a', DAY, 9 * 60, 60)
    const b = occ('b', DAY, 10 * 60, 60)
    expect(hasOverlap([a, b])).toBe(false)
  })

  it('真正重叠能检出', () => {
    expect(hasOverlap([occ('a', DAY, 9 * 60, 60), occ('b', DAY, 9 * 60 + 30, 60)])).toBe(true)
  })

  it('完全包含也算重叠', () => {
    expect(hasOverlap([occ('a', DAY, 9 * 60, 120), occ('b', DAY, 9 * 60 + 30, 30)])).toBe(true)
  })
})

describe('时间轴布局', () => {
  it('单个事件的 top 与高度按 56px/小时换算', () => {
    const laid = layoutDay([occ('a', DAY, 9 * 60, 60)], clock, TIMELINE_START)
    expect(laid).toHaveLength(1)
    // 09:00 距 06:00 是 3 小时 → 3 × 56 = 168
    expect(laid[0]?.topPx).toBe(3 * HOUR_HEIGHT_PX)
    expect(laid[0]?.heightPx).toBe(HOUR_HEIGHT_PX)
    expect(laid[0]?.columnCount).toBe(1)
    expect(laid[0]?.column).toBe(0)
  })

  it('两个重叠事件分两列', () => {
    const laid = layoutDay(
      [occ('a', DAY, 9 * 60, 60), occ('b', DAY, 9 * 60 + 30, 60)],
      clock,
      TIMELINE_START,
    )
    expect(laid.map((l) => l.columnCount)).toEqual([2, 2])
    expect(new Set(laid.map((l) => l.column)).size).toBe(2)
  })

  it('不重叠的事件即使相邻也各占满宽度（不互相压窄）', () => {
    const laid = layoutDay(
      [occ('a', DAY, 9 * 60, 60), occ('b', DAY, 11 * 60, 60)],
      clock,
      TIMELINE_START,
    )
    // 两个独立的簇，各自 columnCount 都是 1
    expect(laid.map((l) => l.columnCount)).toEqual([1, 1])
  })

  it('两处**独立**的重叠不会让整天的块都被压窄（按簇分组，不是按天）', () => {
    const laid = layoutDay(
      [
        occ('a', DAY, 9 * 60, 60),
        occ('b', DAY, 9 * 60 + 30, 60),
        // 很久之后的另一对，彼此独立
        occ('c', DAY, 15 * 60, 60),
        occ('d', DAY, 15 * 60 + 30, 60),
      ],
      clock,
      TIMELINE_START,
    )
    expect(laid.map((l) => l.columnCount)).toEqual([2, 2, 2, 2])
  })

  it('很短的事件有最小高度，否则会变成一条看不见的线', () => {
    const laid = layoutDay([occ('a', DAY, 9 * 60, 5)], clock, TIMELINE_START)
    expect(laid[0]?.heightPx).toBe(MIN_BLOCK_HEIGHT_PX)
    // ⚠️ 高度被抬高了，但 durationMin **原样保留** —— 没有伪造时长
    expect(laid[0]?.occurrence.durationMin).toBe(5)
  })

  it('跨日的事件按开始时刻定位（top 可能为负，说明起点在窗口之前）', () => {
    // 05:00 开始，时间轴从 06:00 画 —— 它的 top 是负的
    const laid = layoutDay([occ('a', DAY, 5 * 60, 120)], clock, TIMELINE_START)
    expect(laid[0]?.topPx).toBe(-HOUR_HEIGHT_PX)
  })
})

describe('「重要」标记的显示（⚠️ 用户尚未答复这一条）', () => {
  it('不重要 → 没有任何装饰', () => {
    expect(importantDecoration(false, 56, 32)).toBe('none')
  })

  it('够高 → 星标', () => {
    expect(importantDecoration(true, 56, 32)).toBe('star')
  })

  it('太矮放不下星标 → 用左侧加粗色条代替', () => {
    expect(importantDecoration(true, 22, 32)).toBe('bar')
  })

  it('恰好到阈值算够高（边界不含糊）', () => {
    expect(importantDecoration(true, 32, 32)).toBe('star')
    expect(importantDecoration(true, 31, 32)).toBe('bar')
  })
})
