import type { AgentPlanPreview } from '@tm/shared/contracts'
import { expandOccurrences } from '@tm/shared/recurrence'
import { ValidationError } from '../../lib/errors.js'
import { toEventRow, toTaskRow, toGoalRow } from '../mappers.js'
import type { EventPlan } from '../events/plan.js'
import type { ItemPlan, ItemChange } from '../items/plan.js'

export function describeChange(change: ItemChange) {
  if ('entity' in change)
    return change.entity === 'task'
      ? {
          before: change.before
            ? {
                entity: 'task' as const,
                task: toTaskRow(change.before),
                deleted: !!change.before.deletedAt,
              }
            : null,
          after: {
            entity: 'task' as const,
            task: toTaskRow(change.after),
            deleted: !!change.after.deletedAt,
          },
        }
      : {
          before: change.before
            ? {
                entity: 'goal' as const,
                goal: toGoalRow(change.before),
                deleted: !!change.before.deletedAt,
              }
            : null,
          after: {
            entity: 'goal' as const,
            goal: toGoalRow(change.after),
            deleted: !!change.after.deletedAt,
          },
        }
  const describe = (row: typeof change.after) => ({
    event: toEventRow(row),
    deleted: !!row.deletedAt,
    cancelled: row.occurrenceCancelled,
  })
  return { before: change.before ? describe(change.before) : null, after: describe(change.after) }
}

/** 模型预览和手动改稿使用同一份领域计算，不改写真实工具历史。 */
export function describePlan(plan: EventPlan | ItemPlan): AgentPlanPreview['preview'] {
  const preview = plan.changes().map((change) => {
    if ('entity' in change)
      return change.entity === 'task'
        ? {
            entity: 'task' as const,
            task: toTaskRow(change.after),
            deleted: !!change.after.deletedAt,
          }
        : {
            entity: 'goal' as const,
            goal: toGoalRow(change.after),
            deleted: !!change.after.deletedAt,
          }
    const row = change.after
    const from = row.startAt ? new Date(row.startAt) : null
    const to = from ? new Date(+from + 366 * 86_400_000) : null
    const occurrences =
      row.deletedAt || !from || !to
        ? []
        : expandOccurrences(toEventRow(row), { start: from, end: to })
    return {
      event: toEventRow(row),
      deleted: row.deletedAt !== null,
      cancelled: row.occurrenceCancelled,
      checkedFrom: from?.toISOString() ?? null,
      checkedTo: to?.toISOString() ?? null,
      occurrenceCount: occurrences.length,
      firstStarts: occurrences.slice(0, 12).map((item) => item.startAt.toISOString()),
    }
  })
  if (JSON.stringify(preview).length > 24_000)
    throw new ValidationError('变更预览超过24000字符，请缩小任务范围', {})
  return preview
}
