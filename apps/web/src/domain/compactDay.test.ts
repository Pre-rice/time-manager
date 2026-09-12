import { describe, expect, it } from 'vitest'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { createClock } from './time.js'
import { axisTicks, layoutCompactDay, minuteOfDay } from './compactDay.js'
import {
  COMPACT_LINE_MAX_ROWS,
  COMPACT_LINE_MIN_BAR_WIDTH_PCT,
  COMPACT_LINE_TICK_STEP_HOURS,
} from '../styles/tokens.js'

/**
 * 紧凑横向分布线的布局测试。
 *
 * 这一层是纯函数，所以能直接测。**三件事最容易写错、又最不容易靠肉眼看出来**：
 *   1. 精确到分钟的比例（差一点点要很久以后才发现）
 *   2. 跨午夜截断（右端跑到轴外）
 *   3. 重叠错开（互相遮住 = 静默丢信息）
 */

const clock = createClock('Asia/Shanghai')
const DAY = '2026-09-12'

function occ(id: string, startMinute: number, durationMin: number): EventOccurrence {
  return {
    id,
    sourceEventId: id,
    title: `事件 ${id}`,
    description: null,
    type: 'event',
    isAllDay: false,
    isImportant: false,
    startAt: clock.fromBusinessDateTime(DAY, startMinute).toISOString(),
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

/** 「现在」定在当天 15:00，避免测试依赖真实时钟 */
const NOW = clock.fromBusinessDateTime(DAY, 15 * 60)

/** 造一个合法的 `TaskRow`。`deadline` 传分钟数，或 `null` 表示无 DDL。 */
function task(id: string, deadlineMinute: number | null): TaskRow {
  return {
    id,
    title: `待办 ${id}`,
    description: null,
    deadline:
      deadlineMinute === null ? null : clock.fromBusinessDateTime(DAY, deadlineMinute).toISOString(),
    isImportant: false,
    status: 'todo',
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  }
}

describe('时刻换算', () => {
  it('minuteOfDay 用业务时区，与 UTC 偏移无关', () => {
    // 北京 00:00 == UTC 前一天 16:00
    expect(minuteOfDay(clock, clock.fromBusinessDateTime(DAY, 0))).toBe(0)
    expect(minuteOfDay(clock, clock.fromBusinessDateTime(DAY, 9 * 60 + 30))).toBe(570)
    expect(minuteOfDay(clock, clock.fromBusinessDateTime(DAY, 23 * 60 + 59))).toBe(1439)
  })

  it('clock.businessDate 给出业务日期串（复用已有实现，不自己拼日期）', () => {
    expect(clock.businessDate(clock.fromBusinessDateTime(DAY, 0))).toBe(DAY)
    expect(clock.businessDate(clock.fromBusinessDateTime(DAY, 12 * 60))).toBe(DAY)
  })

  it('业务日的最后一分钟属于当天，且能回推成同一时刻', () => {
    // 23:59 北京时间 == 15:59 UTC 当天。若实现里错用 UTC 侧的小时，
    // 这里会算出「次日」—— 那会让整条轴上的一切都错一天。
    const lastMinute = clock.fromBusinessDateTime(DAY, 23 * 60 + 59)
    expect(minuteOfDay(clock, lastMinute)).toBe(23 * 60 + 59)
    expect(clock.businessDate(lastMinute)).toBe(DAY)
    // 往返一致：从时刻取出分钟，再还原，必须回到同一个时刻
    expect(clock.fromBusinessDateTime(DAY, minuteOfDay(clock, lastMinute)).getTime()).toBe(
      lastMinute.getTime(),
    )
  })
})

describe('横轴比例', () => {
  it('09:00 起 60 分钟 → left 37.5%、width 4.1667%', () => {
    const { bars } = layoutCompactDay([occ('a', 9 * 60, 60)], [], clock, DAY, NOW)
    expect(bars).toHaveLength(1)
    expect(bars[0]?.leftPct).toBeCloseTo(37.5, 6)
    expect(bars[0]?.widthPct).toBeCloseTo((60 / 1440) * 100, 6)
  })

  it('00:00 起 24 小时 → 占满整条轴', () => {
    const { bars } = layoutCompactDay([occ('a', 0, 1440)], [], clock, DAY, NOW)
    expect(bars[0]?.leftPct).toBe(0)
    expect(bars[0]?.widthPct).toBeCloseTo(100, 6)
  })

  it('极短日程仍要有最小宽度，否则在轴上等于不存在', () => {
    const { bars } = layoutCompactDay([occ('a', 12 * 60, 5)], [], clock, DAY, NOW)
    expect(bars[0]?.widthPct).toBe(COMPACT_LINE_MIN_BAR_WIDTH_PCT)
    // 最小宽度是**显示**下限，不改数据
    expect(bars[0]?.occurrence.durationMin).toBe(5)
  })
})

describe('跨午夜截断', () => {
  it('23:00 起 120 分钟 → 右端截到 24:00，不越界', () => {
    const { bars } = layoutCompactDay([occ('a', 23 * 60, 120)], [], clock, DAY, NOW)
    const bar = bars[0]!
    expect(bar.leftPct).toBeCloseTo((1380 / 1440) * 100, 6)
    // 60 分钟宽，而不是 120 分钟
    expect(bar.widthPct).toBeCloseTo((60 / 1440) * 100, 6)
    // 起止时刻本身**不被改写**，详情里仍显示真实的 23:00–次日 01:00
    expect(bar.leftPct + bar.widthPct).toBeCloseTo(100, 6)
  })
})

describe('重叠错开', () => {
  it('两条重叠 → 分到两行，谁都不被遮住', () => {
    const { bars } = layoutCompactDay(
      [occ('a', 10 * 60, 60), occ('b', 10 * 60 + 30, 60)],
      [],
      clock,
      DAY,
      NOW,
    )
    expect(bars.map((b) => b.row).sort()).toEqual([0, 1])
    expect(bars[0]?.rowCount).toBe(2)
  })

  it('首尾相接**不算重叠**（半开区间），仍占同一行', () => {
    const { bars } = layoutCompactDay(
      [occ('a', 10 * 60, 60), occ('b', 11 * 60, 60)],
      [],
      clock,
      DAY,
      NOW,
    )
    expect(bars.map((b) => b.row)).toEqual([0, 0])
    expect(bars[0]?.rowCount).toBe(1)
  })

  it('三条重叠 → 三行', () => {
    const { bars } = layoutCompactDay(
      [occ('a', 10 * 60, 120), occ('b', 10 * 60 + 10, 120), occ('c', 10 * 60 + 20, 120)],
      [],
      clock,
      DAY,
      NOW,
    )
    expect(bars.map((b) => b.row).sort()).toEqual([0, 1, 2])
    expect(bars[0]?.rowCount).toBe(3)
  })

  it(`超过 ${String(COMPACT_LINE_MAX_ROWS)} 条重叠 → 均分轴带（rowCount 变大），**不叠加不遮挡**`, () => {
    const many = [0, 5, 10, 15, 20].map((offset, i) => occ(`x${String(i)}`, 10 * 60 + offset, 60))
    const { bars } = layoutCompactDay(many, [], clock, DAY, NOW)
    const rowCount = bars[0]?.rowCount ?? 0
    expect(rowCount).toBe(5)
    // 每条的 row 唯一 —— 没有两条在同一条线上互相盖住
    expect(new Set(bars.map((b) => b.row)).size).toBe(5)
  })

  it('两处**互不相干**的重叠各自算行数，不互相影响', () => {
    const { bars } = layoutCompactDay(
      [
        occ('a', 9 * 60, 60),
        occ('b', 9 * 60 + 30, 60), // 与 a 重叠
        occ('c', 15 * 60, 60), // 独立
      ],
      [],
      clock,
      DAY,
      NOW,
    )
    const a = bars.find((b) => b.occurrence.id === 'a')!
    const c = bars.find((b) => b.occurrence.id === 'c')!
    // 同一份布局共用一个 rowCount（渲染层按它算行高），但不重叠的两条都在第 0 行
    expect(a.rowCount).toBe(2)
    expect(c.row).toBe(0)
  })
})

describe('待办竖线', () => {
  it('有 DDL 的按截止时刻定位，按时间排序', () => {
    const { deadlines } = layoutCompactDay(
      [],
      [task('t2', 20 * 60), task('t1', 9 * 60)],
      clock,
      DAY,
      NOW,
    )
    expect(deadlines.map((d) => d.taskId)).toEqual(['t1', 't2'])
    expect(deadlines[0]?.atPct).toBeCloseTo(37.5, 6)
    expect(deadlines[1]?.atPct).toBeCloseTo((1200 / 1440) * 100, 6)
  })

  it('**无 DDL 的待办不进横轴**（用户明确要求）', () => {
    const { deadlines } = layoutCompactDay([], [task('t1', 9 * 60), task('t2', null)], clock, DAY, NOW)
    expect(deadlines.map((d) => d.taskId)).toEqual(['t1'])
  })
})

describe('「现在」竖线', () => {
  it('今天 → 画在正确的比例上', () => {
    const { nowPct } = layoutCompactDay([], [], clock, DAY, NOW)
    expect(nowPct).toBeCloseTo((900 / 1440) * 100, 6)
  })

  it('**看别的日期时不画** —— 在昨天的轴上画「现在」是撒谎', () => {
    const { nowPct } = layoutCompactDay([], [], clock, '2026-09-11', NOW)
    expect(nowPct).toBeNull()
  })
})

describe('横轴刻度', () => {
  it(`每 ${String(COMPACT_LINE_TICK_STEP_HOURS)} 小时一个，含首尾`, () => {
    const ticks = axisTicks()
    expect(ticks[0]?.hour).toBe(0)
    expect(ticks.at(-1)?.hour).toBe(24)
    expect(ticks.map((t) => t.hour)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24])
    expect(ticks.at(-1)?.leftPct).toBeCloseTo(100, 6)
  })
})

describe('边界：不产生越界或负值', () => {
  it('空数据 → 空结果，不抛错', () => {
    const layout = layoutCompactDay([], [], clock, DAY, NOW)
    expect(layout.bars).toEqual([])
    expect(layout.deadlines).toEqual([])
  })

  it('任何位置与宽度都在 [0, 100] 内', () => {
    const { bars } = layoutCompactDay(
      [occ('a', 0, 1), occ('b', 23 * 60 + 59, 1), occ('c', 12 * 60, 1440)],
      [],
      clock,
      DAY,
      NOW,
    )
    for (const bar of bars) {
      expect(bar.leftPct).toBeGreaterThanOrEqual(0)
      expect(bar.leftPct).toBeLessThanOrEqual(100)
      expect(bar.widthPct).toBeGreaterThan(0)
      expect(bar.leftPct + bar.widthPct).toBeLessThanOrEqual(100 + 1e-9)
    }
  })
})
