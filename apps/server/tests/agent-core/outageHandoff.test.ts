import { expect, it, vi } from 'vitest'
import { receiveTogether, resume, resumeContacts, wake } from '../../src/agent-core/durable'
import {
  changeReminders,
  inboxStatus,
  inboxSummary,
  reviewSubmissions,
} from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { evening, memory } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { answer, mixed } from './sharedReading'

const start = evening + 1
const review = start + 5
const down = async () => {
  throw new ModelUnavailable('flash', 1)
}

async function outage(count: number, until?: number) {
  const s = await setup()
  await wake(s, owner, evening)
  const ask = Object.assign(
    vi.fn(async () => {
      throw new ModelUnavailable('flash', 1, until)
    }),
    { service: 'flash' },
  )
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
  const { store, results, calls } = await outage(n)
  expect(calls).toBe(n + 2)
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
  const details = await inboxStatus(store, owner, review)
  expect(results).toEqual([
    {
      kind: 'blocked',
      owner,
      id: 'report',
      text: n === 1 ? details.pending[0]!.issue : summary.text,
    },
  ])
  expect(details.blockedReminders).toHaveLength(3)
  for (const r of details.blockedReminders) {
    expect(r.messages.map((m) => m.text)).toEqual(before.book.inbox.map((e) => e.turn.text))
    expect(r.evidence.source).toBe('eLearning')
    expect(r.keep).toBeUndefined()
  }
  expect(await store.load(owner)).toEqual(before)
  expect(before.book.state.contacts).toHaveLength(1)
})

it.each([2, 10, 20, 50])(
  '明确停服期间收到 %i 条消息，原话都保存，只登记真正发出的请求',
  async (n) => {
    const { store, calls } = await outage(n, review + 20)
    expect(calls).toBe(1)
    const { inbox, retryMinutes } = await saved(store)
    expect(inbox).toHaveLength(n)
    expect(inbox.map((e) => e.requests ?? 0)).toEqual([1, ...Array(n - 1).fill(0)])
    expect(inbox.every((e) => e.outage?.epoch === 1 && !e.alerts)).toBe(true)
    expect(retryMinutes ?? []).toEqual([])
    const summary = await inboxSummary(store, owner, review)
    expect(summary.items.map((s) => s.messages)).toEqual([n, n, n])
    expect(summary.text).toContain('19:26')
    expect((await saved(store)).state.contacts).toHaveLength(1)
  },
)

it.each([true, false])('重启、重发和补核不探测，提前确认恢复 %s，按原顺序履约', async (early) => {
  const { store } = await outage(2, review + 20)
  const ask = Object.assign(vi.fn(answer), { service: 'flash' })
  await resume(store, owner, review, ask)
  await resumeContacts(store, owner, review, ask)
  expect(ask).not.toHaveBeenCalled()
  if (early) expect(await serviceReady(store, owner, 'flash', 1, review)).toBe(true)
  const now = early ? review : review + 20
  for (let i = 0; i < 10; i++) await work(store, owner, now, ask)
  const b = await saved(store)
  expect(b.inbox).toEqual([])
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['ask', 'report', 'pause'])
  expect(b.state.contacts.map((c) => c.subjects[0]?.id)).toEqual([ids[1], ids[2]])
  expect(b.state.contacts.at(-1)?.at).toBe(now)
  expect(b.facts.stoppedSubmissions).toEqual([{ matterId: ids[0], turn: 'report' }])
})

it('判断服务恢复通知晚于消息入库，但核验时间早于消息，不能提前办理尚未收到的原话', async () => {
  const { store } = await outage(2, review + 20)
  const ask = Object.assign(vi.fn(down), { service: 'flash' })
  await receiveTogether(store, say('新的原话。', 'late'), review, ask)
  expect(ask).not.toHaveBeenCalled()
  expect(await serviceReady(store, owner, 'flash', 1, review, start + 1)).toBe(true)
  const status = await inboxStatus(store, owner, review)
  expect(status.pending.at(-1)?.recovery).toMatchObject({ kind: 'scheduled', at: review })
  expect(status.summary.text).not.toContain('暂停请求')
})

it('没有恢复监测，停服期限一到仍尝试原有收件，不能把到期当作已核实', async () => {
  const until = review + 1
  const { store } = await outage(2, until)
  const ask = Object.assign(vi.fn(down), { service: 'flash' })
  await work(store, owner, until - 1, ask)
  expect(ask).not.toHaveBeenCalled()
  await work(store, owner, until, ask)
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await saved(store)).modelReady).toBeUndefined()
  expect((await saved(store)).state.contacts).toHaveLength(1)
  expect(workAt(await saved(store))).toBe(until + 4)
})

it.each(['另一个服务', undefined])('停服不连坐其他服务和不明来源 %s', async (service) => {
  const { store } = await outage(2, review + 1)
  const ask = Object.assign(
    vi.fn(async () => null),
    service ? { service } : {},
  )
  await receiveTogether(store, say('动物学也不用提醒了。', 'last'), review, ask)
  expect(ask).toHaveBeenCalled()
  expect((await saved(store)).inbox.at(-1)?.outage).toBeUndefined()
})

it('长时间断服时本人查作业，只把提前的两份列到前面，不重复或披露排队的原话', async () => {
  const { store } = await outage(10)
  const before = await store.load(owner)
  const view = await reviewSubmissions(store, owner, review)
  expect(view.heldReminders.map((r) => r.matterId)).toEqual([ids[0], ids[2], ids[1]])
  expect(view.text.match(/消息待处理，提醒暂缓/g)).toHaveLength(2)
  expect(view.text.match(/12-16 22:00/g)).toHaveLength(2)
  expect(view.text).not.toMatch(/待你确认|写完了|刚把海报|今晚先别提/)
  expect(await store.load(owner)).toEqual(before)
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
  expect((await reviewSubmissions(store, owner, review)).text).not.toContain('动物学')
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
