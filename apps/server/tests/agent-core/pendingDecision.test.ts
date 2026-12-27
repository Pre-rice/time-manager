import { describe, expect, it, vi } from 'vitest'
import {
  receiveByResponsibility,
  receiveTogether,
  type Store,
  wake,
} from '../../src/agent-core/durable'
import { receiptFor } from '../../src/agent-core/delivery'
import { changeReminders, inboxStatus, takeOver } from '../../src/agent-core/handoff'
import {
  ModelUnavailable,
  rememberPause,
  suspendedService,
} from '../../src/agent-core/responsibilities'
import { runWorker } from '../../src/agent-core/scanner'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { tomorrow } from './conditions'
import { evening, memory } from './direct'
import { coverage, feed } from './evidence'
import { experiment, local } from './experiment'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { answer, mixed } from './sharedReading'
import { at } from './week'

const minute = evening + 1
const report = { ...say(mixed, 'report'), replyToCheckIn: 'ask' }
const pause = { ...say('今晚先别提毕业短片了。', 'pause'), focus: 'film' }
async function down(): Promise<never> {
  throw new ModelUnavailable('flash', 1)
}

async function choice(store: Store, now = minute) {
  const page = await inboxStatus(store, owner, now)
  return page.pending[0]?.choices.find((c) => c.kind === 'confirmStatement')
}

async function blocked(text = mixed) {
  const store = await setup()
  await wake(store, owner, evening)
  await receiveByResponsibility(store, { ...report, text }, minute, down)
  return store
}

it('只有明确回复才能把写完和另一门的停联交给本人一起确认', async () => {
  const store = await blocked()
  const item = (await choice(store))!
  expect(item).toMatchObject({
    matterId: ids[1],
    outcome: { kind: 'report', basis: 'finished' },
    stop: { matterId: ids[0] },
  })
  expect((await inboxStatus(store, owner, minute)).pending[0]!.remindersOnly).toBeUndefined()
  const before = await store.load(owner)
  const withoutStop = { ...item }
  delete withoutStop.stop
  expect(await takeOver(store, owner, withoutStop, minute)).toBe(false)
  for (const change of [
    { owner: 'someone' },
    { id: 'pause' },
    { label: '只标记已做完' },
    { outcome: { ...item.outcome, basis: 'submitted' as const } },
  ]) {
    expect(await takeOver(store, owner, { ...item, ...change }, minute)).toBe(false)
  }
  expect(await store.load(owner)).toEqual(before)
  const result = await Promise.all([
    takeOver(store, owner, item, minute),
    takeOver(store, owner, item, minute),
  ])
  expect(result.sort()).toEqual([false, true])
  const { book } = await store.load(owner)
  expect(book.facts.progress).toMatchObject([
    { matterId: ids[1], status: 'finished', turn: 'report' },
  ])
  expect(book.facts.stoppedSubmissions).toEqual([{ matterId: ids[0], turn: 'report' }])
  expect(book.receipts.at(-1)).toMatchObject({
    turn: report,
    confirmedAt: minute,
    outcome: { kind: 'report' },
    alerts: [{ decision: '停止', confirmedAt: minute }],
  })
})

it.each([
  '室友说“' + mixed + '”',
  mixed + '别的也不用催了。',
  '写完了吗？',
  '写完了，观鸟记录不用提醒我了。',
])('不能拿半句话或不明确的对象办完整句 %s', async (text) => {
  expect(await choice(await blocked(text))).toBeUndefined()
})

it.each(['换约', '进度对象改期', '本人后来选择继续'])('确认前%s，不能套用旧选择', async (mode) => {
  const store = await blocked()
  const prior = (await choice(store))!
  const now = minute + 1
  if (mode === '换约') await feed(store, { ...coverage, revision: 2, read: null }, now)
  else if (mode === '进度对象改期') await move(store, now, [1])
  else {
    const form = (await inboxStatus(store, owner, now)).reminders!
    expect(
      await changeReminders(store, owner, form, [{ matterId: ids[0]!, decision: '继续' }], now),
    ).toBe(true)
  }
  expect(await takeOver(store, owner, prior, now)).toBe(false)
  const next = await choice(store, now)
  if (mode === '本人后来选择继续') {
    expect(next?.stop).toBeUndefined()
    expect(next?.label).toContain('保留')
    expect(await takeOver(store, owner, next!, now)).toBe(true)
    const { book } = await store.load(owner)
    expect(book.facts.progress).toMatchObject([{ status: 'finished' }])
    expect(book.facts.stoppedSubmissions).toEqual([])
  } else expect(next).toBeUndefined()
})

