import { describe, expect, it } from 'vitest'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { createClock } from './time.js'
import { hourNotches, isToday, layoutDayBand, minuteOfDay } from './compactDay.js'
import { DAY_MIN_BAR_WIDTH_PCT } from '../styles/tokens.js'

/**
 * 日视图刻度带的布局测试。
 *
 * 这一层是纯函数，所以能直接测。**几件最容易写错、又最不容易靠肉眼看出来**的事：
 *   1. 精确到分钟的比例（差一点点要很久以后才发现）
 *   2. 跨午夜截断（右端跑到轴外）
 *   3. **最小宽度**（太短的日程在轴上等于不存在）
 *   4. **绘制顺序**：重叠是**不分层直接盖**的，所以输出必须按开始时刻升序 ——
 *      顺序错了就不是「晚的盖住早的」，而是随机谁盖谁
 */

const clock = createClock('Asia/Shanghai')
const DAY = '2026-09-12'

/**
 * 造一个 `EventOccurrence`。
 *
 * 最后一个参数是**可选覆盖**，放在展开之后 —— 将来要造「准备时段」的用例
 * （它需要 `type: 'preparation'` 与 `forOccurrenceAt`）直接覆盖即可，
 * 不必再改这个工厂。写死会让那个用例没法加。
 */
function occ(
  id: string,
  startMinute: number,
  durationMin: number,
  override: Partial<EventOccurrence> = {},
): EventOccurrence {
  const start = clock.fromBusinessDateTime(DAY, startMinute)
  return {
    id,
    sourceEventId: id,
    // 不重复的日程：这一次的原始时刻就是它自己，且没有例外行
    recurrenceAt: start.toISOString(),
    exceptionId: null,
    cancelled: false,
    title: `事件 ${id}`,
    description: null,
    location: null,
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
    // 不是准备时段，所以它不为任何一次发生准备
    forOccurrenceAt: null,
    ...override,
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
    location: null,
    deadline:
      deadlineMinute === null
        ? null
        : clock.fromBusinessDateTime(DAY, deadlineMinute).toISOString(),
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
    const at = clock.fromBusinessDateTime(DAY, 0)
    expect(at.toISOString()).toBe('2026-09-11T16:00:00.000Z')
    expect(minuteOfDay(clock, at)).toBe(0)
  })

  it('业务日的最后一分钟属于当天', () => {
    expect(minuteOfDay(clock, clock.fromBusinessDateTime(DAY, 1439))).toBe(1439)
  })
})

describe('横轴比例', () => {
  it('09:00 起 60 分钟 → left 37.5%、width 4.1667%', () => {
    const layout = layoutDayBand([occ('a', 9 * 60, 60)], [], clock, DAY, NOW)
    expect(layout.bars[0]?.leftPct).toBeCloseTo(37.5, 3)
    expect(layout.bars[0]?.widthPct).toBeCloseTo(4.1667, 3)
  })

  it('00:00 起 24 小时 → 占满整条轴', () => {
    const layout = layoutDayBand([occ('a', 0, 24 * 60)], [], clock, DAY, NOW)
    expect(layout.bars[0]?.leftPct).toBe(0)
    expect(layout.bars[0]?.widthPct).toBeCloseTo(100, 6)
  })

  it('极短日程仍要有最小宽度，否则在轴上等于不存在', () => {
    const layout = layoutDayBand([occ('a', 12 * 60, 1)], [], clock, DAY, NOW)
    expect(layout.bars[0]?.widthPct).toBe(DAY_MIN_BAR_WIDTH_PCT)
  })
})

describe('跨午夜截断', () => {
  it('23:00 起 120 分钟 → 右端截到 24:00，不越界', () => {
    const layout = layoutDayBand([occ('a', 23 * 60, 120)], [], clock, DAY, NOW)
    const bar = layout.bars[0]
    expect(bar?.leftPct).toBeCloseTo(95.8333, 3)
    // 右端正好 100%，**不会被最小宽度顶出去**
    expect((bar?.leftPct ?? 0) + (bar?.widthPct ?? 0)).toBeCloseTo(100, 6)
  })
})

describe('重叠：不分层，按开始时刻升序（晚的才能盖住早的）', () => {
  /**
   * 用户的原话：「时间有重叠的任务直接让它重叠就好了，晚的任务盖在早的上面即可
   * （一是重叠本来就不常见，二是两层反而还不好看）」。
   * 所以这里**不再算行号**，唯一的保证是**输出顺序 = 绘制顺序 = 开始时刻升序**。
   * 顺序错了，「晚的盖住早的」就不成立。
   */
  it('输出顺序按开始时刻升序，与输入顺序无关', () => {
    // 故意乱序传进去
    const layout = layoutDayBand(
      [occ('c', 16 * 60 + 30, 45), occ('a', 16 * 60, 60), occ('b', 17 * 60, 30)],
      [],
      clock,
      DAY,
      NOW,
    )
    expect(layout.bars.map((b) => b.occurrence.id)).toEqual(['a', 'c', 'b'])
  })

  it('重叠的两条都出现在输出里（不在轴上被丢掉）', () => {
    const layout = layoutDayBand(
      [occ('a', 16 * 60, 60), occ('b', 16 * 60 + 30, 45)],
      [],
      clock,
      DAY,
      NOW,
    )
    expect(layout.bars).toHaveLength(2)
  })

  it('没有任何「行号/行数」字段了 —— 重叠不分层', () => {
    const layout = layoutDayBand([occ('a', 16 * 60, 60)], [], clock, DAY, NOW)
    expect(Object.keys(layout.bars[0] ?? {})).not.toContain('row')
    expect(Object.keys(layout.bars[0] ?? {})).not.toContain('rowCount')
  })
})

describe('待办竖线', () => {
  it('有 DDL 的按截止时刻定位，按时间排序', () => {
    const layout = layoutDayBand(
      [],
      [task('late', 20 * 60), task('early', 8 * 60)],
      clock,
      DAY,
      NOW,
    )
    expect(layout.deadlines.map((d) => d.taskId)).toEqual(['early', 'late'])
    expect(layout.deadlines[0]?.atPct).toBeCloseTo((8 / 24) * 100, 6)
  })

  it('**无 DDL 的待办不进横轴**（用户明确要求）', () => {
    const layout = layoutDayBand([], [task('nodue', null)], clock, DAY, NOW)
    expect(layout.deadlines).toHaveLength(0)
  })
})

describe('「现在」竖线', () => {
  it('今天 → 画在正确的比例上', () => {
    const layout = layoutDayBand([], [], clock, DAY, NOW)
    expect(layout.nowPct).toBeCloseTo((15 / 24) * 100, 6)
  })

  it('**看别的日期时不画** —— 在昨天的轴上画「现在」是撒谎', () => {
    const layout = layoutDayBand([], [], clock, '2026-09-11', NOW)
    expect(layout.nowPct).toBeNull()
  })

  it('isToday 与它同一套判断', () => {
    expect(isToday(clock, DAY, NOW)).toBe(true)
    expect(isToday(clock, '2026-09-11', NOW)).toBe(false)
  })
})

describe('整数刻痕', () => {
  it('0 点到 24 点，每个整数时刻一个，共 25 个', () => {
    const notches = hourNotches()
    expect(notches).toHaveLength(25)
    expect(notches[0]?.hour).toBe(0)
    expect(notches.at(-1)?.hour).toBe(24)
    expect(notches[6]?.leftPct).toBeCloseTo(25, 6)
  })
})
