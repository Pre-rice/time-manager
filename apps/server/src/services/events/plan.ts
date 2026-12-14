import { randomUUID } from 'node:crypto'
import { compareBusinessDate, createBusinessTimeZone } from '@tm/shared'
import { expandOccurrences, RecurrenceError, retimeSeriesRule } from '@tm/shared/recurrence'
import type { EventCommand } from '@tm/shared/contracts'
import { ConflictError, NotFoundError, ValidationError } from '../../lib/errors.js'
import type { events } from '../../db/schema.js'
import type { AppDeps } from '../../types.js'
import { toEventRow } from '../mappers.js'
import { assertTimePair } from './rules.js'

export type StoredEvent = typeof events.$inferSelect
export interface EventChange {
  before: StoredEvent | null
  after: StoredEvent
}

/** 只在内存中规划；同一清单可引用前面刚新建的日程，任何校验失败均不写库。 */
export class EventPlan {
  readonly rows: Map<string, StoredEvent>
  private readonly before: Map<string, StoredEvent>
  private readonly touched = new Set<string>()
  readonly taskIds = new Set<string>()

  constructor(
    readonly userId: string,
    rows: StoredEvent[],
    private readonly ownedTaskIds: Set<string>,
    private readonly deps: AppDeps,
  ) {
    this.before = new Map(rows.map((row) => [row.id, row]))
    this.rows = new Map(rows.map((row) => [row.id, structuredClone(row)]))
  }

  get(id: string): StoredEvent {
    const row = this.rows.get(id)
    if (!row || row.userId !== this.userId || row.deletedAt !== null)
      throw new NotFoundError('日程', id)
    return row
  }

  private save(row: StoredEvent) {
    this.touched.add(row.id)
    this.rows.set(row.id, row)
    return row
  }

  private related(id: string) {
    return [...this.rows.values()].filter(
      (row) => row.deletedAt === null && (row.seriesId === id || row.parentEventId === id),
    )
  }

  private version(row: StoredEvent, baseline: string) {
    if (row.updatedAt.getTime() !== Date.parse(baseline)) {
      throw new ConflictError(
        '这条日程已在别处被修改，你的改动没有保存',
        baseline,
        row.updatedAt.toISOString(),
        toEventRow(row),
      )
    }
  }

  private series(id: string, baseline: string) {
    const row = this.get(id)
    this.version(row, baseline)
    if (row.rrule === null)
      throw new ValidationError('这条日程没有重复规则，也就没有「这一次」', { eventId: id })
    return row
  }

  private occurs(row: StoredEvent, anchor: Date) {
    if (!row.startAt || !row.durationMin)
      throw new ValidationError('重复日程没有开始时间或时长', { eventId: row.id })
    try {
      return expandOccurrences(toEventRow(row), {
        start: new Date(+anchor - 1),
        end: new Date(+anchor + 1),
      }).some((occurrence) => +occurrence.recurrenceAt === +anchor)
    } catch (cause) {
      if (cause instanceof RecurrenceError)
        throw new ValidationError(cause.message, { eventId: row.id, rrule: row.rrule })
      throw cause
    }
  }

  private assertTime(row: StoredEvent) {
    assertTimePair(row.startAt, row.durationMin, row.isAllDay, this.deps)
  }

  private assertParent(row: StoredEvent) {
    const { type, parentEventId, parentTaskId, rrule, forOccurrenceAt } = row
    if (parentEventId && parentTaskId)
      throw new ValidationError('准备时段不能同时挂在日程和待办下（只能有一个父）', {})
    if (type !== 'preparation') {
      if (parentEventId || parentTaskId)
        throw new ValidationError(`只有准备时段能挂父引用，type='${type}' 不允许`, {})
      if (forOccurrenceAt) throw new ValidationError('只有准备时段能指定「为哪一次准备」', {})
      return
    }
    if (!parentEventId && !parentTaskId)
      throw new ValidationError('准备时段必须指定父（要为什么做准备）', {})
    if (forOccurrenceAt && rrule)
      throw new ValidationError('「按规则每次都准备」与「只为某一次准备」不能同时给', {})
    if (parentTaskId) {
      this.taskIds.add(parentTaskId)
      if (!this.ownedTaskIds.has(parentTaskId)) throw new NotFoundError('待办', parentTaskId)
      if (forOccurrenceAt)
        throw new ValidationError('父是待办时不能指定「为哪一次准备」：待办没有「发生」', {})
    }
    if (parentEventId) {
      const parent = this.get(parentEventId)
      if (parent.type === 'preparation')
        throw new ValidationError('准备时段不能再挂在准备时段下（本项目只支持一层准备）', {})
      if (!parent.rrule && forOccurrenceAt)
        throw new ValidationError('父日程不重复，锚点必须为空', {})
      // 准备系列的单次替身继承父引用；系列本身已表达「每次都要」。
      if (parent.rrule && !rrule && !forOccurrenceAt && !row.seriesId)
        throw new ValidationError(
          '父日程是重复日程，准备必须说清是「每次都要」还是「只为哪一次准备」：要么指定「为哪一次准备」（forOccurrenceAt），要么给准备自己写一条重复规则（rrule）。两个都不给的话，这一条准备会出现在每一次发生的详情里，而它是一条绝对时刻的记录。',
          {},
        )
    }
  }

