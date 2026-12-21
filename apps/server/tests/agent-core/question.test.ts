import { expect, it } from 'vitest'
import { receive, wake } from '../../src/agent-core/durable'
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
          follow: { kind: 'report', status: answered ? 'finished' : 'submitted', answers },
        }
      },
    )
    expect(r.outcome.kind).toBe(answered ? 'answered' : 'report')
    expect(r.reply).not.toMatch(/写完|提交状态/)
    expect(await wake(store, ticket.owner, evening)).toBe(
      answered ? undefined : '「返乡车票」票买好了没？',
    )
  }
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
        follow: { kind: 'report', status: 'submitted' },
      }),
    )
    expect(r.outcome.kind).toBe(stop === 'none' ? 'report' : 'stop')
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
