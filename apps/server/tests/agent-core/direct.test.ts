import { it, expect, vi } from 'vitest'
import { receive, wake } from '../../src/agent-core/durable'
import { review, settle } from '../../src/agent-core/review'
import { accept, fresh, memory, message, monday, evening, directRequest } from './direct'

const { owner } = message
const agree = async () => accept

it('写入前失败不返回承诺，重发只登记一次，不能篡改同编号原话', async () => {
  const store = memory()
  const failed = {
    ...store,
    save: async () => {
      throw new Error('写入失败')
    },
  }
  await expect(receive(failed, message, monday, agree)).rejects.toThrow('写入失败')
  expect((await store.load(owner)).book.receipts).toEqual([])
  expect(await store.due(evening)).toEqual([])
  const results = await Promise.all([
    receive(store, message, monday, agree),
    receive(store, message, monday, agree),
  ])
  expect(results[0]).toEqual(results[1])
  expect(results[0].reply).toMatch(/19:00.*20:30.*一次.*交了.*不查平台/)
  expect((await store.load(owner)).book.receipts).toHaveLength(1)
  await expect(receive(store, { ...message, text: '换个要求' }, monday, agree)).rejects.toThrow(
    '不一致',
  )
  expect(await wake(store, owner, evening - 1)).toBeUndefined()
  expect(await wake(store, owner, evening + 2)).toContain('做完了吗')
  expect(await wake(store, owner, evening + 3)).toBeUndefined()
})

it('按自报条件收回约定。不会把写完认作已交，不动来源或派生读取', async () => {
  const book = fresh()
  book.facts.grants = [
    { id: 'other', matterId: 'report', sources: ['platform'], reads: 1, until: evening + 300 },
  ]
  const store = memory(book)
  await receive(store, message, monday, agree)
  for (const status of ['finished', 'submitted']) {
    const result = await receive(
      store,
      { ...message, id: status, text: status === 'finished' ? '写完了还没交' : '已交' },
      monday + 2,
      async () => ({ date: false, item: 1, follow: { kind: 'report', status } }),
    )
    expect(result.outcome.kind).toBe(status === 'finished' ? 'none' : 'stop')
  }
  expect(await store.due(evening)).toEqual([])
  expect(await wake(store, owner, evening)).toBeUndefined()
  const saved = (await store.load(owner)).book
  expect(saved.facts.matters).toEqual(book.facts.matters)
  expect(saved.state.readings).toEqual([])
})

it('联系许可、原话证据、话题、时段、截止和模型格式不符均不登记', async () => {
  for (const variant of [
    'disabled',
    'missing',
    'time',
    'item',
    'due',
    'extra',
    'bad',
    'ambiguous',
  ]) {
    const data = fresh()
    if (variant === 'disabled') data.prefs.allowed = false
    if (variant === 'missing') data.prefs.periods = []
    if (variant === 'due') data.facts.matters[0]!.due = evening
    const store = memory(data)
    const decision =
      variant === 'time'
        ? { ...accept, follow: { ...accept.follow, timeQuote: '后天晚上' } }
        : variant === 'item'
          ? { ...accept, item: 2 }
          : variant === 'extra'
            ? { ...accept, read: true }
            : variant === 'bad'
              ? {}
              : variant === 'ambiguous'
                ? { ...accept, item: null }
                : accept
    const result = await receive(store, message, monday, async () => decision)
    expect(result.reply).not.toContain('已安排')
    expect(result.outcome.kind).not.toBe('add')
    expect(await store.due(evening)).toEqual([])
  }
})

