import { sql } from 'drizzle-orm'
import { FUDAN_TZID } from '@tm/shared/fudan'
import type { FailureSource } from '@tm/shared/contracts'
import type { Database } from '../../db/client.js'
import { events, tasks } from '../../db/schema.js'

/** 一条待落库的日程（课程时间槽或考试）—— 抓取侧的字段，与库列一一对应 */
export interface EventFields {
  type: 'class' | 'exam'
  title: string
  description: string | null
  location: string | null
  startAt: Date
  durationMin: number
  rrule: string | null
  externalId: string
  /** 失败条目里用（`ingest_failures.source`） */
  source: FailureSource
  preserveDescription?: boolean
}

/**
 * 一条待落库的待办（教务论文或 eLearning 作业）。
 *
 * 与 `EventFields` 分开写而不是挤成一个联合类型：日程有 `startAt/duration/rrule`，
 * 待办有 `deadline/completed`，两边的守卫与失败文案也不一样。
 * 硬凑成一个类型只会让每个字段都变成「有时有、有时没有」。
 */
export interface TaskFields {
  source: 'fudan' | 'elearning'
  title: string
  description: string | null
  deadline: Date | null
  /** 是否已完成（写进 `tasks.status`：完成是 `done`，否则 `todo`） */
  completed: boolean
  externalId: string
}

// 同步和教务确认复用同一份来源标识、唯一键和手动编辑保护。
export function schoolEventWrite(db: Database, userId: string, fields: EventFields) {
  return db
    .insert(events)
    .values({
      userId,
      type: fields.type,
      title: fields.title,
      description: fields.description,
      location: fields.location,
      isAllDay: false,
      isImportant: false,
      startAt: fields.startAt,
      durationMin: fields.durationMin,
      tzid: FUDAN_TZID,
      rrule: fields.rrule,
      source: 'fudan',
      externalId: fields.externalId,
      userModified: false,
      missingFromSource: false,
    })
    .onConflictDoUpdate({
      // 目标必须是**唯一索引的列**（`uq_events_external`）；它是部分索引，
      // 所以谓词也要写上，否则 Postgres 推断不出用哪个索引。
      target: [events.userId, events.source, events.externalId],
      targetWhere: sql`${events.externalId} is not null`,
      set: {
        type: fields.type,
        title: fields.title,
        description: fields.preserveDescription ? sql`${events.description}` : fields.description,
        location: fields.location,
        isAllDay: false,
        isImportant: false,
        startAt: fields.startAt,
        durationMin: fields.durationMin,
        tzid: FUDAN_TZID,
        rrule: fields.rrule,
        // 教务侧又看到它了 → 撤掉「已不可见」的标记
        missingFromSource: false,
        // 刻意**不写** userModified：守卫已经保证只在它为 false 时才走到这里
        // 刻意**不写** deletedAt：用户删掉的不复活
      },
      setWhere: sql`${events.userModified} = false and ${events.deletedAt} is null`,
    })
    .returning({ id: events.id })
}

export function schoolTaskWrite(db: Database, userId: string, fields: TaskFields) {
  return db
    .insert(tasks)
    .values({
      userId,
      title: fields.title,
      description: fields.description,
      location: null,
      deadline: fields.deadline,
      isImportant: false,
      status: fields.completed ? 'done' : 'todo',
      source: fields.source,
      externalId: fields.externalId,
      userModified: false,
      missingFromSource: false,
    })
    .onConflictDoUpdate({
      target: [tasks.userId, tasks.source, tasks.externalId],
      targetWhere: sql`${tasks.externalId} is not null`,
      set: {
        title: fields.title,
        description: fields.description,
        deadline: fields.deadline,
        ...(fields.source === 'elearning' ? { status: fields.completed ? 'done' : 'todo' } : {}),
        // 来源侧又看到它了 → 撤掉「已不可见」的标记
        missingFromSource: false,
        // 刻意**不写** userModified / deletedAt：守卫已经保证只在没改过、没删过时才走到这里
      },
      setWhere: sql`${tasks.userModified} = false and ${tasks.deletedAt} is null`,
    })
    .returning({ id: tasks.id })
}
