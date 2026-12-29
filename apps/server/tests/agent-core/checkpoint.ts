import { and, eq, lte, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { bigint, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import pg from 'pg'
import { optionalInvitation } from '../../src/agent-core/actions'
import {
  continueDelivery,
  contactEvidence,
  type Continuity,
  invitationEvidence,
  receiptFor,
  type Delivery,
  type Received,
} from '../../src/agent-core/delivery'
import type { ContactStore } from '../../src/agent-core/contactInbox'
import { latestAlerts } from '../../src/agent-core/submissionContact'
import { wakeAt, type Store, type Book } from '../../src/agent-core/durable'
import { waitingServices, workAt, type RecoveryStatus } from '../../src/agent-core/worker'

// 每次实验独占一张临时关系，表名在测试进程中随机产生。不改应用的迁移或用户资料。
export function checkpoint(name: string) {
  const url = process.env.TEST_DATABASE_URL
  if (
    !url ||
    process.env.TEST_DATABASE_DRIVER !== 'postgres' ||
    new URL(url).hostname !== '127.0.0.1' ||
    !/^experiment_[a-f0-9]{32}$/.test(name)
  )
    throw new Error('只运行于本地隔离测试库')
  const table = pgTable(name, {
    owner: text('owner').primaryKey(),
    revision: integer('revision').notNull().default(0),
    wakeAt: timestamp('wake_at', { withTimezone: true }),
    workAt: timestamp('work_at', { withTimezone: true }),
    outages: text('outages').array().notNull(),
    monitor: jsonb('monitor').$type<RecoveryStatus>(),
    seen: jsonb('seen').$type<Record<string, number>>().notNull().default({}),
    outbox: jsonb('outbox').$type<Record<string, number>>().notNull().default({}),
    continuity: jsonb('continuity').$type<Continuity>(),
    lastReceivedAt: bigint('last_received_at', { mode: 'number' }),
    received: jsonb('received').$type<Record<string, Received[]>>().notNull().default({}),
    confirmed: jsonb('confirmed').$type<Record<string, Received[]>>().notNull().default({}),
    book: jsonb('book').$type<Book>().notNull(),
  })
  const pool = new pg.Pool({ connectionString: url, max: 2 })
  const db = drizzle(pool)
  function schedule(book: Book) {
    const time = (at: number | null) => (at === null ? null : new Date(at * 60000))
    return {
      wakeAt: time(wakeAt(book)),
      workAt: time(workAt(book)),
      outages: waitingServices(book),
    }
  }
  async function save(owner: string, revision: number, book: Book, batch?: string) {
    if (owner !== book.facts.owner || owner !== book.state.owner) throw new Error('账号不符')
    // 只按存储中的上一版取交集。并发结清可以令记录过期，不能借此重建待发批次。
    let continuity: Continuity | null = null
    if (book.state.contacts.some((c) => c.deliveryBasis)) {
      const [prior] = await db
        .select({ pending: table.outbox, continuity: table.continuity })
        .from(table)
        .where(and(eq(table.owner, owner), eq(table.revision, revision)))
      if (!prior) return false
      continuity = continueDelivery(book, revision, prior.pending, prior.continuity, batch)
    }
    const outgoing = batch ? book.state.contacts.filter((c) => c.batch === batch) : []
    const optional = outgoing.length && outgoing.every(optionalInvitation)
    const rows = await db
      .update(table)
      .set({
        revision: revision + 1,
        continuity,
        book,
        ...schedule(book),
        ...(batch && {
          outbox: sql`${table.outbox} || jsonb_build_object(${batch}::text, ${revision + 1}::integer)`,
        }),
      })
      .where(
        and(
          eq(table.owner, owner),
          eq(table.revision, revision),
          optional ? sql`${table.lastReceivedAt} is distinct from ${outgoing[0]!.at}` : undefined,
        ),
      )
      .returning({ owner: table.owner })
    return rows.length === 1
  }
  const store: Store = {
    async load(owner, query) {
      const [row] = await db
        .select({
          revision: table.revision,
          book: table.book,
          ...(query && {
            seen: table.seen,
            confirmed: table.confirmed,
            ...(query.scope === 'submissions' && { outbox: table.outbox }),
            lastReceivedAt: table.lastReceivedAt,
          }),
        })
        .from(table)
        .where(eq(table.owner, owner))
      if (!row) throw new Error('未找到账号记录')
      const { revision, book, confirmed, seen } = row
      if (!query || !confirmed || !seen) return { revision, book }
      const { state } = book
      const evidence =
        query.scope === 'invitations'
          ? invitationEvidence(state, query.at, confirmed, seen)
          : contactEvidence(
              state,
              query.at,
              confirmed,
              seen,
              latestAlerts(state).values(),
              row.outbox,
            )
      return {
        revision,
        book,
        lastReceivedAt: row.lastReceivedAt ?? null,
        contactEvidence: evidence,
      }
    },
    save: (owner, revision, book) => save(owner, revision, book),
    async due(now, scope, versions) {
      const rows = await db
        .select({ owner: table.owner, revision: table.revision })
        .from(table)
        .where(lte(scope === 'work' ? table.workAt : table.wakeAt, new Date(now * 60000)))
      if (versions) for (const row of rows) versions.set(row.owner, row.revision)
      return rows.map((r) => r.owner)
    },
    async pending() {
      const rows = await db
        .select({ owner: table.owner })
        .from(table)
        .where(sql`jsonb_array_length(${table.book}->'inbox') > 0`)
      return rows.map((r) => r.owner)
    },
    async outages() {
      const rows = await db
        .select({ owner: table.owner, outages: table.outages })
        .from(table)
        .where(sql`cardinality(${table.outages}) > 0`)
      return rows.flatMap(({ owner, outages }) => outages.map((service) => ({ owner, service })))
    },
  }
  const contacts: ContactStore = {
    async load(owner) {
      const [row] = await db
        .select({
          revision: table.revision,
          book: table.book,
          seen: table.seen,
          confirmed: table.confirmed,
        })
        .from(table)
        .where(eq(table.owner, owner))
      if (!row) throw new Error('未找到账号记录')
      return row
    },
    async mark(owner, revision, batch, now) {
      // 在数据库当前值前拼接，冲突键保留右侧的首次确认时间。
      const [row] = await db
        .update(table)
        .set({ seen: sql`jsonb_build_object(${batch}::text, ${now}::bigint) || ${table.seen}` })
        .where(and(eq(table.owner, owner), eq(table.revision, revision)))
        .returning({ at: sql<number>`${table.seen} -> ${batch}::text` })
      return row?.at
    },
  }
  // 三份记录独立提交。实验接收端与发送端共用隔离库，可以在接收时核对最新版本。
  const records = (batch: string) => sql`coalesce(${table.received} -> ${batch}::text, '[]'::jsonb)`
  function delivery(clock: () => number): Delivery {
    return {
      enqueue: save,
      pending() {
        return db
          .select({ owner: table.owner, batch: sql<string>`jsonb_object_keys(${table.outbox})` })
          .from(table)
          .where(sql`${table.outbox} <> '{}'::jsonb`)
      },
      async load({ owner, batch }) {
        const [row] = await db
          .select({
            book: table.book,
            revision: table.revision,
            queuedRevision: sql<number>`${table.outbox} -> ${batch}::text`,
            continuity: table.continuity,
            lastReceivedAt: table.lastReceivedAt,
            seen: sql<boolean>`${table.seen} ? ${batch}`,
            received: records(batch).mapWith((r: Received[]) => r),
          })
          .from(table)
          .where(and(eq(table.owner, owner), sql`${table.outbox} ? ${batch}`))
        return row
      },
      async accept(packet, revision, minute, previous, optional) {
        const { owner, batch } = packet
        const at = clock()
        if (at !== minute) return false
        const record = receiptFor(packet, at)
        const all = [...previous, record]
        const positions = all.flatMap((r) => r.positions)
        if (!record.positions.length || positions.length !== new Set(positions).size) return false
        const rows = await db
          .update(table)
          .set({
            lastReceivedAt: sql`greatest(${table.lastReceivedAt},${at}::bigint)`,
            received: sql`${table.received} || ${JSON.stringify({ [batch]: all })}::jsonb`,
          })
          .where(
            and(
              eq(table.owner, owner),
              eq(table.revision, revision),
              optional ? sql`${table.lastReceivedAt} is distinct from ${at}` : undefined,
              sql`${table.outbox} ? ${batch} and not (${table.seen} ? ${batch})`,
              sql`${records(batch)} = ${JSON.stringify(previous)}::jsonb`,
            ),
          )
          .returning({ owner: table.owner })
        return rows.length === 1
      },
      async finish({ owner, batch }, revision, receipt) {
        const rows = await db
          .update(table)
          .set({
            outbox: sql`${table.outbox} - ${batch}::text`,
            confirmed: sql`${table.confirmed} || ${JSON.stringify({ [batch]: receipt })}::jsonb`,
          })
          .where(
            and(
              eq(table.owner, owner),
              eq(table.revision, revision),
              sql`${table.outbox} ? ${batch}`,
              sql`${records(batch)} = ${JSON.stringify(receipt)}::jsonb`,
            ),
          )
          .returning({ owner: table.owner })
        return rows.length === 1
      },
    }
  }
  return {
    delivery,
    async log(owner: string) {
      const [row] = await db
        .select({ received: table.received, confirmed: table.confirmed, outbox: table.outbox })
        .from(table)
        .where(eq(table.owner, owner))
      return row!
    },
    contacts,
    pool,
    table,
    store,
    queuedStore: { ...store, save },
    // 隔离实验中每个账号模拟一个服务。监测端单独写入，不更新收件、工作索引或版本。
    observe: (monitor: RecoveryStatus) =>
      db.update(table).set({ monitor }).where(eq(table.owner, monitor.owner)),
    async status(owner: string, service: string) {
      const [row] = await db
        .select({ monitor: table.monitor })
        .from(table)
        .where(eq(table.owner, owner))
      return row?.monitor?.service === service ? row.monitor : null
    },
    seed: (book: Book) => {
      return db.insert(table).values({
        owner: book.facts.owner,
        book,
        ...schedule(book),
      })
    },
  }
}
