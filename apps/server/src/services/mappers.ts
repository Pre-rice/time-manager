import type { CalendarMarker, EventRow, GoalRow, TaskRow } from '@tm/shared/contracts'
import type { calendarMarkers, events, goals, tasks } from '../db/schema.js'

/**
 * 库行 → 契约形状的**唯一**转换处。
 *
 * ## 为什么要这一层（而不是把库行直接扔给 `c.json`）
 *
 * 数据库返回的时间是 `Date` 对象，而契约（`packages/shared/src/contracts`）
 * 声明的是 ISO **字符串**（`z.iso.datetime()`）。
 *
 * 序列化结果其实一样（`JSON.stringify(new Date())` 就是 ISO 字符串），
 * 但**类型不一样**。不转的话：
 *
 *   - 服务端编译期通不过（`Date` 不能赋给 `string`）；
 *   - 一旦用 `as` 强转绕过去，就等于让「运行时形状」与「编译期类型」脱钩 ——
 *     客户端 `InferResponseType` 推导到 `string`，而中间没有任何一处校验过它。
 *
 * ## 为什么放在服务层而不是路由层
 *
 * 服务层的返回类型**直接就是契约的 `EventRow` / `TaskRow` / …**，
 * 于是「服务层返回的东西能不能过契约校验」变成**编译期**就能确定的事，
 * 而不是等到路由里 `schema.parse()` 才在运行时炸。
 * 路由层因此只剩「`schema.parse(serviceResult)`」一句，不再需要转换。
 *
 * ## 一个刻意的取舍：手工逐字段写，不用通用的 `convertDates` 递归
 *
 * 递归转换代码更短，但它对字段名毫无约束 —— 库里加了字段、契约忘了加，
 * 递归版会**静默把它带出去**（多一个契约没声明的字段客户端看不见，
 * 但契约测试也不会失败）。逐字段写会漏掉新字段，而漏掉会**当场编译报错**。
 * 这里选「会报错的麻烦」。
 */

export function toEventRow(row: typeof events.$inferSelect): EventRow {
  return {
    id: row.id,
    type: row.type as EventRow['type'],
    title: row.title,
    description: row.description,
    location: row.location,
    isAllDay: row.isAllDay,
    isImportant: row.isImportant,
    startAt: row.startAt === null ? null : row.startAt.toISOString(),
    durationMin: row.durationMin,
    tzid: row.tzid,
    rrule: row.rrule,
    source: row.source as EventRow['source'],
    externalId: row.externalId,
    userModified: row.userModified,
    missingFromSource: row.missingFromSource,
    parentEventId: row.parentEventId,
    parentTaskId: row.parentTaskId,
    // 单次修改（例外行）与准备时段的锚点 —— 见 contracts 里各自字段的注释。
    // `occurrenceCancelled` **刻意不在这里**：它是合并算法内部的标记，
    // 被取消的那一次根本不会出现在响应里（见 schema.ts 里该列的说明）。
    seriesId: row.seriesId,
    recurrenceId: row.recurrenceId === null ? null : row.recurrenceId.toISOString(),
    forOccurrenceAt: row.forOccurrenceAt === null ? null : row.forOccurrenceAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export function toTaskRow(row: typeof tasks.$inferSelect): TaskRow {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    location: row.location,
    deadline: row.deadline === null ? null : row.deadline.toISOString(),
    isImportant: row.isImportant,
    status: row.status as TaskRow['status'],
    source: row.source as TaskRow['source'],
    externalId: row.externalId,
    userModified: row.userModified,
    missingFromSource: row.missingFromSource,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export function toGoalRow(row: typeof goals.$inferSelect): GoalRow {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    targetValue: row.targetValue,
    currentValue: row.currentValue,
    unit: row.unit,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** 库里的 `date` 是 `timestamptz`（当日 UTC 00:00），接口上暴露为纯日期 */
export function toCalendarMarker(row: typeof calendarMarkers.$inferSelect): CalendarMarker {
  return {
    id: row.id,
    date: row.date.toISOString().slice(0, 10),
    kind: row.kind as CalendarMarker['kind'],
    label: row.label,
  }
}

/**
 * ⚠️ `jobRuns` / `ingestFailures` 的映射函数**故意不放在这里**，
 * 而是留在 `services/jobs.ts` 内部：那两个表只有 jobs 服务用，
 * 放过来会形成 `jobs.ts ↔ mappers.ts` 的循环 import
 * （mappers 需要 `typeof jobRuns.$inferSelect`，jobs 需要 mapper）。
 * 循环 import 在 ESM 下不报错，但初始化顺序会变得难以推理 —— 不值得。
 */
