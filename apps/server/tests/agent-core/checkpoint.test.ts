import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { beforeAll, afterAll, it, expect, vi, describe } from 'vitest'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { receive, wake } from '../../src/agent-core/durable'
import { accept, message, fresh, monday, evening } from './direct'
import { checkpoint } from './checkpoint'

const local =
  process.env.TEST_DATABASE_DRIVER === 'postgres' &&
  process.env.TEST_DATABASE_URL &&
  new URL(process.env.TEST_DATABASE_URL).hostname === '127.0.0.1'
describe.skipIf(!local)('隔离库的约定、唤醒与回执', () => {
  const name = 'experiment_' + randomUUID().replaceAll('-', '')
  let db: ReturnType<typeof checkpoint>
  let cleanup: string[] = []
  beforeAll(async () => {
    db = checkpoint(name)
    const blank = generateDrizzleJson({})
    const schema = generateDrizzleJson({ table: db.table })
    for (const sql of await generateMigration(blank, schema)) await db.pool.query(sql)
    cleanup = await generateMigration(schema, blank)
  })
  afterAll(async () => {
    try {
      for (const sql of cleanup) await db.pool.query(sql)
    } finally {
      await db?.pool.end()
    }
  })
  async function restart(now: number) {
    const path = fileURLToPath(new URL('./restart.ts', import.meta.url))
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', path, name, String(now)],
      { windowsHide: true },
    )
    return JSON.parse(stdout) as string[]
  }
  it('写入后回复前中断，同一请求回读原回执。两个新进程只写一条模拟站内消息', async () => {
    const { store } = db
    await db.seed(fresh())
    const ask = vi.fn(async () => accept)
    const interrupted = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        await store.save(...args)
        throw new Error('模拟提交后连接中断')
      },
    }
    await expect(receive(interrupted, message, monday, ask)).rejects.toThrow('连接中断')
    const replay = await receive(store, message, monday + 5, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(replay.at).toBe(monday)
    expect(replay.reply).toContain('19:00')
    expect(await store.due(evening - 1)).toEqual([])
    expect(await store.due(evening)).toEqual([message.owner])
    const results = await Promise.all([restart(evening), restart(evening)])
    expect(results.flat()).toEqual(['「期末论文」做完了吗？'])
    expect(await restart(evening + 1)).toEqual([])
    expect((await store.load(message.owner)).book.state.contacts).toHaveLength(1)
  })
  it('两个后台都已读到旧版本，期间本人报已交，旧写入均失败。同消息编号跨账号隔离', async () => {
    const { store } = db
    const owner = 'second'
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, async () => accept)
    let resolve!: () => void
    const release = new Promise<void>((done) => {
      resolve = done
    })
    let count = 0
    const slow = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        count++
        await release
        return store.save(...args)
      },
    }
    const workers = [wake(slow, owner, evening), wake(slow, owner, evening)]
    try {
      await vi.waitFor(() => expect(count).toBe(2), { timeout: 5000 })
      const result = await receive(
        store,
        { ...message, owner, id: 'stop', text: '交过了' },
        evening,
        async () => ({ date: false, item: 1, follow: { kind: 'report', status: 'submitted' } }),
      )
      expect(result.outcome.kind).toBe('stop')
    } finally {
      resolve()
    }
    expect(await Promise.all(workers)).toEqual([undefined, undefined])
    expect(await store.due(evening)).not.toContain(owner)
    const { book } = await store.load(owner)
    expect(book.state.contacts).toEqual([])
    expect(book.facts.matters[0]!.done).toBe(false)
  })
})
