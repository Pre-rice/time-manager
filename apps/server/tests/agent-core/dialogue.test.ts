import { expect, it } from 'vitest'
import { receive, wake } from '../../src/agent-core/durable'
import { evening, memory, monday, accept } from './direct'
import { courses, morning } from './dialogue'

const turn = (id: string, text: string) => ({ owner: 'student', conversation: 'main', id, text })
const date = { date: true, scope: 'current', follow: { kind: 'none' } }
const change = (timeQuote: string | null) => ({
  date: false,
  scope: 'current',
  follow: { kind: 'time', timeQuote },
})
const report = { date: false, scope: 'current', follow: { kind: 'report', status: 'finished' } }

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
