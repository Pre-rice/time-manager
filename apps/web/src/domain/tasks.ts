import type { TaskRow } from '@tm/shared/contracts'
import type { Clock } from './time.js'
import { daysBetween } from './time.js'

/**
 * 待办的四段分组 —— 依据 `docs/视图与交互设计.md` §1.2。
 *
 * 用户的心理模型是「**我现在能做什么**」（A5，已按推荐确定：一条列表按时间分四段，
 * 不做「有 DDL / 无 DDL」两个页签 —— 两个页签会让人来回切）。
 */

export type TaskSegment = 'overdue' | 'today' | 'next7' | 'someday'

export const SEGMENT_LABEL: Record<TaskSegment, string> = {
  overdue: '已逾期',
  today: '今天到期',
  // 这一段**故意**收纳「7 天内以及更远的所有有 DDL 的」。
  // 为什么不多开一段「7 天以后」：用户定的就是四段（A5），而多一段会让
  // 「有 DDL 的」被切成三块，反而不好扫。标签如实写成「7 天内及更远」，
  // 不假装这一段只有 7 天。段内按 DDL 由近到远排，远的自然沉下去。
  next7: '7 天内及更远',
  someday: '随时可做',
}

export const SEGMENT_ORDER: readonly TaskSegment[] = ['overdue', 'today', 'next7', 'someday']

/** 仍未结束的状态。已完成的**不属于**任何一段（它进「已完成」折叠区） */
export function isOpen(task: TaskRow): boolean {
  return task.status === 'todo' || task.status === 'in_progress'
}

export function isFinished(task: TaskRow): boolean {
  return task.status === 'done' || task.status === 'cancelled' || task.status === 'missed'
}

/**
 * 一条待办属于哪一段。
 *
 * @param today 业务日期（`YYYY-MM-DD`）
 */
export function segmentOf(task: TaskRow, clock: Clock, today: string): TaskSegment {
  if (task.deadline === null) return 'someday'
  const day = clock.businessDate(new Date(task.deadline))
  const delta = daysBetween(today, day)
  if (delta < 0) return 'overdue'
  if (delta === 0) return 'today'
  return 'next7'
}

export interface TaskGroup {
  segment: TaskSegment
  label: string
  tasks: TaskRow[]
}

/**
 * 把待办分成四段。
 *
 * 段内排序：**重要的在前**，其次按 DDL 由近到远，无 DDL 的排最后。
 * 为什么重要优先：`is_important` 是用户主动标的二元判断（不是自动算出来的
 * 优先级数字），它的语义就是「先看这个」。
 */
export function groupTasks(tasks: readonly TaskRow[], clock: Clock, today: string): TaskGroup[] {
  const buckets = new Map<TaskSegment, TaskRow[]>()
  for (const segment of SEGMENT_ORDER) buckets.set(segment, [])

  for (const task of tasks) {
    if (!isOpen(task)) continue
    const segment = segmentOf(task, clock, today)
    buckets.get(segment)?.push(task)
  }

  for (const [, list] of buckets) {
    list.sort(compareTasks)
  }

  return SEGMENT_ORDER.map((segment) => ({
    segment,
    label: SEGMENT_LABEL[segment],
    tasks: buckets.get(segment) ?? [],
  })).filter((group) => group.tasks.length > 0)
}

/** 段内排序规则：重要在前 → DDL 近的在前 → 无 DDL 最后 → 标题稳定排序 */
export function compareTasks(a: TaskRow, b: TaskRow): number {
  if (a.isImportant !== b.isImportant) return a.isImportant ? -1 : 1
  if (a.deadline === null && b.deadline === null) return a.title.localeCompare(b.title)
  if (a.deadline === null) return 1
  if (b.deadline === null) return -1
  const byDeadline = a.deadline.localeCompare(b.deadline)
  return byDeadline !== 0 ? byDeadline : a.title.localeCompare(b.title)
}

/** 今天到期 + 已逾期的那些 —— 「今天」页要显示的部分 */
export function todayTasks(tasks: readonly TaskRow[], clock: Clock, today: string): TaskRow[] {
  return tasks
    .filter((task) => isOpen(task))
    .filter((task) => {
      const segment = segmentOf(task, clock, today)
      return segment === 'overdue' || segment === 'today'
    })
    .sort(compareTasks)
}

/**
 * 「随时可做」的（无 DDL）—— 「今天」页把它们**折在底部**
 * （D5 已按推荐确定：显示但折叠，不与日程争注意力）。
 */
export function somedayTasks(tasks: readonly TaskRow[]): TaskRow[] {
  return tasks.filter((task) => isOpen(task) && task.deadline === null).sort(compareTasks)
}
