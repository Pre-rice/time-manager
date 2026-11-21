import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import type { EventCommand } from '@tm/shared/contracts'
import { events, tasks, users } from '../../db/schema.js'
import { StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { EventPlan, type EventChange, type StoredEvent } from './plan.js'

export async function loadEventPlan(deps: AppDeps, userId: string) {
  const [rows, parents] = await Promise.all([
    deps.db.select().from(events).where(eq(events.userId, userId)),
    deps.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.userId, userId), isNull(tasks.deletedAt))),
  ])
  return {
    plan: new EventPlan(userId, rows, new Set(parents.map((row) => row.id)), deps),
    snapshot: rows,
  }
}

/** 一个 HTTP batch 就是一个事务；断言失败抛错，全部语句一起回滚。 */
export async function commitEventPlan(
  deps: AppDeps,
  userId: string,
  snapshot: StoredEvent[],
  plan: EventPlan,
  options: {
    lock?: SQL
    guard?: SQL
    before?: SQL[]
    tail?: SQL[]
    preparedTaskIds?: Set<string>
  } = {},
): Promise<EventChange[]> {
  const changes = plan.changes()
  const expected = JSON.stringify(
    snapshot.map((row) => ({ id: row.id, version: row.updatedAt.toISOString() })),
  )
  const versionGuard = sql`(select count(*) from ${events} where user_id = ${userId}::uuid) = ${snapshot.length}
    and not exists (
      select 1 from ${events} e
      left join jsonb_to_recordset(${expected}::jsonb) as old(id uuid, version timestamptz) on old.id = e.id
      where e.user_id = ${userId}::uuid and (old.id is null or e.updated_at < old.version or e.updated_at >= old.version + interval '1 millisecond')
    )`
  const existingTaskIds = [...plan.taskIds].filter((id) => !options.preparedTaskIds?.has(id))
  const taskGuard =
    existingTaskIds.length === 0
      ? sql`true`
      : sql`(select count(*) from ${tasks}
    where ${tasks.userId} = ${userId}::uuid and ${isNull(tasks.deletedAt)} and ${inArray(tasks.id, existingTaskIds)}) = ${existingTaskIds.length}`
  const queries: Parameters<AppDeps['db']['batch']>[0][number][] = [
    deps.db.execute(sql`select id from ${users} where id = ${userId}::uuid for update`),
    ...(options.lock ? [deps.db.execute(options.lock)] : []),
    deps.db.execute(
      sql`select 1 / (case when (${versionGuard}) and (${taskGuard}) and (${options.guard ?? sql`true`}) then 1 else 0 end) as valid_snapshot`,
    ),
  ]
  for (const statement of options.before ?? []) queries.push(deps.db.execute(statement))
  // 先释放软删除记录的部分唯一键，再更新关联，最后按依赖顺序插入。
  const ordered = [
    ...changes.filter((change) => change.before && change.after.deletedAt),
    ...changes.filter((change) => change.before && !change.after.deletedAt),
    ...changes.filter((change) => !change.before),
  ]
  for (const change of ordered) {
    const { id, createdAt: _createdAt, updatedAt: _updatedAt, ...value } = change.after
    if (change.before)
      queries.push(
        deps.db
          .update(events)
          .set(value)
          .where(and(eq(events.userId, userId), eq(events.id, id))),
      )
    else queries.push(deps.db.insert(events).values({ ...value, id }))
  }
  for (const statement of options.tail ?? []) queries.push(deps.db.execute(statement))
  try {
    await deps.db.batch(queries as [(typeof queries)[number], ...typeof queries])
  } catch (cause) {
    let error: unknown = cause
    while (error instanceof Error) {
      if ('code' in error && error.code === '22012')
        throw new StateConflictError('安排或任务状态已变化，本次变更没有保存，请重新读取', {})
      error = error.cause
    }
    throw cause
  }
  return changes
}

export async function applyEventCommands(deps: AppDeps, userId: string, commands: EventCommand[]) {
  const { plan, snapshot } = await loadEventPlan(deps, userId)
  const results = commands.map((command) => plan.apply(command))
  await commitEventPlan(deps, userId, snapshot, plan)
  return { results, changes: plan.changes() }
}

/** JSONB 历史里的日期必须恢复成 Date，供领域校验与 Drizzle 使用。 */
export function restoreStoredEvent(row: StoredEvent): StoredEvent {
  return {
    ...row,
    startAt: row.startAt === null ? null : new Date(row.startAt),
    recurrenceId: row.recurrenceId === null ? null : new Date(row.recurrenceId),
    forOccurrenceAt: row.forOccurrenceAt === null ? null : new Date(row.forOccurrenceAt),
    deletedAt: row.deletedAt === null ? null : new Date(row.deletedAt),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  }
}
