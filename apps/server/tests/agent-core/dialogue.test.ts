import { expect, it } from 'vitest'
import { receiveLegacy as receive, resume, wake } from '../../src/agent-core/durable'
import { evening, memory, monday, accept } from './direct'
import { courses, dialogue, morning } from './dialogue'

const turn = (id: string, text: string) => ({ owner: 'student', conversation: 'main', id, text })
const date = { date: true, scope: 'current', follow: { kind: 'none' } }
const change = (timeQuote: string | null) => ({
  date: false,
  scope: 'current',
  follow: { kind: 'time', timeQuote },
})
const report = { date: false, scope: 'current', follow: { kind: 'report', status: 'finished' } }
const submission = { topic: 'submitted', stop: 'none' }

it('主动询问打断旧话题，不能把对论文的回答记在刚聊过的统计实验上', async () => {
  for (const quote of [false, true]) {
    const store = memory(courses())
    await receive(
      store,
      turn('1', '期末论文明晚问我写完没，交了就别问。'),
      monday,
      async () => accept,
    )
    await receive(
      store,
      turn('2', '统计实验后天早上问我写完没，交了就别问。'),
      monday + 1,
      async () => ({
        ...accept,
        follow: { ...accept.follow, timeQuote: '后天早上' },
      }),
    )
    await receive(store, turn('3', '统计实验哪天交？'), evening - 3, async () => date)
    const reply = { ...turn('4', '写完了'), replyToCheckIn: '1' }
    await expect(receive(store, reply, evening - 1, async () => report)).rejects.toThrow('无法核对')
    expect(await wake(store, 'student', evening)).toBe('「期末论文」做完了吗？')
    await expect(
      receive(store, { ...reply, conversation: 'other' }, evening + 1, async () => report),
    ).rejects.toThrow('无法核对')
    const r = await receive(
      store,
      quote ? reply : turn('4', '写完了'),
      evening + 1,
      async (_s, input) => {
        const context = JSON.parse(input)
        expect(context.当前事项).toBe(quote ? '期末论文' : null)
        expect(context.本人回复的询问).toBe(quote ? '「期末论文」做完了吗？' : undefined)
        return report
      },
    )
    expect(r.outcome.kind).toBe(quote ? 'report' : 'clarify')
    expect(await wake(store, 'student', morning)).toBe('「统计实验」做完了吗？')
  }
})

it('同一轮到点只联系一次，两项分别记账，可单独回复其中一项', async () => {
  const store = memory(courses())
  for (const title of ['期末论文', '统计实验'])
    await receive(
      store,
      turn(title, title + '明晚问我写完没，交了就别问。'),
      monday,
      async () => accept,
    )
  const results = await Promise.all([
    wake(store, 'student', evening),
    wake(store, 'student', evening),
  ])
  expect(results.filter(Boolean)).toEqual(['「期末论文」做完了吗？\n\n「统计实验」做完了吗？'])
  expect((await store.load('student')).book.state.contacts.map((c) => c.checkIn)).toEqual([
    '期末论文',
    '统计实验',
  ])
  const answer = { ...turn('3', '写完了'), replyToCheckIn: '统计实验' }
  const r = await receive(store, answer, evening + 1, async () => report)
  expect(r.matterId).toBe('lab')
  await expect(
    receive(store, { ...answer, replyToCheckIn: '期末论文' }, evening + 2, async () => report),
  ).rejects.toThrow('不一致')
  expect(await wake(store, 'student', evening + 3)).toBeUndefined()
})

it('点名论文的改口处理失败，实验仍按时问，论文等恢复后再判断', async () => {
  const store = memory(courses())
  for (const title of ['期末论文', '统计实验']) {
    await receive(
      store,
      turn(title, title + '明晚问我写完没，交了就别问。'),
      monday,
      async () => accept,
    )
  }
  const result = await receive(store, turn('3', '期末论文别问了'), evening - 1, async () => ({}))
  expect(result.outcome.kind).toBe('invalid')
  expect(await wake(store, 'student', evening)).toBe('「统计实验」做完了吗？')
  expect(await wake(store, 'student', evening + 1)).toBeUndefined()
  const recovered = await resume(store, 'student', evening + 2, async () => ({
    ...accept,
    follow: { kind: 'cancel' },
  }))
  expect(recovered?.outcome).toMatchObject({ kind: 'stop', id: '期末论文' })
  expect(await wake(store, 'student', evening + 3)).toBeUndefined()
})

