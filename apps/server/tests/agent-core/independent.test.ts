import { expect, it, vi } from 'vitest'
import {
  receiveLegacy as receive,
  receiveByResponsibility as byRole,
  resume,
  wake,
} from '../../src/agent-core/durable'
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

const unchanged = (quote: string) => ({ items: [{ id: 1, change: '没有改变', quote, name: null }] })
const readOnly = async (_: string, input: string) => {
  const data = JSON.parse(input)
  if (data.在办委托) return unchanged(data.本人这次说)
  return data.本人这次说.includes('不用再问')
    ? { date: false, scope: 'current', follow: { kind: 'cancel' } }
    : request
}

it.each([
  ['返乡车票', '明晚问一下我票买好了没', '票买好了没'],
  ['婚礼录像', tape.text, '录像剪完了吗'],
])('两套协议对照，前文未结也能跨重启按原话问一次%s', async (title, text, question) => {
  for (const first of [undefined, '社团海报不用再问了。', stop.text]) {
    for (const input of [receive, byRole]) {
      const b = scene()
      b.facts.matters.find((m) => m.id === tape.focus)!.title = title
      const store = memory(b)
      if (first) await input(store, { ...stop, text: first }, monday, async () => null)
      const ask = vi.fn(readOnly)
      const turn = { ...tape, text }
      const result = await input(store, turn, monday + 2, ask)
      expect(result.outcome.kind).toBe('add')
      const book = await saved(store)
      expect(book.inbox.map((e) => e.turn.text)).toEqual(first ? [first] : [])
      expect(book.preparations![0]!.step.kind).toBe('read')
      const restarted = memory(JSON.parse(JSON.stringify(book)))
      expect(await input(restarted, turn, monday + 3, ask)).toEqual(result)
      expect(ask).toHaveBeenCalledTimes(input === receive ? 1 : 2)
      expect(await wake(restarted, turn.owner, evening)).toBe('「' + title + '」' + question + '？')
      expect(await wake(restarted, turn.owner, evening + 1)).toBeUndefined()
    }
  }
})

it.each([
  [stop.text, '明晚问我一次录像剪完了吗，先别查了。'],
  [stop.text, '明晚问我一次录像剪完了吗，今天其他的都别提醒。'],
  [stop.text, '朋友说，明晚问我一次录像剪完了吗。'],
  ['那个也别问了。', tape.text],
  ['婚礼录像不用再问了。', tape.text],
])('前后句不能独立核对，保留整句，%s %s', async (first, text) => {
  const store = memory(scene())
  await byRole(store, { ...stop, text: first }, monday, async () => null)
  const ask = vi.fn(readOnly)
  expect((await byRole(store, { ...tape, text }, monday + 1, ask)).outcome.kind).toBe('queued')
  expect(ask).not.toHaveBeenCalled()
  expect((await saved(store)).inbox.map((e) => e.turn.text)).toEqual([first, text])
  expect(await wake(store, stop.owner, evening)).toBeUndefined()
})

it.each(['指向不明', '换版', '摘短', '编造停止条件'])(
  '提前判断期间%s，不能跳过整句核对',
  async (error) => {
    const store = memory(scene())
    await byRole(store, stop, monday, async () => null)
    const ask = vi.fn(async (_: string, input: string) => {
      if (JSON.parse(input).在办委托) {
        if (error === '指向不明') return { items: [{ id: 1, change: error, quote: tape.text }] }
        if (error === '换版') {
          const { book, revision } = await store.load(stop.owner)
          book.preparations![0]!.confirmation = 'new'
          expect(await store.save(stop.owner, revision, book)).toBe(true)
        }
        return unchanged(tape.text)
      }
      return {
        ...request,
        follow: {
          ...request.follow,
          ...(error === '摘短' && { questionQuote: '剪完了吗' }),
          ...(error === '编造停止条件' && { stop: 'submitted' }),
        },
      }
    })
    expect((await byRole(store, tape, monday + 1, ask)).outcome.kind).toBe('queued')
    expect(ask).toHaveBeenCalledTimes(error === '指向不明' ? 1 : 2)
    const book = await saved(store)
    expect(book.inbox.map((e) => e.turn.id)).toEqual(['stop', 'tape'])
    expect(book.facts.checkIns).toEqual([])
    expect(book.preparations![0]!.step.kind).toBe('read')
  },
)

it('停查和停问均中断，先办第三句，接续时仍按原顺序入账', async () => {
  const store = memory(scene())
  await byRole(store, poster, monday, readOnly)
  await byRole(store, stop, monday + 1, async () => null)
  const cancel = { ...poster, id: 'cancel', text: '社团海报不用再问了。' }
  expect((await byRole(store, cancel, monday + 2, async () => null)).outcome.kind).toBe('invalid')
  expect((await byRole(store, tape, monday + 2, readOnly)).outcome.kind).toBe('add')
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  for (const t of [2, 3])
    await work(restarted, stop.owner, monday + t, async (s, i) =>
      JSON.parse(i).本人这次说 === cancel.text ? readOnly(s, i) : null,
    )
  expect((await saved(restarted)).ahead?.map((a) => a.receipt.turn.id)).toEqual(['cancel', 'tape'])
  await resume(restarted, stop.owner, monday + 4, async (_, input) =>
    JSON.parse(input).核对分工
      ? {
          title: '冬令营',
          quote: stop.text,
          speaker: '本人',
          actor: '助理',
          who: '',
          verb: '不用再查了',
          time: '现在或以后',
          action: '退出',
        }
      : stopped,
  )
  const b = await saved(restarted)
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['art', 'stop', 'cancel', 'tape'])
  expect(b.preparations![0]!.step.kind).toBe('end')
  expect(await wake(restarted, stop.owner, evening)).toBe('「婚礼录像」录像剪完了吗？')
  expect(await wake(restarted, stop.owner, evening + 1)).toBeUndefined()
})
