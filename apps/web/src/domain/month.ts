import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { visibleOccurrences } from './events.js'
import { isOpen } from './tasks.js'
import { addDays, daysBetween, daysInMonth, monthKey, startOfWeek, type Clock } from './time.js'

export interface MonthEntry {
  kind: 'event' | 'task'
  id: string
  title: string
  at: string | null
  type: string
  isImportant: boolean
}

/** 月格只收有日期的事务；取消发生和结束待办不伪装成仍需处理。 */
export function monthEntries(
  events: readonly EventOccurrence[],
  tasks: readonly TaskRow[],
  clock: Clock,
): Map<string, MonthEntry[]> {
  const byDay = new Map<string, MonthEntry[]>()
  const add = (date: string, entry: MonthEntry) => {
    const list = byDay.get(date) ?? []
    list.push(entry)
    byDay.set(date, list)
  }
  for (const event of visibleOccurrences(events))
    add(clock.businessDate(new Date(event.startAt)), {
      kind: 'event',
      id: event.id,
      title: event.title,
      at: event.isAllDay ? null : event.startAt,
      type: event.type,
      isImportant: event.isImportant,
    })
  for (const task of tasks) {
    if (task.deadline === null || !isOpen(task)) continue
    add(clock.businessDate(new Date(task.deadline)), {
      kind: 'task',
      id: task.id,
      title: task.title,
      at: task.deadline,
      type: 'task',
      isImportant: task.isImportant,
    })
  }
  const priority = (entry: MonthEntry) => (entry.kind === 'task' || entry.type === 'exam' ? 0 : 1)
  for (const entries of byDay.values())
    entries.sort(
      (a, b) =>
        priority(a) - priority(b) ||
        (a.at ?? '').localeCompare(b.at ?? '') ||
        a.id.localeCompare(b.id),
    )
  return byDay
}

/** 当月首日所在周一到月末所在周日；不固定塞 42 格。 */
export function monthGridRange(anchor: string): { from: string; to: string } {
  const month = monthKey(anchor)
  const last = daysInMonth(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7)))
  return {
    from: startOfWeek(`${month}-01`),
    to: addDays(startOfWeek(`${month}-${String(last).padStart(2, '0')}`), 6),
  }
}

export function eachGridDay(range: { from: string; to: string }): string[] {
  const days: string[] = []
  for (let date = range.from; daysBetween(date, range.to) >= 0; date = addDays(date, 1)) {
    days.push(date)
    if (days.length > 42) throw new Error(`月视图网格超过 42 天：${range.from} → ${range.to}`)
  }
  return days
}

/** 以 DOM 实测高度收纳，只有溢出时才给「另 N 项」留一行。 */
export function visibleSummaryCount(total: number, height: number, rowHeight: number): number {
  if (rowHeight <= 0) throw new Error('月格摘要行高必须为正数')
  const slots = Math.max(0, Math.floor(height / rowHeight))
  return total <= slots ? total : Math.max(0, slots - 1)
}