it('已约定的事到点无需再请模型同意。计划中途改口、超过询问窗口不能补发', async () => {
  const store = memory()
  await receive(store, message, monday, agree)
  const { state, facts } = (await store.load(owner)).book
  const model = vi.fn(async () => null)
  const pending = await review(state, facts, evening, model)
  expect(model).not.toHaveBeenCalled()
  expect(pending?.state.pending?.scheduled).toBe('checkIn')
  expect(settle(pending!.state, facts, evening, new Map()).message).toContain('做完')
  await receive(store, { ...message, id: 'stop', text: '先别问了' }, evening, async () => ({
    date: false,
    follow: { kind: 'cancel' },
    item: 1,
  }))
  expect(
    settle(pending!.state, (await store.load(owner)).book.facts, evening, new Map()).message,
  ).toBeUndefined()
  expect(settle(pending!.state, facts, evening + 90, new Map()).message).toBeUndefined()
})

it('到点再次核对授权、截止、安静时段和完成证据，停机过久不补发', async () => {
  for (const variant of ['quiet', 'revoked', 'done', 'early', 'missed']) {
    const store = memory()
    await receive(store, message, monday, agree)
    const { book, revision } = await store.load(owner)
    if (variant === 'quiet') book.facts.quietUntil = evening + 10
    if (variant === 'revoked') book.prefs.allowed = false
    if (variant === 'done') book.facts.matters[0]!.done = true
    if (variant === 'early') book.facts.matters[0]!.due = evening
    book.facts.version++
    await store.save(owner, revision, book)
    expect(await wake(store, owner, variant === 'missed' ? evening + 91 : evening)).toBeUndefined()
    if (variant === 'quiet') expect(await wake(store, owner, evening + 10)).toContain('做完')
    expect(await store.due(evening + 100)).toEqual([])
  }
})

it('提问日期只用已有证据，能看到应交、关闭和考核时间', async () => {
  const store = memory()
  const result = await receive(store, { ...message, text: '到底哪天应交？' }, monday, async () => ({
    date: true,
    follow: { kind: 'none' },
    item: 1,
  }))
  expect(result.reply).toMatch(/应交时间为.*18 09:00.*入口.*19 22:00.*考核.*17 12:00.*没有查新/)
  expect(await store.due(evening)).toEqual([])
})

it('实测只有十四次语义判断，不能把没有动作一律算对', async () => {
  const ask = vi.fn(async () => ({ date: false, item: null, follow: { kind: 'none' } }))
  const rows = vi.fn()
  await directRequest(ask, rows)
  expect(ask).toHaveBeenCalledTimes(14)
  expect(rows.mock.calls.filter(([r]) => r.match)).toHaveLength(3)
})

it('同一句问截止又想稍后跟进，后半句缺时段、权限或格式错误仍然回答日期', async () => {
  for (const variant of ['ok', 'time', 'denied', 'bad']) {
    const data = fresh()
    data.prefs.allowed = variant !== 'denied'
    const store = memory(data)
    const follow =
      variant === 'bad'
        ? {}
        : variant === 'time'
          ? { ...accept.follow, timeQuote: null }
          : accept.follow
    const text = '到底哪天应交？' + (variant === 'time' ? '以后再问我一次。' : message.text)
    const r = await receive(store, { ...message, text }, monday, async () => ({
      ...accept,
      date: true,
      follow,
    }))
    expect(r.reply).toMatch(/^按已有记录.*18 09:00.*没有查新。\n/)
    expect(r.reply.includes('已安排')).toBe(variant === 'ok')
    expect(await store.due(evening)).toEqual(variant === 'ok' ? [owner] : [])
  }
})

it('缺少当前话题不能猜对象，不能靠模型给出的偏移篡改原话时间', async () => {
  const store = memory()
  const { focus: _, ...input } = message
  const r = await receive(store, input, monday, agree)
  expect(r.outcome.kind).toBe('clarify')
  const wrong = await receive(store, { ...message, id: 'wrong' }, monday, async () => ({
    ...accept,
    follow: { ...accept.follow, day: 2 },
  }))
  expect(wrong.outcome.kind).toBe('invalid')
  expect(await store.due(evening)).toEqual([])
})
