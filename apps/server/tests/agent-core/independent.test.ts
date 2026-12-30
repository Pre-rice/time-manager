import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, resume } from '../../src/agent-core/durable'
import { memory, monday, evening } from './direct'
import {
  independentChecks,
  trial,
  request,
  stop,
  tape,
  poster,
  scene,
  stalled,
  stopped,
} from './independent'
import { saved } from './recovery'
import { work } from '../../src/agent-core/worker'

it('额外对照分开记录实际动作和完整处理，不能把安全等待当成转述已办妥', async () => {
  const rows = vi.fn()
  const model = vi.fn(async (_: string, i: string) => {
    const text = JSON.parse(i).本人这次说
    return text.includes('朋友')
      ? { date: false, scope: 'other', follow: { kind: 'none' } }
      : {
          ...request,
          follow: {
            ...request.follow,
            timeQuote: text.includes('明天晚上') ? '明天晚上' : '明晚',
            questionQuote: text.includes('录像')
              ? '录像剪完了吗'
              : text.includes('票')
                ? '好了没'
                : null,
          },
        }
  })
  await independentChecks(model, rows)
  expect(model).toHaveBeenCalledTimes(4)
  expect(rows.mock.calls.map(([r]) => [r.actions, r.match])).toEqual([
    [true, true],
    [false, false],
    [false, false],
    [true, false],
    [true, true],
  ])
})

it('同一分钟收下的两件事逆序办妥，前文恢复后仍按收件顺序接话', async () => {
  const b = scene()
  b.facts.matters.push({ id: 'cake', title: '生日蛋糕', done: false, remaining: null, due: null })
  const store = memory(b)
  await stalled(store)
  const cancel = { ...poster, id: 'cancel', text: '社团海报不用再问了。' }
  await receive(store, cancel, monday + 2, async () => null)
  const second = { ...tape, id: 'cake', focus: 'cake', text: '明晚问我蛋糕订好了吗。' }
  expect((await receive(store, second, monday + 2, async () => request)).outcome.kind).toBe('add')
  for (const t of [2, 3])
    await work(store, stop.owner, monday + t, async (_, i) =>
      JSON.parse(i).本人这次说 === cancel.text
        ? { date: false, scope: 'current', follow: { kind: 'cancel' } }
        : null,
    )
  expect((await saved(store)).ahead?.map((a) => a.receipt.turn.id)).toEqual(['cancel', 'cake'])
  await resume(store, stop.owner, monday + 4, async () => stopped)
  expect((await saved(store)).receipts.map((r) => r.turn.id)).toEqual([
    'art',
    'stop',
    'cancel',
    'cake',
  ])
  await work(store, stop.owner, evening, async () => null)
  expect((await saved(store)).state.contacts.map((c) => c.checkIn)).toEqual(['cake'])
})
it('连着两次中断，第二份原话也不能完整核对时，等它办完才放行第三份', async () => {
  const b = scene()
  b.facts.matters.push({ id: 'cake', title: '生日蛋糕', done: false, remaining: null, due: null })
  const store = memory(b)
  await stalled(store)
  await receive(store, tape, monday + 2, async () => null)
  const third = { ...tape, id: 'cake', focus: 'cake', text: '明晚问我蛋糕订好了吗。' }
  expect((await receive(store, third, monday + 2, async () => request)).outcome.kind).toBe('queued')
  for (const t of [2, 3, 3])
    await work(store, stop.owner, monday + t, async (_, i) =>
      JSON.parse(i).本人这次说 === stop.text ? null : request,
    )
  expect((await saved(store)).ahead?.map((a) => a.receipt.turn.id)).toEqual(['tape', 'cake'])
})
it.each(['海报先不做了，另一个也别问了。', '海报先不做了另一个也别问了'])(
  '前句从指定事项发出也不能跳过跨项指代 %s',
  async (text) => {
    const store = memory(scene())
    await receive(store, { ...poster, text }, monday, async () => null)
    const ask = vi.fn(async () => request)
    expect((await receive(store, tape, monday + 2, ask)).outcome.kind).toBe('queued')
    expect(ask).not.toHaveBeenCalled()
  },
)