it('模型只返回时间片段时保留原消息和上轮话题，恢复前后都不抢问', async () => {
  const store = memory(courses())
  await receive(store, turn('1', '期末论文哪天交？'), monday, async () => date)
  await receive(
    store,
    turn('2', '明晚来问我一次写完没，之前我说交了就不用问了。'),
    monday + 1,
    async () => accept,
  )
  const move = turn('3', '等等，改到后天早上吧。')
  const failure = await receive(store, move, monday + 2, async () => ({
    kind: 'time',
    timeQuote: '后天早上',
  }))
  expect(failure.outcome.kind).toBe('invalid')
  expect(failure.reply).toMatch(/需要重试.*\n.*暂停/)
  expect((await store.load('student')).book.receipts).toHaveLength(2)
  await expect(
    receive(store, turn('4', '我写完了，还没交。'), monday + 3, async () => report),
  ).resolves.toMatchObject({ outcome: { kind: 'queued' } })
  expect(await wake(store, 'student', evening)).toBeUndefined()
  const recovered = await resume(store, 'student', evening + 1, async (_system, input) => {
    expect(JSON.parse(input)).toMatchObject({ 当前事项: '期末论文', 本人这次说: move.text })
    return change('后天早上')
  })
  expect(recovered?.outcome).toMatchObject({ kind: 'move', question: { start: morning } })
  expect((await resume(store, 'student', evening + 2, async () => report))?.outcome.kind).toBe(
    'answered',
  )
  expect(await store.pending()).toEqual([])
  expect(await wake(store, 'student', morning)).toBeUndefined()
})

it('评测遇到结构损坏就停下该段，未运行的步骤不计为成功，也不追加调用', async () => {
  const rows: object[] = []
  let calls = 0
  await dialogue(
    async () => {
      calls++
      return {}
    },
    (row) => rows.push(row),
  )
  expect(calls).toBe(4)
  expect(rows).toMatchObject([3, 3, 3, 1].map((skipped) => ({ skipped, match: false })))
})

it('补时间可以复述原条件，不能夹带新条件、覆盖问题或扩权', async () => {
  for (const extra of [submission, { stop: 'finished' }, { topic: 'progress' }, { read: true }]) {
    const store = memory(courses())
    await receive(store, turn('1', '过阵子问我一次期末论文交没交。'), monday, async () => ({
      ...accept,
      follow: { kind: 'ask', timeQuote: null, ...submission },
    }))
    const result = await receive(store, turn('2', '明晚吧。'), monday + 1, async () => ({
      ...change('明晚'),
      follow: { ...change('明晚').follow, ...extra },
    }))
    if (extra === submission) {
      expect(result.outcome).toMatchObject({ kind: 'add', question: submission })
      expect(await wake(store, 'student', evening)).toBe('「期末论文」提交了吗？')
    } else {
      expect(result.outcome.kind).toBe('read' in extra ? 'invalid' : 'clarify')
      expect(await store.due(evening)).toEqual([])
    }
  }
})

it('改口后原时段过去，重新点名仍可约。已暂停时不能承诺照旧询问', async () => {
  const store = memory(courses())
  await receive(store, turn('1', '明晚问我一次期末论文交没交。'), monday, async () => ({
    ...accept,
    follow: { ...accept.follow, ...submission },
  }))
  await receive(store, turn('2', '换个时间吧'), monday + 1, async () => change(null))
  const update = await receive(store, turn('3', '写完了还没交'), monday + 2, async () => report)
  expect(update.reply).not.toContain('照原约定')
  expect(await wake(store, 'student', evening + 100)).toBeUndefined()
  const moved = await receive(
    store,
    turn('4', '期末论文的事改到明早问吧。'),
    evening + 101,
    async () => change('明早'),
  )
  expect(moved.outcome).toMatchObject({
    kind: 'move',
    question: { ...submission, id: '1', start: morning },
  })
  expect(await wake(store, 'student', morning)).toBe('「期末论文」提交了吗？')
})

it('以收件时刻区分改约和过期，判断中断、后来又收件都不改变结果', async () => {
  for (const late of [false, true]) {
    const store = memory(courses())
    await receive(
      store,
      turn('1', '期末论文明晚问我写完没，交了就别问。'),
      monday,
      async () => accept,
    )
    await expect(
      receive(store, turn('2', '期末论文改到明早'), evening + (late ? 90 : 89), async () => {
        throw new Error('判断中断')
      }),
    ).rejects.toThrow('判断中断')
    await expect(
      receive(store, turn('3', '统计实验哪天交？'), evening + 91, async () => date),
    ).resolves.toMatchObject({ outcome: { kind: 'queued' } })
    const retry = await resume(store, 'student', evening + 92, async () => change('明早'))
    expect(retry?.outcome.kind).toBe(late ? 'clarify' : 'move')
    await resume(store, 'student', evening + 93, async () => date)
    expect(await wake(store, 'student', morning)).toBe(late ? undefined : '「期末论文」做完了吗？')
  }
})

