import { and, eq, sql, type SQL } from 'drizzle-orm'
import { events, tasks, goals } from '../../db/schema.js'
import type { AppDeps } from '../../types.js'
import { EventPlan } from '../events/plan.js'
import { commitEventPlan } from '../events/store.js'
import { ItemPlan, type StoredTask, type StoredGoal } from './plan.js'

export async function loadItemPlan(deps: AppDeps, userId: string) {
  const [eventRows, taskRows, goalRows] = await Promise.all([
    deps.db.select().from(events).where(eq(events.userId, userId)),
    deps.db.select().from(tasks).where(eq(tasks.userId, userId)),
    deps.db.select().from(goals).where(eq(goals.userId, userId)),
  ])
  const ownedTasks = new Set(taskRows.filter((row) => !row.deletedAt).map((row) => row.id))
  return {
    snapshot: eventRows,
    plan: new ItemPlan(
      userId,
      new EventPlan(userId, eventRows, ownedTasks, deps),
      taskRows,
      goalRows,
      ownedTasks,
    ),
  }
}

function snapshotGuard(
  table: typeof tasks | typeof goals,
  userId: string,
  rows: (StoredTask | StoredGoal)[],
) {
  const expected = JSON.stringify(
    rows.map((row) => ({ id: row.id, version: row.updatedAt.toISOString() })),
  )
  return sql`(select count(*) from ${table} where user_id = ${userId}::uuid) = ${rows.length}
    and not exists(select 1 from ${table} live left join jsonb_to_recordset(${expected}::jsonb) old(id uuid, version timestamptz)
      on live.id = old.id where live.user_id = ${userId}::uuid and (old.id is null or live.updated_at < old.version or live.updated_at >= old.version + interval '1 millisecond'))`
}

/** 父待办先插入，准备先删除；审计记录与全部业务写入共用原有事务。 */
export async function commitItemPlan(
  deps: AppDeps,
  userId: string,
  snapshot: (typeof events.$inferSelect)[],
  plan: ItemPlan,
  options: { lock?: SQL; guard?: SQL; tail?: SQL[] } = {},
) {
  const before: SQL[] = []
  const tail: SQL[] = []
  const preparedTaskIds = new Set<string>()
  for (const change of plan.changes()) {
    if (!('entity' in change)) continue
    const { id, createdAt: _, updatedAt: __, ...value } = change.after
    if (change.entity === 'task') {
      if (change.before) {
        const statement = deps.db
          .update(tasks)
          .set(value)
          .where(and(eq(tasks.userId, userId), eq(tasks.id, id)))
          .getSQL()
        if (change.before.deletedAt && !change.after.deletedAt) {
          before.push(statement)
          preparedTaskIds.add(id)
        } else tail.push(statement)
      } else {
        before.push(
          deps.db
            .insert(tasks)
            .values(change.after as StoredTask)
            .getSQL(),
        )
        preparedTaskIds.add(id)
      }
    } else if (change.before)
      tail.push(
        deps.db
          .update(goals)
          .set(value)
          .where(and(eq(goals.userId, userId), eq(goals.id, id)))
          .getSQL(),
      )
    else
      before.push(
        deps.db
          .insert(goals)
          .values(change.after as StoredGoal)
          .getSQL(),
      )
  }
  await commitEventPlan(deps, userId, snapshot, plan.events, {
    ...options,
    preparedTaskIds,
    before,
    guard: sql`(${snapshotGuard(tasks, userId, plan.taskSnapshot)}) and (${snapshotGuard(goals, userId, plan.goalSnapshot)}) and (${options.guard ?? sql`true`})`,
    tail: [...tail, ...(options.tail ?? [])],
  })
  return plan.changes()
}
