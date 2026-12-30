import { it, expect, vi } from 'vitest'
import { receiveLegacy as receive, resume, wake } from '../../src/agent-core/durable'
import { review, settle } from '../../src/agent-core/review'
import { accept, fresh, memory, message, monday, evening, directRequest } from './direct'

const { owner } = message
const agree = async () => accept

it('判断返回前关闭主动联系，不能先承诺再被调度清掉', async () => {
  const store = memory()
  const r = await receive(store, message, monday, async () => {
    const { book, revision } = await store.load(owner)
    book.prefs.allowed = false
    await store.save(owner, revision, book)
    return accept
  })
  expect(r.outcome.kind).toBe('denied')
  expect(r.reply).toContain('没有开启主动联系')
  expect(await store.due(evening)).toEqual([])
})

it.each([false, true])(
  '重申原约定和自报进度都只承诺仍能兑现的询问，写回时过期 %s',
  async (expired) => {
    for (const report of [false, true]) {
      const store = memory()
      const plan = { ...accept, follow: { ...accept.follow, topic: 'submitted' } }
      const turn = { ...message, text: '明晚问我一次交了没，我说交了就别问。' }
      await receive(store, turn, monday, async () => plan)
      let minute = monday + 1
      const receipt = await receive(
        store,
        { ...turn, id: 'again', text: report ? '期末论文写完了。' : turn.text },
        minute,
        async () => {
          minute = evening + (expired ? 90 : 89)
          return report
            ? { scope: 'current', date: false, follow: { kind: 'report', status: 'finished' } }
            : plan
        },
        () => minute,
      )
      expect(receipt.reply).toContain(expired ? '已不能照办' : '原约定问')
      if (report)
        expect((await store.load(owner)).book.facts.progress).toMatchObject([
          { status: 'finished', at: monday + 1 },
        ])
      const contact = await wake(store, owner, minute)
      expect(!!contact).toBe(!expired)
    }
  },
)

it('明确钟点不能被放宽到整个晚上，说明限制，不重复问用户几点', async () => {
  for (const timeQuote of ['明晚八点整', '明晚']) {
    const store = memory()
    const result = await receive(
      store,
      { ...message, text: '明晚八点整来问我交没交。' },
      monday,
      async () => ({ ...accept, follow: { ...accept.follow, timeQuote } }),
    )
    expect(result.outcome.kind).toBe('clarify')
    expect(result.reply).toContain('没法保证准点')
    expect(await store.due(evening)).toEqual([])
  }
})

it('交代和撤回连着到达，按收件先后恢复，中间不发问。跨日恢复不顺延明晚', async () => {
  for (const now of [evening - 1, evening + 90]) {
    const store = memory()
    await expect(
      receive(store, message, monday, async () => {
        throw new Error('判断中断')
      }),
    ).rejects.toThrow('判断中断')
    await expect(
      receive(store, { ...message, id: 'withdraw', text: '不用问了' }, monday + 1, agree),
    ).resolves.toMatchObject({ outcome: { kind: 'queued' } })
    const first = await resume(store, owner, now, agree)
    expect(first?.outcome.kind).toBe(now < evening ? 'add' : 'clarify')
    expect(await store.due(evening + 100)).toEqual([])
    const second = await resume(store, owner, now, async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'cancel' },
    }))
    expect(second?.outcome.kind).toBe(now < evening ? 'stop' : 'none')
    expect(await store.pending()).toEqual([])
    expect(await store.due(evening + 1440)).toEqual([])
  }
})

it('交代已收下，但最终保存失败时没有承诺或唤醒，恢复后才生效', async () => {
  const store = memory()
  const broken = {
    ...store,
    save: async (...args: Parameters<typeof store.save>) => {
      if (args[2].receipts.length) throw new Error('模拟写入失败')
      return store.save(...args)
    },
  }
  await expect(receive(broken, message, monday, agree)).rejects.toThrow('模拟写入失败')
  expect(await store.pending()).toEqual([owner])
  expect((await store.load(owner)).book.receipts).toEqual([])
  expect(await store.due(evening)).toEqual([])
  expect((await resume(store, owner, monday + 1, agree))?.reply).toContain('已安排')
  expect(await store.due(evening)).toEqual([owner])
})

it('收到撤回到理解完成之间，后台不能抢问，也不应暂停另一件事', async () => {
  const store = memory()
  await receive(store, message, monday, agree)
  await receive(
    store,
    { ...message, id: 'talk', focus: 'talk', text: '明晚问我一次进展' },
    monday,
    async () => ({
      ...accept,
      follow: { ...accept.follow, topic: 'progress', stop: 'none' },
    }),
  )
  const { state, facts } = (await store.load(owner)).book
  const queued = await review(state, facts, evening, async () => null)
  expect(queued?.state.pending?.action).toMatchObject({ kind: 'checkIn', matterId: 'report' })
  const cancel = { ...message, id: 'cancel', text: '不用再问了' }
  const result = await receive(store, cancel, evening, async () => {
    expect(
      settle(queued!.state, (await store.load(owner)).book.facts, evening, new Map()).result,
    ).toBe('本人消息尚待处理')
    expect(await wake(store, owner, evening)).toContain('演示')
    expect(await wake(store, owner, evening)).toBeUndefined()
    return { date: false, scope: 'current', follow: { kind: 'cancel' } }
  })
  expect(result.outcome.kind).toBe('stop')
  expect(await store.due(evening + 1)).toEqual([])
})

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
  await receive(
    store,
    { ...message, text: '明晚问我交了没，我说交了就不用问了。' },
    monday,
    async () => ({ ...accept, follow: { ...accept.follow, topic: 'submitted' } }),
  )
  for (const status of ['finished', 'submitted']) {
    const result = await receive(
      store,
      { ...message, id: status, text: status === 'finished' ? '写完了还没交' : '已交' },
      monday + 2,
      async () => ({ date: false, scope: 'current', follow: { kind: 'report', status } }),
    )
    expect(result.outcome.kind).toBe(status === 'finished' ? 'report' : 'stop')
    if (status === 'finished') expect(await store.due(evening)).toEqual([owner])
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
          ? { ...accept, scope: 'other' }
          : variant === 'extra'
            ? { ...accept, read: true }
            : variant === 'bad'
              ? {}
              : variant === 'ambiguous'
                ? { ...accept, scope: 'unclear' }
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
    scope: 'current',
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
    scope: 'current',
  }))
  expect(result.reply).toMatch(/应交时间为.*18 09:00.*入口.*19 22:00.*考核.*17 12:00.*没有查新/)
  expect(await store.due(evening)).toEqual([])
})

it('实测只有十四次语义判断，不能把没有动作一律算对', async () => {
  const ask = vi.fn(async () => ({ date: false, scope: 'unclear', follow: { kind: 'none' } }))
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
