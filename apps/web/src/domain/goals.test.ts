import { describe, expect, it } from 'vitest'
import type { GoalRow } from '@tm/shared/contracts'
import { goalProgress, goalReached, parseGoalCount } from './goals.js'

const goal: GoalRow = {
  id: 'goal',
  title: '阅读',
  description: null,
  targetValue: 20,
  currentValue: 21,
  unit: '本',
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:00.000Z',
}

describe('目标计量', () => {
  it('超额保留真实百分比，条形封顶；下调后回到进行中', () => {
    expect(goalProgress(goal)).toEqual({ percent: 105, width: 100 })
    expect(goalReached(goal)).toBe(true)
    expect(goalReached({ ...goal, currentValue: 19 })).toBe(false)
  })

  it.each([null, 0])('目标值为 %s 时不计算比例，也不冒充已达成', (targetValue) => {
    expect(goalProgress({ ...goal, targetValue })).toBeNull()
    expect(goalReached({ ...goal, targetValue })).toBe(false)
  })

  it.each(['', ' ', '-1', '0.5', '2147483648', 'Infinity', 'abc'])('拒绝无效当前值 %j', (value) => {
    expect(() => parseGoalCount(value, '当前值')).toThrow('当前值须为')
  })

  it('允许清零和数据库整数上限，但目标值必须为正数', () => {
    expect(parseGoalCount('0', '当前值')).toBe(0)
    expect(parseGoalCount('2147483647', '当前值')).toBe(2_147_483_647)
    expect(() => parseGoalCount('0', '目标值', 1)).toThrow('目标值须为 1')
  })
})
