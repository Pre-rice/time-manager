import { expect, it, vi } from 'vitest'
import { confirmContact, openContacts, type ContactStore } from '../../src/agent-core/contactInbox'
import { receiveByResponsibility, wake, type Store } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { evening, memory, monday } from './direct'
import { blank, feed, sample } from './evidence'
import { owner } from './mixedWeek'
import { office, proof, readGuide } from './preparation'
import { nextNight, researched } from './projectReturn'
import { courses, ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { at } from './week'

const now = evening + 2

function history(store: Store): ContactStore {
  const seen: Record<string, number> = {}
  return {
    async load(id) {
      return { ...(await store.load(id)), seen: { ...seen } }
    },
    async mark(id, revision, batch, minute) {
      if ((await store.load(id)).revision !== revision) return
      return (seen[batch] ??= minute)
    },
  }
}

async function sent() {
  const store = await setup()
  await wake(store, owner, evening)
  await move(store, evening + 1, [0, 1, 2])
  await wake(store, owner, evening + 1)
  return store
}

it('同批三份分别提前关闭、停止、照旧，回看和已读不作废本人手里的更正表单', async () => {
  const store = await sent()
  const contacts = history(store)
  const old = (await openContacts(contacts, owner, now)).batches[0]!
  const lock = at(3, 17)
  const due = at(3, 22)
  const { courseId, assignmentId } = courses[0]!
  await feed(
    store,
    { ...sample, courseId, assignmentId, due, lock, checked: now, revision: 3 },
    now,
  )
  const settings = (await inboxStatus(store, owner, now)).reminders!
  const select = { matterId: ids[1]!, decision: '停止' } as const
  expect(await changeReminders(store, owner, settings, [select], now)).toBe(true)
  const form = (await inboxStatus(store, owner, now)).reminders!
  expect(await confirmContact(contacts, owner, old.reference, now)).toBeUndefined()
  const page = await openContacts(contacts, owner, now)
  expect(page.unconfirmed).toBe(2)
  const current = page.batches[0]!
  expect(current.parts).toMatchObject([
    {
      matterId: ids[0],
      due: lock,
      text: expect.stringContaining(
        '时限有变，上次记录的入口关闭时间为 2026-12-16 17:00，早于应交时间 2026-12-16 22:00',
      ),
    },
    { text: '「生态学 · 观鸟记录」提醒已停止。' },
    { matterId: ids[2], due, text: expect.stringContaining('动物学 · 观鸟记录') },
  ])
  expect(await confirmContact(contacts, owner, current.reference, now)).toBe(now)
  expect(await changeReminders(store, owner, form, [{ ...select, decision: '继续' }], now)).toBe(
    true,
  )
  const after = (await openContacts(contacts, owner, lock)).batches[0]!
  expect(after.seenAt).toBe(now)
  expect(after.parts).toMatchObject([
    { text: expect.stringContaining('时限已过') },
    { text: expect.stringContaining('原提醒已不适用') },
    { due },
  ])
})

it('已交、未能判断的撤回和过期，不再展示旧催促', async () => {
  const store = await sent()
  const contacts = history(store)
  const { courseId, assignmentId } = courses[0]!
  await feed(
    store,
    { ...sample, courseId, assignmentId, submitted: true, checked: now, revision: 3 },
    now,
  )
  const current = (await openContacts(contacts, owner, now)).batches[0]!
  expect(current.parts[0]!.text).toContain('已提交')
  expect((await openContacts(contacts, owner, at(3, 22))).batches[0]!.parts[1]!.text).toContain(
    '时限已过',
  )
  await receiveByResponsibility(
    store,
    { id: 'stop', owner, text: '都别再提醒了。' },
    now,
    async () => null,
  )
  const before = await store.load(owner)
  expect(before.book.inbox).toHaveLength(1)
  expect(await confirmContact(contacts, owner, current.reference, now)).toBeUndefined()
  const page = await openContacts(contacts, owner, now)
  expect(page.batches[0]!.parts[1]!.text).toContain('暂缓')
  expect(JSON.stringify(page)).not.toContain('查阅 eLearning 时')
  expect(await store.load(owner)).toEqual(before)
})

it.each(['撤权', '到期', '停止转达'])(
  '资料%s后，回看不再给出来源和原文，不触发查新',
  async (reason) => {
    const read = vi.fn(async (...args: Parameters<typeof readGuide>) => ({
      ...(await readGuide(...args)),
      validUntil: nextNight,
    }))
    const store = await researched(owner, read)
    const contacts = history(store)
    const old = (await openContacts(contacts, owner, monday + 7)).batches[0]!
    expect(old.parts[0]!.text).toContain(proof)
    read.mockClear()
    const { revision, book } = await store.load(owner)
    if (reason === '撤权') book.facts.grants = []
    if (reason === '停止转达') book.preparations![0]!.notify = false
    if (reason !== '到期') await store.save(owner, revision, book)
    const when = reason === '到期' ? nextNight : monday + 8
    expect(await confirmContact(contacts, owner, old.reference, when)).toBeUndefined()
    const page = await openContacts(contacts, owner, when)
    expect(page.batches[0]!.parts).toEqual([
      { delivery: { status: '未核实' }, kind: '资料转达', text: '这份资料已不可查看。' },
    ])
    expect(JSON.stringify(page)).not.toContain(office)
    expect(read).not.toHaveBeenCalled()
  },
)

it('同一分钟两批，缺编号的旧记录不混入；不接受错账号、错批次或改过的内容凭据', async () => {
  const book = blank()
  const old = { at: now, text: '旧内容', subjects: [] }
  book.state.contacts = [old, { ...old, batch: 'a' }, { ...old, batch: 'b' }]
  const contacts = history(memory(book))
  const page = await openContacts(contacts, owner, now)
  expect(page).toMatchObject({ untraceable: 1, unconfirmed: 2 })
  expect(page.batches.map((b) => b.reference.batch)).toEqual(['b', 'a'])
  const { reference } = page.batches[0]!
  for (const change of [{ owner: 'other' }, { batch: 'a' }, { view: 'x' }])
    expect(await confirmContact(contacts, owner, { ...reference, ...change }, now)).toBeUndefined()
  expect(await openContacts(contacts, owner, now)).toEqual(page)
  await expect(openContacts(contacts, 'other', now)).rejects.toThrow('账号不符')
  expect(await confirmContact(contacts, owner, reference, now)).toBe(now)
  expect((await openContacts(contacts, owner, now)).unconfirmed).toBe(1)
})
