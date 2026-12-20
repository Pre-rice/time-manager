import { expect, it, vi } from 'vitest'
import { receive } from '../../src/agent-core/durable'
import { recoveryPlan, work, workAt } from '../../src/agent-core/worker'
import { accept, evening, memory, message, monday } from './direct'
import { owner } from './mixedWeek'
import { saved } from './recovery'

it('写下恢复次数后退出，重启不复用同一次机会，也不按扫描次数扣费', async () => {
  const store = memory()
  const fail = vi.fn(async () => null)
  await receive(store, message, monday, fail)
  expect(workAt(await saved(store))).toBe(monday + 1)
  await expect(
    work(store, owner, monday + 1, async () => {
      throw Error('模拟进程退出')
    }),
  ).rejects.toThrow('模拟进程退出')
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  for (const at of [1, 2, 4, 5, 6, 12, 60]) await work(restarted, owner, monday + at, fail)
  expect(fail).toHaveBeenCalledTimes(2)
  const book = await saved(restarted)
  expect(workAt(book)).toBeNull()
  expect(recoveryPlan(book)).toEqual({ kind: 'blocked', id: message.id, attempts: 2 })
  expect(book.receipts).toHaveLength(0)
  expect(book.inbox[0]?.turn).toEqual(message)
})

it('收件后无人再上线，按顺序兑现两句相反的交代，不补发已经取消的问题', async () => {
  const store = memory()
  await receive(store, message, monday, async () => null)
  const next = { ...message, id: 'cancel', text: '明晚不用再问了。' }
  expect((await receive(store, next, monday, async () => null)).outcome.kind).toBe('queued')
  const ask = vi.fn(async (_: string, i: string) =>
    JSON.parse(i).本人这次说 === message.text
      ? accept
      : { scope: 'current', date: false, follow: { kind: 'cancel' } },
  )
  for (let i = 0; i < 4; i++) await work(store, owner, monday + 1, ask)
  expect(ask).toHaveBeenCalledTimes(2)
  expect((await saved(store)).receipts.map((r) => r.turn.id)).toEqual(['first', 'cancel'])
  expect(await work(store, owner, evening, ask)).toBeUndefined()
  expect((await saved(store)).state.contacts).toEqual([])
})
