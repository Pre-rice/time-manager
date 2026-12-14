// 使用本机 PostgreSQL 工具，从空库完整验证，无需应用 .env 或常驻数据库。
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'

const bin = (name) => (process.env.PGBIN ? join(process.env.PGBIN, name) : name)
const run = (program, args, env = process.env) =>
  execFileSync(program, args, { stdio: 'inherit', windowsHide: true, env })

for (const tool of ['initdb', 'pg_ctl']) run(bin(tool), ['--version'])
const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const { port } = listener.address()
listener.close()
await once(listener, 'close')

const base = realpathSync(tmpdir())
const root = mkdtempSync(join(base, 'tm-postgres-'))
const data = join(root, 'data')
const password = randomBytes(24).toString('hex')
const url = `postgres://tmtest:${password}@127.0.0.1:${port}/postgres`
const env = { ...process.env, TEST_DATABASE_DRIVER: 'postgres', TEST_DATABASE_URL: url }
delete env.DATABASE_URL
delete env.DATABASE_URL_MIGRATE

try {
  const key = join(root, 'password')
  writeFileSync(key, password, { mode: 0o600 })
  run(bin('initdb'), [
    '-D',
    data,
    '-U',
    'tmtest',
    '--pwfile=' + key,
    '-A',
    'scram-sha-256',
    '--encoding=UTF8',
    '--locale=C',
  ])
  run(bin('pg_ctl'), [
    '-D',
    data,
    '-l',
    join(root, 'server.log'),
    '-o',
    `-p ${port} -h 127.0.0.1`,
    '-w',
    'start',
  ])
  run(process.execPath, ['apps/server/scripts/migrate.mjs'], { ...env, DATABASE_URL_MIGRATE: url })
  run(process.execPath, ['apps/server/scripts/verify-db.mjs'], env)
  run(process.execPath, ['scripts/verify.mjs', '--strict'], env)
} finally {
  if (existsSync(join(data, 'postmaster.pid'))) {
    run(bin('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'])
  }
  if (dirname(root) === base && realpathSync(root) === root) {
    rmSync(root, { recursive: true, maxRetries: 3 })
  }
}