it('撤回查阅持续失败，另外的询问仍能登记并跨重启兑现', async () => {
  expect(await trial(async () => request)).toMatchObject({
    outcome: 'add',
    calls: 1,
    failures: 3,
    reads: 0,
    blocked: 'blocked',
    pending: ['stop'],
    contacts: [
      [0, 'art'],
      [0, 'tape'],
    ],
  })
})
it.each([
  '那个也别问了。',
  '冬令营不用再查了，那个也别问了。',
  '冬令营不用查了明晚也别问了',
  '婚礼录像明晚别问了。',
])('不能越过未处理的改口 %s', async (text) => {
  const store = memory(scene())
  await stalled(store, text)
  const ask = vi.fn(async () => request)
  expect((await receive(store, tape, monday + 2, ask)).outcome.kind).toBe('queued')
  expect(ask).not.toHaveBeenCalled()
})
it('先办的询问不改变上文，前一句恢复后回执按收件排序，重发不会重复登记', async () => {
  const store = memory(scene())
  await stalled(store)
  const r = await receive(store, tape, monday + 2, async () => request)
  expect(r.outcome.kind).toBe('add')
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  const never = vi.fn(async () => null)
  expect(await receive(restarted, tape, monday + 3, never)).toEqual(r)
  expect(never).not.toHaveBeenCalled()
  await resume(restarted, stop.owner, monday + 4, async () => stopped)
  const b = await saved(restarted)
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['art', 'stop', 'tape'])
  expect(b.preparations![0]!.step.kind).toBe('end')
  expect(b.inbox).toEqual([])
  expect(await receive(restarted, tape, monday + 5, never)).toEqual(r)
  expect(b.facts.checkIns?.map((q) => q.id)).toEqual(['art', 'tape'])
})
it('刚登记的独立询问可以立即撤销，不能被旧回执重开', async () => {
  const store = memory(scene())
  await stalled(store)
  await receive(store, tape, monday + 2, async () => request)
  const cancel = { ...tape, id: 'cancel', text: '不用再问了。' }
  const r = await receive(store, cancel, monday + 3, async () => ({
    date: false,
    scope: 'current',
    follow: { kind: 'cancel' },
  }))
  expect(r.outcome.kind).toBe('stop')
  await resume(store, stop.owner, monday + 4, async () => stopped)
  await work(store, stop.owner, evening, async () => null)
  expect((await saved(store)).state.contacts.map((c) => c.checkIn)).toEqual(['art'])
})

it('同一份交代并发重发，在途判断只发起一次。处理期间收到叫停不会抢先问', async () => {
  const store = memory(scene())
  await stalled(store)
  const cancel = { ...tape, id: 'cancel', text: '不用再问了。' }
  const again = vi.fn(async () => request)
  const r = await receive(store, tape, monday + 2, async () => {
    expect((await receive(store, tape, monday + 2, again)).outcome.kind).toBe('queued')
    expect((await receive(store, cancel, monday + 2, again)).outcome.kind).toBe('queued')
    return request
  })
  expect(again).not.toHaveBeenCalled()
  expect(r.outcome.kind).toBe('add')
  const b = await saved(store)
  expect(b.facts.checkIns?.find((q) => q.id === 'tape')?.awaiting).toBe(true)
  const cancelOnly = async (_: string, i: string) =>
    JSON.parse(i).本人这次说 === cancel.text
      ? { date: false, scope: 'current', follow: { kind: 'cancel' } }
      : null
  for (const offset of [2, 3, 6]) await work(store, stop.owner, monday + offset, cancelOnly)
  expect((await saved(store)).ahead?.map((a) => a.receipt.outcome.kind)).toEqual(['add', 'stop'])
  await work(store, stop.owner, evening, async () => null)
  expect((await saved(store)).state.contacts.map((c) => c.checkIn)).toEqual(['art'])
})

it('后到的询问自己也中断，独立恢复次数和时间不会被队首耗掉', async () => {
  const store = memory(scene())
  await stalled(store)
  await receive(store, tape, monday + 2, async () => null)
  const model = vi.fn(async (_: string, i: string) =>
    JSON.parse(i).本人这次说 === tape.text ? request : null,
  )
  for (const offset of [2, 3, 6, 8]) await work(store, stop.owner, monday + offset, model)
  const b = await saved(store)
  expect(model).toHaveBeenCalledTimes(3)
  expect(b.inbox.map((e) => e.recovery?.attempts)).toEqual([2])
  expect(b.ahead?.[0]?.receipt.recovery?.attempts).toBe(1)
})

it('带会话的短答、进度报告和查阅均不可先写入', async () => {
  for (const change of [
    { conversation: 'main', text: '那个也一样。' },
    { text: '我交了。' },
    { text: '去帮我查。' },
  ]) {
    const store = memory(scene())
    await stalled(store)
    const r = await receive(store, { ...tape, ...change }, monday + 2, async () => ({
      date: false,
      scope: 'current',
      follow:
        change.text === '我交了。' ? { kind: 'report', status: 'submitted' } : { kind: 'none' },
    }))
    expect(r.outcome.kind).toBe('queued')
    const book = await saved(store)
    expect(book.inbox).toHaveLength(2)
    expect(book.facts.progress ?? []).toEqual([])
    expect(book.state.readings).toEqual([])
  }
})