it('原话的今天按收件日期核对，跨午夜不能把昨天的暂停套给今天', async () => {
  const store = await setup()
  await receiveByResponsibility(store, pause, minute, down)
  const item = (await choice(store))!
  expect(item).toMatchObject({
    matterId: 'film',
    outcome: { kind: 'timing', rule: { until: at(3, 0) } },
  })
  expect(await takeOver(store, owner, item, at(3, 0))).toBe(false)
  expect(await choice(store, at(3, 0))).toBeUndefined()
  expect((await store.load(owner)).book.facts.timings ?? []).toEqual([])
})

it.each(['等到期限', '提前恢复', '另一服务', '旧存档'])(
  '最后一句接手后，保留服务等待期限 %s',
  async (mode) => {
    const initial = await setup()
    const until = minute + 30
    const ask = Object.assign(
      vi.fn(async () => {
        throw new ModelUnavailable('flash', 2, until)
      }),
      { service: 'flash' },
    )
    await wake(initial, owner, evening)
    await receiveByResponsibility(initial, report, minute, ask)
    const { book } = await initial.load(owner)
    if (mode === '旧存档') delete book.modelPauses
    const current = memory(book)
    const item = (await choice(current))!
    expect(await takeOver(current, owner, item, minute)).toBe(true)
    const store = memory(JSON.parse(JSON.stringify((await current.load(owner)).book)))
    expect(await store.pending()).toEqual([])
    expect(await store.outages()).toEqual([])
    if (mode === '提前恢复') {
      expect(await serviceReady(store, owner, 'flash', 2, minute + 1)).toBe(true)
    }
    const service = mode === '另一服务' ? 'other' : 'flash'
    const next = Object.assign(vi.fn(answer), { service })
    await receiveByResponsibility(store, pause, minute + 1, next)
    expect(ask).toHaveBeenCalledOnce()
    if (mode === '提前恢复' || mode === '另一服务') {
      expect(next).toHaveBeenCalled()
      expect(await store.pending()).toEqual([])
    } else {
      expect(next).not.toHaveBeenCalled()
      const { pending } = await inboxStatus(store, owner, minute + 1)
      expect(pending[0]).toMatchObject({ suspended: until, requestsLeft: 12 })
      expect(await store.outages()).toEqual([{ owner, service: 'flash' }])
      const failed = vi.fn()
      const scan = (now: number) =>
        runWorker(store, {
          clock: () => now,
          next: async () => false,
          concurrency: 1,
          services: () => ({ ask: next }),
          result: vi.fn(),
          failed,
        })
      await scan(until - 1)
      expect(next).not.toHaveBeenCalled()
      expect(workAt((await store.load(owner)).book)).toBe(until)
      await scan(until)
      expect(next).toHaveBeenCalled()
      expect(await store.pending()).toEqual([])
      expect(failed).not.toHaveBeenCalled()
    }
  },
)

it('先单独保留一项，再确认进度，回执保留本人决定和原确认时间', async () => {
  const store = await blocked()
  const now = minute + 10
  for (let i = 0; i < 5; i++) {
    const next = workAt((await store.load(owner)).book)
    if (next === null || next > now) break
    await work(store, owner, next, down)
  }
  const keep = (await inboxStatus(store, owner, now)).pending[0]!.choices.find(
    (c) => c.kind === 'keepReminder',
  )!
  expect(await takeOver(store, owner, keep, now)).toBe(true)
  const item = (await choice(store, now + 1))!
  expect(item.stop).toBeUndefined()
  expect(await takeOver(store, owner, item, now + 1)).toBe(true)
  const { book } = await store.load(owner)
  expect(book.receipts.at(-1)).toMatchObject({
    alerts: [{ decision: '照旧', confirmedAt: now, matterId: ids[0] }],
    confirmedAt: now + 1,
  })
  expect(book.facts.stoppedSubmissions ?? []).toEqual([])
})

it('并发收到的同次故障不能缩短等待，下一次故障和其他服务分别计时', async () => {
  const { book } = await (await setup()).load(owner)
  const fault = { service: 'flash', epoch: 2, at: minute, retryAfter: minute + 20 }
  rememberPause(book, fault)
  rememberPause(book, { ...fault, service: 'other' })
  rememberPause(book, { ...fault, at: minute + 1, retryAfter: minute + 10 })
  expect(suspendedService(book, 'flash', minute + 15)?.retryAfter).toBe(minute + 20)
  rememberPause(book, { ...fault, epoch: 3, at: minute + 2, retryAfter: minute + 8 })
  rememberPause(book, fault)
  expect(suspendedService(book, 'flash', minute + 8)).toBeUndefined()
  expect(suspendedService(book, 'other', minute + 8)?.retryAfter).toBe(minute + 20)
  expect(book.modelPauses).toHaveLength(2)
})

