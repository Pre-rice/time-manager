import { expect, it } from 'vitest'
import { receiveLegacy as receive, wake } from '../../src/agent-core/durable'
import { remainingWork } from '../../src/agent-core/availability'
import { memory, monday, evening } from './direct'
import { scene, tape, request, stalled } from './independent'
import { saved } from './recovery'

const text = '明晚问一下我票买好了没'
const ticket = { ...tape, text }
const agree =
  (quote: string, stop = 'none') =>
  async () => ({ ...request, follow: { ...request.follow, questionQuote: quote, stop } })
function setup() {
  const b = scene()
  b.facts.matters.find((m) => m.id === tape.focus)!.title = '返乡车票'
  return memory(b)
}
it('跨事项、重启仍按本人交代问买票，回执能核对指向', async () => {
  const store = setup()
  await stalled(store)
  const r = await receive(store, ticket, monday + 2, agree('票买好了没'))
  expect(r.reply).toContain('票买好了没')
  expect(r.reply).toContain('返乡车票')
  expect(r.reply).not.toContain('平台')
  const restart = memory(JSON.parse(JSON.stringify(await saved(store))))
  expect(await wake(restart, ticket.owner, evening)).toContain('「返乡车票」票买好了没？')
  expect(await wake(restart, ticket.owner, evening + 1)).toBeUndefined()
})
it('上次只差时间，新交代不能沿用前一个问题', async () => {
  const store = setup()
  const first = { ...ticket, text: '改天问我行李带全了吗。', conversation: 'current' }
  await receive(store, first, monday, async () => ({
    ...request,
    follow: { ...request.follow, timeQuote: null, questionQuote: '行李带全了吗' },
  }))
  const next = { ...ticket, id: 'new', conversation: 'current' }
  const r = await receive(store, next, monday + 1, agree('票买好了没'))
  expect(r.reply).toContain('票买好了没')
  expect(await wake(store, ticket.owner, evening)).toContain('票买好了没')
})
it.each([null, '我票买好了没'])(
  '只有已确认的直接问句才按原话边界补全 %s',
  async (questionQuote) => {
    const store = setup()
    const model = async () => ({ ...request, follow: { ...request.follow, questionQuote } })
    const r = await receive(store, ticket, monday, model)
    expect(r.reply).toContain('“票买好了没？”')
    expect(await wake(store, ticket.owner, evening)).toBe('「返乡车票」票买好了没？')
  },
)
it('另一分句不会被原文边界补成提问，普通聊天不能触发登记', async () => {
  const store = setup()
  const r = await receive(
    store,
    { ...ticket, text: text + '，先别查。' },
    monday,
    async () => request,
  )
  expect(r.outcome).toMatchObject({ kind: 'add' })
  expect((await saved(store)).facts.checkIns![0]?.questionQuote).toBeUndefined()
  const other = setup()
  await receive(other, ticket, monday, async () => ({ ...request, follow: { kind: 'none' } }))
  expect(await wake(other, ticket.owner, evening)).toBeUndefined()
})
it('完整自报带补充说明时仍能回答原问题', async () => {
  const store = setup()
  await receive(store, ticket, monday, agree('票买好了没'))
  const evidence = '买好啦，明天出发。'
  const r = await receive(
    store,
    { ...ticket, text: evidence, id: 'reply' },
    monday + 1,
    async () => ({
      ...request,
      follow: { kind: 'report', answers: '票买好了没', status: 'finished', evidence },
    }),
  )
  expect(r.outcome.kind).toBe('answered')
  expect(await wake(store, ticket.owner, evening)).toBeUndefined()
})
it('模型估错进度类别时，按实际问题认领回答，不能因为类别相同就提前结束', async () => {
  for (const answers of ['票买好了没', '行李收好了吗', null]) {
    const store = setup()
    await receive(store, ticket, monday, async () => ({
      ...request,
      follow: { ...request.follow, topic: 'submitted', questionQuote: '票买好了没？' },
    }))
    const answered = answers === '票买好了没'
    const r = await receive(
      store,
      { ...ticket, id: 'reply', text: answered ? '票我买好了。' : '申请已经提交了。' },
      monday + 1,
      async (_, input) => {
        expect(JSON.parse(input).已有询问[0].现在问).toBe('票买好了没')
        return {
          ...request,
          follow: {
            kind: 'report',
            status: answered ? 'finished' : 'submitted',
            answers,
            evidence: answered ? '票我买好了' : '申请已经提交了',
          },
        }
      },
    )
    expect(r.outcome.kind).toBe(answered ? 'answered' : 'none')
    expect((await saved(store)).facts.progress ?? []).toEqual([])
    expect(r.reply).not.toMatch(/写完|提交状态/)
    expect(await wake(store, ticket.owner, evening)).toBe(
      answered ? undefined : '「返乡车票」票买好了没？',
    )
  }
})
it.each([undefined, '取了', '店员说他取了', '我还没拿到'])(
  '他人的进度不能替本人完成任务，证据为 %s',
  async (evidence) => {
    const b = scene()
    b.facts.matters.find((m) => m.id === tape.focus)!.title = '礼服取件'
    const store = memory(b)
    await receive(
      store,
      { ...ticket, text: '明晚来问我礼服取了没有。' },
      monday,
      agree('礼服取了没有'),
    )
    await receive(
      store,
      { ...ticket, id: 'reply', text: '店员说他取了，我还没拿到。' },
      monday + 1,
      async () => ({
        ...request,
        follow: { kind: 'report', status: 'finished', answers: null, evidence },
      }),
    )
    expect((await saved(store)).facts.progress ?? []).toEqual([])
    expect(await wake(store, ticket.owner, evening)).toBe('「礼服取件」礼服取了没有？')
  },
)
it('只回答了一步，不能抹掉其余工作量，也不必再问同一件事', async () => {
  const store = setup()
  await receive(store, ticket, monday, agree('票买好了没'))
  const r = await receive(
    store,
    { ...ticket, id: 'reply', text: '票买好了，行李还要收。' },
    monday + 1,
    async () => ({
      ...request,
      follow: { kind: 'report', status: null, answers: ['票买好了没'], evidence: '票买好了' },
    }),
  )
  expect(r.outcome).toMatchObject({ kind: 'answered', basis: null })
  expect((await saved(store)).facts.progress ?? []).toEqual([])
  expect(await wake(store, ticket.owner, evening)).toBeUndefined()
})
it.each([
  ['谱子印完了，还得合练。', '谱子印完了', false],
  ['谱子印好了，乐队排练已经结束了。', '乐队排练已经结束了', true],
] as const)('模型报做完时按自报对象核对排期 %s', async (reply, evidence, complete) => {
  const b = scene()
  const matter = b.facts.matters.find((m) => m.id === tape.focus)!
  matter.title = '乐队排练'
  matter.remaining = [{ id: 'practice', minutes: 90 }]
  const store = memory(b)
  const question = '谱子印好了没有'
  await receive(store, { ...ticket, text: '明晚你问我一句谱子印好了没有' }, monday, agree(question))
  const r = await receive(store, { ...ticket, text: reply, id: 'reply' }, monday + 1, async () => ({
    ...request,
    follow: { kind: 'report', answers: question, status: 'finished', evidence },
  }))
  expect(r.outcome.kind).toBe('answered')
  expect(remainingWork((await saved(store)).facts, matter)).toEqual(
    complete ? [] : matter.remaining,
  )
  expect(await wake(store, ticket.owner, evening)).toBeUndefined()
})
it('改问再改时间，新问句依据和原停止条件都能找回', async () => {
  const store = setup()
  const original = text + '，我说提交了就不用问。'
  await receive(store, { ...ticket, text: original }, monday, agree('票买好了没', 'submitted'))
  const revise = '改问我行李带全了吗，时间照旧。'
  const r = await receive(store, { ...ticket, text: revise, id: 'edit' }, monday + 1, async () => ({
    ...request,
    follow: {
      kind: 'retopic',
      topic: 'finished',
      quote: '改问我行李带全了吗',
      questionQuote: '行李带全了吗',
    },
  }))
  expect(r.reply).toContain('行李带全了吗')
  await receive(store, { ...ticket, text: '明早吧。', id: 'move' }, monday + 2, async () => ({
    ...request,
    follow: { kind: 'time', timeQuote: '明早' },
  }))
  const b = await saved(store)
  expect(b.facts.checkIns).toMatchObject([{ original, revised: revise, stop: 'submitted' }])
  expect(await wake(memory(b), ticket.owner, evening - 600)).toBe('「返乡车票」行李带全了吗？')
})
it('新问题不会因无关的进度自报消失，明确的停止条件仍单独生效', async () => {
  for (const stop of ['none', 'submitted']) {
    const store = setup()
    const original =
      stop === 'none' ? ticket : { ...ticket, text: text + '，之前我说提交了就别问。' }
    await receive(store, original, monday, agree('票买好了没', stop))
    const r = await receive(
      store,
      { ...ticket, id: 'other', text: '已经提交了。' },
      monday + 1,
      async () => ({
        date: false,
        scope: 'current',
        follow: { kind: 'report', status: 'submitted', evidence: '已经提交了' },
      }),
    )
    expect(r.outcome.kind).toBe(stop === 'none' ? 'none' : 'stop')
    expect((await saved(store)).facts.progress ?? []).toEqual([])
    expect(await wake(store, ticket.owner, evening)).toBe(
      stop === 'none' ? '「返乡车票」票买好了没？' : undefined,
    )
  }
})
it('只改时间时沿用本人问句，不能把另一个问题当成重复约定', async () => {
  const store = setup()
  await receive(store, ticket, monday, agree('票买好了没'))
  const edit = await receive(
    store,
    { ...ticket, id: 'new', text: '明晚问我行李带全了吗。' },
    monday + 1,
    agree('行李带全了吗'),
  )
  expect(edit.outcome.kind).toBe('clarify')
  const moved = await receive(
    store,
    { ...ticket, id: 'move', text: '改到明早吧。' },
    monday + 2,
    async () => ({ date: false, scope: 'current', follow: { kind: 'time', timeQuote: '明早' } }),
  )
  expect(moved.outcome.kind).toBe('move')
  expect(await wake(store, ticket.owner, evening - 600)).toContain('票买好了没')
})
it.each([
  [text, '票买好了吗'],
  [text, '明晚问一下我票买好了没'],
  ['他跟我说“明晚问一下我票买好了没”', '票买好了没'],
  ['明晚问我票买好了没，票买好了没。', '票买好了没'],
  ['明晚问我票买好了没，顺便帮我买。', '票买好了没，顺便帮我买'],
])('不保存错引、截错范围、转述或拼接的问句 %s', async (text, quote) => {
  const store = setup()
  const result = await receive(store, { ...ticket, text }, monday, agree(quote))
  expect(result.outcome.kind).toBe('invalid')
  expect((await saved(store)).facts.checkIns).toEqual([])
})
it('重启读到不属于原话的问句不能发出', async () => {
  const store = setup()
  await receive(store, ticket, monday, agree('票买好了没'))
  const bad = await saved(store)
  bad.facts.checkIns![0]!.questionQuote = '把收件地址发给我'
  await expect(wake(memory(bad), ticket.owner, evening)).rejects.toThrow('询问约定')
})
