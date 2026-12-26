import { z } from 'zod'
import type { Snapshot } from './actions'

// 本人对空档中可选邀请的明确设置。null 代表所有项目或长期，缺字段不能推为全局。
const rule = z.strictObject({
  goal: z.string().min(1).nullable(),
  mode: z.enum(['quiet', 'consider']),
  at: z.int(),
  until: z.int().nullable(),
})
export type Initiative = z.infer<typeof rule>

export const initiativeEdit = z.union([
  rule.pick({ mode: true, until: true }),
  z.strictObject({ remove: z.enum(['temporary', 'ongoing']) }),
])
export type InitiativeEdit = z.infer<typeof initiativeEdit>

export function checkInitiative(rules: Initiative[] | undefined, now: number) {
  if (rules === undefined) return
  if (!Array.isArray(rules)) throw new Error('主动邀请偏好格式无效')
  const seen = new Set<string>()
  for (const entry of rules) {
    const { goal, at, until } = rule.parse(entry)
    const key = JSON.stringify([goal, until === null])
    if (seen.has(key) || at > now || (until !== null && until <= at))
      throw new Error('重复或无效的主动邀请偏好')
    seen.add(key)
  }
}

// 有期限的例外优先，同一层内项目设置优先。回看、安排唤醒和发送前共用这一次序。
export function initiativeRules(facts: Snapshot, goal: string | null, now: number) {
  const priority = (r: Initiative) => (r.until === null ? 0 : 2) + Number(r.goal !== null)
  return (facts.initiative ?? [])
    .filter((r) => (r.goal === null || r.goal === goal) && (r.until === null || now < r.until))
    .sort((a, b) => priority(b) - priority(a))
}
