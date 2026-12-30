import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, resume, resumeContacts } from '../../src/agent-core/durable'
import { requestLimit } from '../../src/agent-core/responsibilities'
import { inboxStatus } from '../../src/agent-core/handoff'
import { recoveryPlan, work, workAt } from '../../src/agent-core/worker'
import { accept, evening, memory, message, monday } from './direct'
import { owner } from './mixedWeek'
import { saved, twoCourses, earlier } from './recovery'
import { say } from './openConversation'
import { guide, project, readGuide, release } from './preparation'

it('后台重试耗尽时只更新本人原消息。并发不双发，重连可重建，恢复后清除', async () => {
  const store = memory()
  const failed = async () => null
  await receive(store, message, monday, failed)
  expect(await work(store, owner, monday + 1, failed)).toBeUndefined()
  const last = () => work(store, owner, monday + 5, failed)
  const results = (await Promise.all([last(), last()])).filter(Boolean)
  expect(results).toEqual([
    { kind: 'blocked', owner, id: message.id, text: expect.stringContaining('自动重试已停止') },
  ])
  expect(await last()).toBeUndefined()
  const b = await saved(store)
  expect(b.state.contacts).toEqual([])
  expect(b.receipts).toEqual([])
  const restarted = memory(JSON.parse(JSON.stringify(b)))
  expect((await inboxStatus(restarted, owner, monday + 6)).pending[0]?.issue).toBe(results[0]?.text)
  await resume(restarted, owner, monday + 7, async () => accept)
  expect((await inboxStatus(restarted, owner, monday + 7)).pending).toEqual([])
  expect(await work(restarted, owner, evening, failed)).toMatchObject({ kind: 'contact', owner })
})

it('同一份原话经收件、后台、单独补核、重启和竞争共享请求上限', async () => {
  let store = await twoCourses()
  const turn = say(earlier)
  const fail = vi.fn(async () => null)
  await receive(store, turn, monday, fail)
  for (let i = 0; i < 3 && (workAt(await saved(store)) ?? Infinity) <= monday + 1; i++)
    await work(store, owner, monday + 1, fail)
  await expect(
    resumeContacts(store, owner, monday + 2, async () => {
      throw Error('模拟断线')
    }),
  ).rejects.toThrow('断线')
  expect((await saved(store)).inbox[0]?.requests).toBe(3)
  store = memory(JSON.parse(JSON.stringify(await saved(store))))
  for (let i = 3; i < requestLimit - 1; i++) await resume(store, owner, monday + 3, fail)
  await Promise.all([
    resumeContacts(store, owner, monday + 4, fail),
    receive(store, turn, monday + 4, fail),
  ])
  const book = await saved(store)
  expect(recoveryPlan(book)?.kind).toBe('blocked')
  expect(book.inbox[0]?.requests).toBe(requestLimit)
  expect(book.inbox[0]?.alerts).toBeUndefined()
  expect(book.receipts).toHaveLength(0)
  await work(store, owner, monday + 6, fail)
  await resume(store, owner, monday + 7, fail)
  await resumeContacts(store, owner, monday + 8, fail)
  expect(fail).toHaveBeenCalledTimes(requestLimit - 1)
})

it('额度登记失败不能先发请求', async () => {
  const store = memory()
  const blocked = {
    ...store,
    save: async (...args: Parameters<typeof store.save>) => {
      if (args[2].inbox[0]?.requests) return false
      return store.save(...args)
    },
  }
  const ask = vi.fn(async () => accept)
  await expect(receive(blocked, message, monday, ask)).rejects.toThrow('登记判断次数')
  expect(ask).not.toHaveBeenCalled()
  expect((await resume(store, owner, monday + 1, ask))?.requests).toBe(1)
})

it.each([
  ['冬令营不用再查了。', true],
  ['冬令营不用再查了，明晚那个也别问了。', false],
  ['冬令营不用再查了，明晚也别问我海报了。', false],
  ['冬令营不用查了海报也不用问了。', false],
  ['冬令营不用查了明晚那个也别问了', false],
] as const)('判断中断时逐项保护未处理的改口 %s', async (text, shouldAsk) => {
  const b = project()
  const job = b.preparations![0]!
  job.scope = b.facts.grants[0]!
  job.confirmation = 'confirmed'
  job.next = release
  job.step = { kind: 'read', source: guide }
  b.facts.matters.push({ id: 'art', title: '社团海报', due: null, done: false, remaining: null })
  const store = memory(b)
  const plan = { owner, id: 'art', focus: 'art', text: '明晚问我一次海报做完了吗。' }
  const r = await receive(store, plan, monday, async () => ({
    ...accept,
    follow: { ...accept.follow, stop: 'none' },
  }))
  expect(r.outcome.kind).toBe('add')
  const fail = vi.fn(async () => null)
  const read = vi.fn(readGuide)
  const turn = { owner, id: 'stop', conversation: 'main', text }
  await receive(store, turn, monday + 1, fail)
  for (const at of [monday + 2, monday + 6, release, evening])
    await work(store, owner, at, fail, () => at, { readPublic: read })
  const book = await saved(store)
  expect(recoveryPlan(book)?.kind).toBe('blocked')
  expect(read).not.toHaveBeenCalled()
  expect(book.state.contacts.map((c) => c.checkIn)).toEqual(shouldAsk ? ['art'] : [])
})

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
