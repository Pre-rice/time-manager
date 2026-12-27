import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { onTestFinished } from 'vitest'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { checkpoint } from './checkpoint'

export const local =
  process.env.TEST_DATABASE_DRIVER === 'postgres' &&
  process.env.TEST_DATABASE_URL &&
  new URL(process.env.TEST_DATABASE_URL).hostname === '127.0.0.1'
// 每段经历单独建表。即使某次扫描超时，迟到的子进程也无法拿到下一段的收件。
export async function experiment() {
  const name = 'experiment_' + randomUUID().replaceAll('-', '')
  const db = checkpoint(name)
  const blank = generateDrizzleJson({})
  const schema = generateDrizzleJson({ table: db.table })
  const cleanup = await generateMigration(schema, blank)
  onTestFinished(async () => {
    try {
      for (const sql of cleanup) await db.pool.query(sql)
    } finally {
      await db.pool.end()
    }
  })
  for (const sql of await generateMigration(blank, schema)) await db.pool.query(sql)
  async function restart(now: number, mode = 'wake') {
    const path = fileURLToPath(new URL('./restart.ts', import.meta.url))
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', path, name, String(now), mode],
      { windowsHide: true },
    )
    if (mode.startsWith('exit') && !stdout) return []
    return JSON.parse(stdout) as string[]
  }
  return { name, db, store: db.store, restart }
}
