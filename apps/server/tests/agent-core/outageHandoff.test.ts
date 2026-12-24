import { expect, it, vi } from 'vitest'
import { receiveTogether, wake } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus, inboxSummary } from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { work, workAt } from '../../src/agent-core/worker'
import { evening, memory } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { mixed } from './sharedReading'

const start = evening + 1
const review = start + 5
const down = async () => {
  throw new ModelUnavailable('flash', 1)
}

async function outage(count: number) {
  const s = await setup()
  await wake(s, owner, evening)
  const ask = vi.fn(down)
  await receiveTogether(s, { ...say(mixed, 'report'), replyToCheckIn: 'ask' }, start, ask)
  if (count > 1)
    await receiveTogether(
      s,
      { ...say('今晚先别提毕业短片了。', 'pause'), focus: 'film' },
      start,
      ask,
    )
  for (let i = 2; i < count; i++)
    await receiveTogether(s, say('刚把海报改了一版。', 'chat' + i), start, ask)
  await move(s, start, [0, 2])
  const store = memory(JSON.parse(JSON.stringify(await saved(s))))
  const results = []
  for (let i = 0; i < 10; i++) {
    const next = workAt(await saved(store))
    if (next === null || next > review) return { store, results, calls: ask.mock.calls.length }
    const result = await work(store, owner, Math.max(start, next), ask)
    if (result) results.push(result)
  }
  throw Error('故障期间后台没有停下')
}

it.each([1, 2, 10, 20, 50])('%i 条未办消息，同一事项只报一次，原话和来源另查', async (n) => {
  const { store, results } = await outage(n)
  const before = await store.load(owner)
  const summary = await inboxSummary(store, owner, review)
  expect(summary.count).toBe(n)
  expect(summary.items.map((s) => s.matterId)).toEqual([ids[0], ids[2], ids[1]])
  expect(summary.items.map((s) => s.dueNow)).toEqual([true, true, false])
  expect(summary.items.map((s) => s.changed)).toEqual([true, true, false])
  expect(summary.items.every((s) => s.canKeep === (n === 1))).toBe(true)
  expect(summary.items.every((s) => s.canChange && s.messages === n)).toBe(true)
  expect(summary.text.match(/12-16 22:00/g)).toHaveLength(2)
  expect(summary.text.match(/古建调研/g)).toHaveLength(1)
  expect(summary.text).toContain('判断服务暂时不可用')
  expect(summary.text).toContain('暂缓')
  expect(summary.text.length).toBeLessThan(220)
  expect(JSON.stringify(summary)).not.toMatch(/写完了|刚把海报|今晚先别提|eLearning|原定/)
  expect(results).toEqual([{ kind: 'blocked', owner, id: 'report', text: summary.text }])
  const details = await inboxStatus(store, owner, review)
  expect(details.blockedReminders).toHaveLength(3)
  for (const r of details.blockedReminders) {
    expect(r.messages.map((m) => m.text)).toEqual(before.book.inbox.map((e) => e.turn.text))
    expect(r.evidence.source).toBe('eLearning')
    expect(r.keep).toBeUndefined()
  }
  expect(await store.load(owner)).toEqual(before)
  expect(before.book.state.contacts).toHaveLength(1)
})

it('从受阻事项里只重定动物学。先前的撤回仍待处理，后来一句也能重新挡住联系', async () => {
  const { store } = await outage(10)
  const form = (await inboxStatus(store, owner, review)).reminders!
  const choice = [{ matterId: ids[2]!, decision: '继续' as const }]
  expect(
    await changeReminders(
      store,
      owner,
      { ...form, messages: form.messages.slice(1) },
      choice,
      review,
    ),
  ).toBe(false)
  expect(await changeReminders(store, owner, form, choice, review)).toBe(true)
  const summary = await inboxSummary(store, owner, review)
  expect(summary.items.map((s) => s.matterId)).toEqual([ids[0], ids[1]])
  expect(summary.text).not.toContain('动物学')
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  expect(await wake(store, owner, review)).toContain('动物学')
  expect(await wake(store, owner, review + 1)).toBeUndefined()
  await receiveTogether(restarted, say('动物学也别提醒了。', 'last'), review, down)
  expect(await wake(restarted, owner, review)).toBeUndefined()
  expect(
    (await inboxSummary(restarted, owner, review)).items.find((s) => s.matterId === ids[2])
      ?.messages,
  ).toBe(1)
  expect((await saved(restarted)).inbox).toHaveLength(11)
})
