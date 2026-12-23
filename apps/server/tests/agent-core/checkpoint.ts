import { and, eq, lte, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import pg from 'pg'
import { wakeAt, type Store, type Book } from '../../src/agent-core/durable'
import { workAt } from '../../src/agent-core/worker'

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
    book: jsonb('book').$type<Book>().notNull(),
  })
  const pool = new pg.Pool({ connectionString: url, max: 2 })
  const db = drizzle(pool)
  function schedule(book: Book) {
    const time = (at: number | null) => (at === null ? null : new Date(at * 60000))
    return { wakeAt: time(wakeAt(book)), workAt: time(workAt(book)) }
  }
  const store: Store = {
    async load(owner) {
      const [row] = await db.select().from(table).where(eq(table.owner, owner))
      if (!row) throw new Error('未找到账号记录')
      return row
    },
    async save(owner, revision, book) {
      if (owner !== book.facts.owner || owner !== book.state.owner) throw new Error('账号不符')
      const rows = await db
        .update(table)
        .set({
          revision: revision + 1,
          book,
          ...schedule(book),
        })
        .where(and(eq(table.owner, owner), eq(table.revision, revision)))
        .returning({ owner: table.owner })
      return rows.length === 1
    },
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
  }
  return {
    pool,
    table,
    store,
    seed: (book: Book) => {
      return db.insert(table).values({
        owner: book.facts.owner,
        book,
        ...schedule(book),
      })
    },
  }
}