  apply(command: EventCommand, creationSource: 'manual' | 'feishu' = 'manual'): StoredEvent {
    if (command.kind === 'create') {
      if (this.rows.has(command.id))
        throw new ValidationError('新建日程 id 重复', { id: command.id })
      const input = command.input
      const now = new Date()
      const row: StoredEvent = {
        id: command.id,
        userId: this.userId,
        type: input.type ?? 'event',
        title: input.title,
        description: input.description ?? null,
        location: input.location ?? null,
        isAllDay: input.isAllDay ?? false,
        isImportant: input.isImportant ?? false,
        startAt: date(input.startAt ?? null),
        durationMin: input.durationMin ?? null,
        tzid: input.tzid ?? this.deps.tz.tzid,
        rrule: input.rrule ?? null,
        source: creationSource,
        externalId: null,
        userModified: false,
        missingFromSource: false,
        parentEventId: input.parentEventId ?? null,
        parentTaskId: input.parentTaskId ?? null,
        forOccurrenceAt: date(input.forOccurrenceAt ?? null),
        seriesId: null,
        recurrenceId: null,
        occurrenceCancelled: false,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      }
      this.assertTime(row)
      this.assertParent(row)
      return this.save(row)
    }
    const current = this.get(command.id)
    if (command.kind === 'delete') {
      this.version(current, command.clientUpdatedAt)
      const deletedAt = new Date()
      const pending = [current.id]
      const seen = new Set<string>()
      while (pending.length) {
        const parent = pending.pop()!
        if (seen.has(parent)) continue
        seen.add(parent)
        for (const child of this.related(parent)) {
          pending.push(child.id)
          this.save({ ...child, deletedAt })
        }
      }
      return this.save({ ...current, deletedAt })
    }
    if (command.kind === 'update') {
      const { clientUpdatedAt, ...input } = command.input
      this.version(current, clientUpdatedAt)
      if (Object.keys(input).length === 0)
        throw new ValidationError('修改请求里没有任何可改字段', {})
      const next: StoredEvent = { ...current }
      Object.assign(next, defined(input))
      next.startAt = input.startAt === undefined ? current.startAt : date(input.startAt)
      const related = this.related(current.id)
      if (next.type === 'preparation' && current.type !== 'preparation') {
        const preparations = related.filter((row) => row.parentEventId === current.id).length
        const exceptions = related.filter((row) => row.seriesId === current.id).length
        if (preparations)
          throw new ValidationError(
            `这条下面还有 ${preparations} 条准备时段，要先把它们删掉才能改成准备类型`,
            {},
          )
        if (exceptions)
          throw new ValidationError(
            `这条系列有 ${exceptions} 处单独修改，改成准备类型会让它们失效`,
            {},
          )
      }
      if (current.rrule && !next.rrule && related.some((row) => row.seriesId === current.id))
        throw new ValidationError(
          '这条系列有单独修改，清掉重复规则会让它们失效，先把那些单独修改撤销掉',
          {},
        )
      this.assertTime(next)
      this.assertParent(next)
      if (current.source !== 'manual') next.userModified = true
      if (
        current.rrule &&
        next.rrule &&
        current.startAt &&
        next.startAt &&
        current.tzid === next.tzid
      ) {
        const tz = createBusinessTimeZone(current.tzid)
        const delta = +next.startAt - +current.startAt
        if (
          delta &&
          compareBusinessDate(tz.businessDate(current.startAt), tz.businessDate(next.startAt)) === 0
        ) {
          if (next.rrule === current.rrule)
            next.rrule = retimeSeriesRule(toEventRow(current), delta)
          for (const row of related) {
            const anchor = row.seriesId === current.id ? row.recurrenceId : row.forOccurrenceAt
            if (
              anchor &&
              this.occurs(current, anchor) &&
              this.occurs(next, new Date(+anchor + delta))
            ) {
              this.save({
                ...row,
                ...(row.seriesId === current.id
                  ? { recurrenceId: new Date(+anchor + delta) }
                  : { forOccurrenceAt: new Date(+anchor + delta) }),
              })
            }
          }
        }
      }
      return this.save(next)
    }
    const source = this.series(command.id, command.input.clientUpdatedAt)
    const recurrenceAt = new Date(command.input.recurrenceAt)
    const existing = [...this.rows.values()].find(
      (row) =>
        row.deletedAt === null &&
        row.seriesId === source.id &&
        row.recurrenceId &&
        +row.recurrenceId === +recurrenceAt,
    )
    if (command.kind === 'reset_occurrence') {
      if (!existing)
        throw new NotFoundError('这一次的单独修改', `${source.id}@${recurrenceAt.toISOString()}`)
      return this.save({ ...existing, deletedAt: new Date() })
    }
    if (!this.occurs(source, recurrenceAt))
      throw new ValidationError('recurrenceAt 不是这条重复日程的一次发生', {
        recurrenceAt: command.input.recurrenceAt,
      })
    const { clientUpdatedAt: _baseline, recurrenceAt: _anchor, cancelled, ...input } = command.input
    if (!Object.keys(input).length && cancelled === undefined)
      throw new ValidationError('修改这一次的请求里没有任何可改字段', {})
    const base: StoredEvent = existing ?? {
      ...source,
      id: randomUUID(),
      rrule: null,
      source: 'manual',
      externalId: null,
      userModified: false,
      missingFromSource: false,
      seriesId: source.id,
      recurrenceId: recurrenceAt,
      startAt: recurrenceAt,
      occurrenceCancelled: false,
      forOccurrenceAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const next: StoredEvent = { ...base }
    Object.assign(next, defined(input))
    next.startAt =
      input.startAt === undefined ? (base.startAt ?? recurrenceAt) : date(input.startAt)
    next.durationMin =
      input.durationMin === undefined ? (base.durationMin ?? source.durationMin) : input.durationMin
    next.occurrenceCancelled = cancelled ?? base.occurrenceCancelled
    this.assertTime(next)
    return this.save(next)
  }

  changes(): EventChange[] {
    return [...this.touched].map((id) => ({
      before: this.before.get(id) ?? null,
      after: this.rows.get(id)!,
    }))
  }

  /** Agent 不能把单次调整或准备变成失配记录；手动入口仍沿用原有失配日志。 */
  assertRelatedOccurrences() {
    for (const row of this.rows.values()) {
      if (row.deletedAt !== null) continue
      if (row.seriesId && this.touched.has(row.seriesId)) {
        const parent = this.get(row.seriesId)
        if (!parent.rrule || !row.recurrenceId || !this.occurs(parent, row.recurrenceId)) {
          throw new ValidationError('修改重复规则会让单次调整失效，请先明确如何保留这些实际发生', {
            eventId: row.id,
            seriesId: row.seriesId,
          })
        }
      }
      if (row.parentEventId && (this.touched.has(row.id) || this.touched.has(row.parentEventId))) {
        this.assertParent(row)
        if (row.forOccurrenceAt && !this.occurs(this.get(row.parentEventId), row.forOccurrenceAt)) {
          throw new ValidationError('修改后准备时段的发生锚点失配，请先明确要为哪一次准备', {
            eventId: row.id,
          })
        }
      }
    }
  }

  /** 撤销只恢复本次前值；后加的关联不能跟着被删，也不能因恢复父而失去语义。 */
  restore(changes: EventChange[]) {
    for (const change of changes) {
      const current = this.rows.get(change.after.id)
      if (!current || businessValue(current) !== businessValue(change.after))
        throw new ValidationError('本次影响的日程后来已有更改，不能直接撤销', {
          eventId: change.after.id,
        })
      this.save(change.before ? { ...change.before } : { ...current, deletedAt: new Date() })
    }
    const affected = new Set(changes.map((change) => change.after.id))
    for (const row of this.rows.values()) {
      if (row.deletedAt !== null) continue
      if (
        row.parentEventId &&
        affected.has(row.parentEventId) &&
        this.rows.get(row.parentEventId)?.deletedAt
      ) {
        throw new ValidationError('存在本次之后新增的准备时段，不能直接撤销其父日程', {
          eventId: row.id,
        })
      }
      if (affected.has(row.id) || (row.parentEventId && affected.has(row.parentEventId))) {
        this.assertTime(row)
        this.assertParent(row)
        if (
          row.parentEventId &&
          row.forOccurrenceAt &&
          !this.occurs(this.get(row.parentEventId), row.forOccurrenceAt)
        ) {
          throw new ValidationError('撤销会让后来新增的准备时段失去对应发生，不能直接撤销', {
            eventId: row.id,
          })
        }
      }
      if (row.seriesId && affected.has(row.seriesId)) {
        if (this.rows.get(row.seriesId)?.deletedAt)
          throw new ValidationError('存在本次之后新增的单次调整，不能直接撤销其系列', {
            eventId: row.id,
          })
        const parent = this.get(row.seriesId)
        if (!affected.has(row.id) && row.recurrenceId && !this.occurs(parent, row.recurrenceId))
          throw new ValidationError('撤销会让后来新增的单次调整失效，不能直接撤销', {
            eventId: row.id,
          })
      }
    }
  }
}

function date(value: string | null): Date | null {
  return value === null ? null : new Date(value)
}
function defined(value: object) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}
export function businessValue(row: StoredEvent): string {
  const { updatedAt: _updated, createdAt: _created, ...value } = row
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))),
  )
}