it('换课后只关闭新课的询问，点名两件、同名和页面冲突时均不代选', async () => {
  for (const variant of ['switch', 'both', 'duplicate', 'conflict']) {
    const data = courses()
    if (variant === 'duplicate') data.facts.matters[1]!.title = '期末论文'
    const store = memory(data)
    await receive(
      store,
      { ...turn('1', '明晚问我写完没，交了就别问。'), focus: 'report' },
      monday,
      async () => accept,
    )
    if (variant === 'switch') {
      await receive(
        store,
        turn('2', '明晚问我统计实验写完没，交了就别问。'),
        monday + 1,
        async () => accept,
      )
      const answer = await receive(store, turn('3', '这份做完了'), monday + 2, async () => report)
      expect(answer.outcome).toMatchObject({ kind: 'answered', id: '2' })
    } else {
      const text = variant === 'both' ? '统计实验和期末论文都做完了' : '期末论文做完了'
      const result = await receive(
        store,
        { ...turn('2', text), ...(variant === 'conflict' && { focus: 'lab' }) },
        monday + 1,
        async () => report,
      )
      expect(result.outcome.kind).toBe('clarify')
    }
    expect(await wake(store, 'student', evening)).toBe('「期末论文」做完了吗？')
    expect(await wake(store, 'student', evening + 1)).toBeUndefined()
  }
})

it('不预填话题，改约只变时段，已回答的问题不再问，学校记录保持原样', async () => {
  const data = courses()
  const store = memory(data)
  const first = await receive(store, turn('1', '期末论文哪天交？'), monday, async () => date)
  expect(first.reply).toContain('18 09:00')
  const ask = await receive(
    store,
    turn('2', '明晚问我写完没有，我说交了就不用问。'),
    monday + 1,
    async () => accept,
  )
  const move = await receive(store, turn('3', '改到后天早上。'), monday + 2, async () =>
    change('后天早上'),
  )
  expect(ask.outcome.kind).toBe('add')
  expect(move.outcome).toMatchObject({
    kind: 'move',
    question: { id: '2', start: morning, stop: 'submitted', topic: 'finished' },
  })
  expect(await store.due(evening)).toEqual([])
  expect(await store.due(morning)).toEqual(['student'])
  const done = await receive(store, turn('4', '我写完了，还没交。'), monday + 3, async () => report)
  expect(done.outcome).toMatchObject({ kind: 'answered', basis: 'finished' })
  expect(await wake(store, 'student', morning)).toBeUndefined()
  expect((await store.load('student')).book.facts.matters).toEqual(data.facts.matters)
})

it('补时间接续原问题，撤掉旧时间后不按旧约定询问，再补时间只问一次', async () => {
  const store = memory(courses())
  const draft = { ...accept, follow: { ...accept.follow, timeQuote: null } }
  await receive(
    store,
    turn('1', '有空问一下期末论文写完没，说交了就别问。'),
    monday,
    async () => draft,
  )
  expect(await store.due(morning)).toEqual([])
  const second = await receive(store, turn('2', '明晚吧'), monday + 1, async () => change('明晚'))
  expect(second.outcome).toMatchObject({
    kind: 'add',
    question: { topic: 'finished', stop: 'submitted' },
  })
  await receive(store, turn('3', '换个时间吧'), monday + 2, async () => change(null))
  expect(await store.due(evening)).toEqual([])
  expect(await wake(memory((await store.load('student')).book), 'student', evening)).toBeUndefined()
  await receive(store, turn('4', '后天早上'), monday + 3, async () => change('后天早上'))
  expect(await wake(store, 'student', evening)).toBeUndefined()
  expect(await wake(store, 'student', morning)).toBe('「期末论文」做完了吗？')
  expect(await wake(store, 'student', morning + 1)).toBeUndefined()
})

it('同编号不能换会话重放，其他会话、跨日或无关话题都不能借用旧对象', async () => {
  for (const variant of ['conversation', 'tomorrow', 'other']) {
    const store = memory(courses())
    const first = turn('1', '期末论文什么时候交？')
    await receive(store, first, monday, async () => date)
    await expect(
      receive(store, { ...first, conversation: 'second' }, monday, async () => date),
    ).rejects.toThrow('不一致')
    if (variant === 'other')
      await receive(store, turn('2', '讲个笑话'), monday + 1, async () => ({
        ...date,
        date: false,
        scope: 'unclear',
      }))
    const next = turn('3', '明晚问我有没有写完。')
    if (variant === 'conversation') next.conversation = 'second'
    const result = await receive(
      store,
      next,
      variant === 'tomorrow' ? monday + 1440 : monday + 2,
      async () => accept,
    )
    expect(result.outcome.kind).toBe('clarify')
    expect(await store.due(evening + 1440)).toEqual([])
  }
})