it('本人确认的已交只记自报，不能把平台未交变为已交', async () => {
  const store = await blocked('已提交了。')
  const item = (await choice(store))!
  expect((await inboxStatus(store, owner, minute)).pending[0]!.remindersOnly).toBeUndefined()
  expect(item.outcome).toMatchObject({ kind: 'report', basis: 'submitted' })
  expect(await takeOver(store, owner, item, minute)).toBe(true)
  const row = (await inboxStatus(store, owner, minute)).submissions.find(
    (r) => r.matterId === ids[1],
  )
  expect(row).toMatchObject({ reported: { status: 'submitted' }, platform: '未提交' })
})

describe.skipIf(!local)('三天从真实调度到合成接收端', () => {
  it.each(['共用', '分工', '本人确认', '恢复', '确认后恢复'])(
    '%s，逐项核对改期、收件和邀请',
    async (mode) => {
      const { db, store } = await experiment()
      await db.seed((await (await setup()).load(owner)).book)
      const send = mode === '共用' ? receiveTogether : receiveByResponsibility
      let now = evening
      let online = false
      const clock = () => now
      const ask = vi.fn<typeof answer>((...args) => (online ? answer(...args) : down()))
      const failed = vi.fn()
      const result = vi.fn()
      async function advance(end: number) {
        for (let i = 0; i < 48; i++) {
          const next = workAt((await store.load(owner)).book)
          if (next === null || next > end) {
            now = end
            return
          }
          now = Math.max(next, now)
          await runWorker(store, {
            clock,
            next: async () => false,
            concurrency: 1,
            delivery: db.delivery(clock),
            services: () => ({ ask }),
            result,
            failed,
          })
        }
        throw Error('调度未前进')
      }
      await advance(minute)
      await send(store, report, now, ask)
      await send(store, pause, now, ask)
      await move(store, now, [0, 2])
      await advance(minute + 15)
      const status = await inboxStatus(store, owner, now)
      expect(
        status.pending.map((p) => p.submissions.map((m) => ids.indexOf(m.matterId) + 1)),
      ).toEqual(
        mode === '共用'
          ? [
              [1, 2, 3],
              [1, 2, 3],
            ]
          : [[1], []],
      )
      expect(status.pending[1]!.choices.some((c) => c.kind === 'confirmStatement')).toBe(false)
      expect(ask).toHaveBeenCalledTimes(4)
      if (mode.includes('确认')) {
        for (const turn of [report, pause]) {
          const item = (await choice(store, now))!
          expect(item.id).toBe(turn.id)
          expect(await takeOver(store, owner, item, now)).toBe(true)
        }
        expect(ask).toHaveBeenCalledTimes(4)
      }
      if (mode.includes('恢复')) {
        online = true
        expect(await serviceReady(store, owner, 'flash', 1, now)).toBe(mode === '恢复')
      }
      await advance(tomorrow + 30)
      const { book } = await store.load(owner)
      const log = await db.log(owner)
      const contacts = book.state.contacts
      const expected = [
        [ids[1], evening],
        ...(mode === '共用' ? [] : [[ids[2], minute]]),
        ...(online ? [['film', tomorrow]] : []),
      ]
      expect(contacts.map((c) => [c.subjects[0]!.id, c.at])).toEqual(expected)
      expect(log.outbox).toEqual({})
      expect(log.received).toEqual(
        Object.fromEntries(
          contacts.map((c, i) => [
            c.batch!,
            [
              receiptFor(
                { owner, batch: c.batch!, parts: [{ position: i + 1, text: c.text }] },
                c.at,
              ),
            ],
          ]),
        ),
      )
      expect(log.confirmed).toEqual(log.received)
      expect(result.mock.calls.some(([r]) => r.kind === 'contact')).toBe(false)
      if (mode === '共用' || mode === '分工') {
        expect(book.inbox.map((e) => e.turn.id)).toEqual(['report', 'pause'])
        expect(ask).toHaveBeenCalledTimes(4)
      } else {
        expect(book.inbox).toEqual([])
        expect(book.receipts.map((r) => [r.turn.id, r.outcome.kind])).toEqual([
          ['ask', 'add'],
          ['report', 'report'],
          ['pause', 'timing'],
        ])
        expect(book.facts.progress).toMatchObject([{ matterId: ids[1], status: 'finished' }])
        expect(book.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
        expect(book.facts.timings).toMatchObject([{ goal: 'film', until: at(3, 0) }])
        expect(ask).toHaveBeenCalledTimes(mode === '恢复' ? 9 : 5)
      }
      if (mode === '本人确认')
        expect(failed).toHaveBeenCalledExactlyOnceWith(owner, expect.any(ModelUnavailable))
      else expect(failed).not.toHaveBeenCalled()
    },
  )
})
