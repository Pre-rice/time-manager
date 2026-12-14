import { type ItemCommand } from '@tm/shared/contracts'
import type { tasks, goals } from '../../db/schema.js'
import { StateConflictError, NotFoundError, ValidationError } from '../../lib/errors.js'
import { EventPlan, type EventChange } from '../events/plan.js'
import { restoreStoredEvent } from '../events/store.js'
import { taskValues, taskPatch, goalValues, goalPatch, assertProgress } from './rules.js'

export type StoredTask = typeof tasks.$inferSelect
export type StoredGoal = typeof goals.$inferSelect
export type ItemChange =
  | EventChange
  | { entity: 'task'; before: StoredTask | null; after: StoredTask }
  | { entity: 'goal'; before: StoredGoal | null; after: StoredGoal }
export function itemValue(row: object) {
  const { updatedAt: _, createdAt: __, ...fields } = row as Record<string, unknown>
  return JSON.stringify(
    Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))),
  )
}
export function restoreItemChange(change: ItemChange): ItemChange {
  if (!('entity' in change))
    return {
      before: change.before ? restoreStoredEvent(change.before) : null,
      after: restoreStoredEvent(change.after),
    }
  const restore = <T extends StoredTask | StoredGoal>(row: T): T => ({
    ...row,
    ...('deadline' in row
      ? { deadline: row.deadline === null ? null : new Date(row.deadline) }
      : {}),
    deletedAt: row.deletedAt === null ? null : new Date(row.deletedAt),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  })
  return change.entity === 'task'
    ? {
        entity: 'task',
        before: change.before ? restore(change.before) : null,
        after: restore(change.after),
      }
    : {
        entity: 'goal',
        before: change.before ? restore(change.before) : null,
        after: restore(change.after),
      }
}

/** 三类事项共享一份内存方案；日程仍使用原领域规则。 */
export class ItemPlan {
  readonly tasks: Map<string, StoredTask>
  readonly goals: Map<string, StoredGoal>
  private readonly touchedTasks = new Set<string>()
  private readonly touchedGoals = new Set<string>()
  constructor(
    readonly userId: string,
    readonly events: EventPlan,
    readonly taskSnapshot: StoredTask[],
    readonly goalSnapshot: StoredGoal[],
    private readonly ownedTasks: Set<string>,
  ) {
    this.tasks = new Map(taskSnapshot.map((row) => [row.id, structuredClone(row)]))
    this.goals = new Map(goalSnapshot.map((row) => [row.id, structuredClone(row)]))
  }
  get(id: string) {
    return this.events.get(id)
  }
  getItem(entity: 'task' | 'goal', id: string) {
    const row = (entity === 'task' ? this.tasks : this.goals).get(id)
    if (!row || row.userId !== this.userId || row.deletedAt)
      throw new NotFoundError(entity === 'task' ? '待办' : '目标', id)
    return row
  }
  apply(command: ItemCommand, source: 'manual' | 'feishu' = 'manual') {
    if (!('entity' in command)) return this.events.apply(command, source)
    const { entity, id } = command
    const now = new Date()
    if (command.kind === 'create') {
      if ((entity === 'task' ? this.tasks : this.goals).has(id))
        throw new ValidationError('新建 id 重复', { id })
      const common = { id, userId: this.userId, deletedAt: null, createdAt: now, updatedAt: now }
      if (command.entity === 'task') {
        const row: StoredTask = {
          ...common,
          ...taskValues(command.input),
          source,
          externalId: null,
          userModified: false,
          missingFromSource: false,
        }
        this.tasks.set(id, row)
        this.touchedTasks.add(id)
        this.ownedTasks.add(id)
        return row
      }
      const row: StoredGoal = { ...common, ...goalValues(command.input) }
      this.goals.set(id, row)
      this.touchedGoals.add(id)
      return row
    }
    const current = this.getItem(entity, id)
    const baseline =
      command.kind === 'delete' ? command.clientUpdatedAt : command.input.clientUpdatedAt
    if (+current.updatedAt !== Date.parse(baseline))
      throw new StateConflictError('事项后来已有更改，本轮没有保存', { entity, id })
    if (command.entity === 'task') {
      const row = this.tasks.get(id)!
      if (command.kind === 'delete') {
        // 准备系列及其单次调整沿原日程级联规则处理。
        for (const child of this.events.rows.values())
          if (!child.deletedAt && child.parentTaskId === id)
            this.events.apply({
              kind: 'delete',
              id: child.id,
              clientUpdatedAt: child.updatedAt.toISOString(),
            })
        this.tasks.set(id, { ...row, deletedAt: now })
        this.ownedTasks.delete(id)
      } else
        this.tasks.set(id, {
          ...row,
          ...taskPatch(command.input),
          userModified: row.userModified || row.source !== 'manual',
        })
      this.touchedTasks.add(id)
      return this.tasks.get(id)!
    }
    const row = this.goals.get(id)!
    const next =
      command.kind === 'delete'
        ? { ...row, deletedAt: now }
        : { ...row, ...goalPatch(command.input) }
    assertProgress(next.targetValue, next.currentValue, next.unit)
    this.goals.set(id, next)
    this.touchedGoals.add(id)
    return next
  }
  assertRelatedOccurrences() {
    this.events.assertRelatedOccurrences()
    for (const row of this.events.rows.values())
      if (!row.deletedAt && row.parentTaskId && !this.ownedTasks.has(row.parentTaskId))
        throw new ValidationError('准备时段的父待办不存在', { id: row.id })
  }
  changes(): ItemChange[] {
    return [
      ...this.events.changes(),
      ...[...this.touchedTasks].map((id) => ({
        entity: 'task' as const,
        before: this.taskSnapshot.find((row) => row.id === id) ?? null,
        after: this.tasks.get(id)!,
      })),
      ...[...this.touchedGoals].map((id) => ({
        entity: 'goal' as const,
        before: this.goalSnapshot.find((row) => row.id === id) ?? null,
        after: this.goals.get(id)!,
      })),
    ]
  }
  restore(stored: ItemChange[]) {
    const changes = stored.map(restoreItemChange)
    for (const change of changes) {
      if (!('entity' in change)) continue
      const current = (change.entity === 'task' ? this.tasks : this.goals).get(change.after.id)
      if (!current || itemValue(current) !== itemValue(change.after))
        throw new StateConflictError('本次影响的事项后来已有更改，不能直接撤销', {
          id: change.after.id,
        })
      if (change.entity === 'task') {
        const next = change.before ?? { ...change.after, deletedAt: new Date() }
        this.tasks.set(next.id, next)
        this.touchedTasks.add(next.id)
        if (next.deletedAt) this.ownedTasks.delete(next.id)
        else this.ownedTasks.add(next.id)
      } else {
        this.goals.set(change.after.id, change.before ?? { ...change.after, deletedAt: new Date() })
        this.touchedGoals.add(change.after.id)
      }
    }
    this.events.restore(changes.filter((change): change is EventChange => !('entity' in change)))
    this.assertRelatedOccurrences()
  }
}
