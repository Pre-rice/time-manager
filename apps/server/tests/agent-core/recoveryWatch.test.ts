import { afterEach, expect, it, vi } from 'vitest'
import { startWorker } from '../../src/agent-core/continuous'
import { receiveTogether, wake } from '../../src/agent-core/durable'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { tomorrow } from './conditions'
import { evening, memory } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { answer, mixed } from './sharedReading'
import { at } from './week'

afterEach(() => vi.useRealTimers())

const start = evening + 1
const clock = () => Math.floor(Date.now() / 60000)

async function replay(delay: number, monitor: boolean, anotherSlot = false) {
  const original = await setup()
  if (anotherSlot) {
    const { book, revision } = await original.load(owner)
    book.facts.windows.push({ start: tomorrow + 75, end: tomorrow + 135 })
    book.facts.version++
    expect(await original.save(owner, revision, book)).toBe(true)
  }
  await wake(original, owner, evening)
  vi.useFakeTimers({ now: start * 60000, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const restored = start + delay
  const failed = vi.fn()
  const faults: number[] = []
  const ask = vi.fn(async (system: string, input: string) => {
    if (clock() < restored) {
      faults.push(clock() - start)
      throw new ModelUnavailable('flash', 1)
    }
    return answer(system, input)
  })
  await receiveTogether(original, { ...say(mixed, 'report'), replyToCheckIn: 'ask' }, start, ask)
  await receiveTogether(
    original,
    { ...say('今晚先别提毕业短片了。', 'pause'), focus: 'film' },
    start,
    ask,
  )
  await move(original, start, [0, 2])
  const store = memory(JSON.parse(JSON.stringify(await saved(original))))
  const status = vi.fn(async () =>
    clock() >= restored ? { owner, service: 'flash', epoch: 1, at: restored } : null,
  )
  const sent: string[] = []
  const worker = startWorker(store, {
    timeoutMs: 30000,
    concurrency: 1,
    services: () => ({ ask }),
    ...(monitor && { status }),
    result: (r) => {
      if (r.kind === 'contact') sent.push(r.text)
    },
    failed,
    scanFailed: failed,
  })
  try {
    const end = anotherSlot ? tomorrow + 76 : tomorrow + 30
    const until = Number.isFinite(delay) ? Math.max(end, restored + 1) : end
    await vi.advanceTimersByTimeAsync((until - start) * 60000)
  } finally {
    await worker.stop()
  }
  expect(failed.mock.calls).toEqual([])
  const b = await saved(store)
  const contacts = b.state.contacts
  expect(sent).toEqual(contacts.slice(1).map((c) => c.text))
  expect(b.state.readings).toEqual([])
  expect(sent.join('')).not.toContain('古建调研')
  return {
    b,
    times: contacts.map((c) => c.at),
    calls: ask.mock.calls.length,
    faults,
    checks: status.mock.calls.length,
  }
}

it.each([5, 6, 300])(
  '没有监测端，断服 %i 分钟后恢复，保留原有两次定时尝试的边界',
  async (delay) => {
    const { b, times, calls, faults, checks } = await replay(delay, false)
    expect(checks).toBe(0)
    expect(times).toEqual(delay === 5 ? [evening, start + 5, tomorrow] : [evening])
    expect(b.inbox.map((e) => e.turn.id)).toEqual(delay === 5 ? [] : ['report', 'pause'])
    expect(calls).toBe(delay === 5 ? 8 : 4)
    expect(faults).toEqual(delay === 5 ? [0, 0, 1] : [0, 0, 1, 5])
  },
)

it.each([2, 5, 6, 10, 60, 300])(
  '断服 %i 分钟，无人重发，后台按恢复时间补报且不扩大昨晚的暂停',
  async (delay) => {
    const { b, times, calls, faults, checks } = await replay(delay, true)
    expect(times).toEqual([evening, start + delay, tomorrow])
    expect(b.state.contacts.map((c) => c.subjects.map((s) => s.id))).toEqual([
      [ids[1]],
      [ids[2]],
      ['film'],
    ])
    expect(b.state.contacts[1]?.text).toContain('12-16 22:00')
    expect(b.facts.progress).toMatchObject([{ matterId: ids[1], status: 'finished' }])
    expect(b.facts.stoppedSubmissions).toEqual([{ matterId: ids[0], turn: 'report' }])
    expect(b.inbox).toEqual([])
    expect(b.receipts.map((r) => r.turn.id)).toEqual(['ask', 'report', 'pause'])
    if (start + delay >= at(3, 0)) {
      expect(b.facts.timings ?? []).toEqual([])
      expect(b.receipts.at(-1)?.outcome.kind).toBe('clarify')
    } else expect(b.facts.timings).toMatchObject([{ goal: 'film', until: at(3, 0) }])
    expect(faults).toEqual(delay <= 5 ? [0, 0, 1] : [0, 0, 1, 5])
    expect(calls).toBe(faults.length + 5)
    expect(checks).toBeLessThanOrEqual(delay + 1)
  },
)

it('持续断服，状态查询不消耗判断额度，也不放开尚未核对的撤回', async () => {
  const { b, times, calls, faults, checks } = await replay(Infinity, true)
  expect(times).toEqual([evening])
  expect(calls).toBe(4)
  expect(faults).toEqual([0, 0, 1, 5])
  expect(b.inbox.map((e) => e.turn.id)).toEqual(['report', 'pause'])
  expect(checks).toBeLessThanOrEqual(tomorrow + 31 - start)
})

it.each([0, 10])(
  '在次日晚空档开始后 %i 分钟恢复，先补报改期，灵活邀请留给下一个空档',
  async (offset) => {
    const restored = tomorrow + offset
    const { b, times, calls } = await replay(restored - start, true, true)
    expect(times).toEqual([evening, restored, tomorrow + 75])
    expect(b.state.contacts[1]?.alert).toBeTruthy()
    expect(b.state.contacts[2]?.invitation).toBeTruthy()
    expect(b.state.invitationAttempts?.map((a) => a.at)).toEqual([tomorrow + 75])
    expect(calls).toBe(9)
  },
)

it.each([-1, 0, 1])('在应交时刻前后 %i 分钟恢复，错过应交时间不再补发改期', async (offset) => {
  const restored = at(3, 22) + offset
  const { b, times, calls } = await replay(restored - start, true)
  expect(times).toEqual(offset < 0 ? [evening, restored] : [evening])
  expect(b.inbox).toEqual([])
  expect(calls).toBe(8)
})
