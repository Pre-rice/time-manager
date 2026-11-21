import type { GoalRow } from '@tm/shared/contracts'

/** 只有正目标值能形成可计算的比例；条形封顶，文字保留实际比例。 */
export function goalProgress(goal: GoalRow): { percent: number; width: number } | null {
  if (goal.targetValue === null || goal.targetValue <= 0) return null
  const percent = Math.round((goal.currentValue / goal.targetValue) * 100)
  return { percent, width: Math.max(0, Math.min(100, percent)) }
}

export function goalReached(goal: GoalRow): boolean {
  return goal.targetValue !== null && goal.targetValue > 0 && goal.currentValue >= goal.targetValue
}

/** 与数据库 integer 的范围一致，空输入不得被 Number('') 转为 0。 */
export function parseGoalCount(text: string, label: string, minimum = 0): number {
  const value = Number(text)
  if (text.trim() === '' || !Number.isInteger(value) || value < minimum || value > 2_147_483_647) {
    throw new Error(`${label}须为 ${String(minimum)} 到 2147483647 之间的整数。`)
  }
  return value
}
