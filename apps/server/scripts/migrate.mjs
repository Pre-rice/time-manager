/**
 * 应用迁移 —— 绕开 drizzle-kit 的迁移执行器。
 *
 * 为什么不用 `drizzle-kit migrate`：
 *   实测它在本机卡在 "applying migrations" 不动、且一张表都没建出来。
 *   但**数据库连接本身完全正常**（直连与 pooler 都能连、能查询、Postgres 18.6），
 *   所以问题在它的执行器，不在网络或凭据。
 *
 * 改用 drizzle-orm 官方的 `migrate()`：直接读 `drizzle/` 下的 SQL 与 journal，
 * 用标准 pg 客户端逐条应用，并在 `__drizzle_migrations` 表里记账（幂等）。
 *
 * - **迁移用直连**（`DATABASE_URL_MIGRATE`）：pooler 是 PgBouncer 事务池，
 *   不支持会话级特性，DDL 在其下可能失败。
 * - **运行时查询用 pooler**（`DATABASE_URL`）：见 src/db/client.ts。
 *
 * `pnpm db:migrate` 在未指定数据库时读取仓库根目录 `.env`。
 * 如已在进程环境指定数据库，迁移地址也必须来自该环境，不能混用仓库配置。
 */
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { loadEnvFile } from 'node:process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const migrationsFolder = resolve(here, '..', 'src', 'db', 'migrations')

if (
  process.argv.includes('--local-env') &&
  process.env.DATABASE_URL === undefined &&
  process.env.DATABASE_URL_MIGRATE === undefined
) {
  loadEnvFile(resolve(here, '..', '..', '..', '.env'))
}

const url = process.env.DATABASE_URL_MIGRATE
if (!url) {
  console.error('缺少 DATABASE_URL_MIGRATE（迁移用直连串）')
  process.exit(1)
}

const target = new URL(url)
console.log(`迁移目录：${migrationsFolder}`)
console.log(`目标数据库：${target.host}${target.pathname}`)
if (target.hostname.includes('-pooler')) {
  console.error('⚠️ 连接串带 -pooler：迁移应当用直连串（PgBouncer 事务池不支持会话级特性）')
  process.exit(1)
}

const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 20000 })
const db = drizzle(pool)

const started = Date.now()
try {
  await migrate(db, { migrationsFolder })
  console.log(`✔ 迁移完成（${Date.now() - started} ms）`)
} catch (error) {
  console.error('✘ 迁移失败：')
  console.error(error)
  process.exitCode = 1
} finally {
  await pool.end()
}
