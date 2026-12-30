import { expect, it, vi } from 'vitest'
import {
  receiveLegacy as receive,
  wake,
  wakeAt,
  type Book,
  type Store,
} from '../../src/agent-core/durable'
import { advance, choose, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import { ordinary } from './overview'
import { at } from './week'

const owner = 'first'
const quiet = async () => ({ picks: [], reason: '先等等' })

async function change(store: Store, edit: (facts: Book['facts']) => void) {
  const { book, revision } = await store.load(owner)
  edit(book.facts)
  book.facts.version++
  expect(await store.save(owner, revision, book)).toBe(true)
}

function addGoal(facts: Book['facts']) {
  facts.matters.push({ id: 'garden', title: '阳台菜园', due: null, done: false, remaining: null })
  facts.invitations!.push({
    ...facts.invitations![0]!,
    id: 'plant',
    matterId: 'garden',
    step: '给青菜移盆',
  })
}

it.each(['交替', '连续缩短', '判断中断'])(
  '同段空档%s，重启和竞争不重复消耗邀请请求',
  async (mode) => {
    let store = memory(await project())
    const ask = vi.fn(async () => {
      if (mode === '判断中断') throw Error('中断')
      return quiet()
    })
    for (let i = 0; i < 15; i++) {
      if (i === 2) store = memory((await store.load(owner)).book)
      await change(store, (facts) => {
        if (mode === '交替') facts.windows[0]!.start = evening + i
        facts.windows[0]!.end = evening + 60 - (mode === '交替' ? i % 2 : i)
      })
      const results = await Promise.allSettled(
        [1, 2].map(() => wake(store, owner, evening + i, ask)),
      )
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(
        Number(i < 2 && mode === '判断中断'),
      )
    }
    const { state } = (await store.load(owner)).book
    expect(ask).toHaveBeenCalledTimes(2)
    expect(state.contacts).toEqual([])
    expect(state.waiting?.[0]?.last).toBe(mode === '判断中断' ? undefined : evening + 1)
    // 原定空档中间插入会议，结束时刻没变，散会后仍可以再提。
    await change(store, (facts) => facts.bookings.push({ start: evening + 15, end: evening + 20 }))
    expect(await wake(store, owner, evening + 20, choose)).toContain('毕业短片')
  },
)

it('用过两次机会的目标不挤占新目标，跳过的目标不记暂缓，模型编号只对应本次选项', async () => {
  const store = memory(await project())
  await wake(store, owner, evening, quiet)
  await change(store, (facts) => facts.windows[0]!.end++)
  await wake(store, owner, evening + 1, quiet)
  await change(store, addGoal)
  await wake(store, owner, evening + 2, quiet)
  const { state } = (await store.load(owner)).book
  expect(state.waiting?.map((w) => w.last)).toEqual([evening + 1, evening + 2])
  await change(store, (facts) => facts.windows[0]!.end++)
  const text = await wake(store, owner, evening + 3, async (_, input) => {
    expect(JSON.parse(input).选项.map((o: { 涉及: string[] }) => o.涉及)).toEqual([['阳台菜园']])
    return choose()
  })
  expect(text).toContain('阳台菜园')
})

it('同一空档用过两次机会后，本人新交代仍能改变判断', async () => {
  const store = memory(await project())
  await wake(store, owner, evening, quiet)
  await change(store, (facts) => facts.windows[0]!.end++)
  await wake(store, owner, evening + 1, quiet)
  await change(store, (facts) => facts.wishes.push('想趁现在剪一段'))
  expect(await wake(store, owner, evening + 2, choose)).toContain('毕业短片')
})

it('同批多个目标只算一次，连续新材料有账号上限，跨午夜不清零，到期后按最新空档再看', async () => {
  const data = await project()
  addGoal(data.facts)
  data.facts.windows = [
    { start: evening, end: evening + 90 },
    { start: tomorrow - 5, end: tomorrow + 30 },
  ]
  const store = memory(data)
  const ask = vi.fn(quiet)
  for (let i = 0; i < 16; i++) {
    await change(store, (facts) => {
      facts.wishes = ['本次偏好' + i]
    })
    await wake(store, owner, evening + i, ask)
  }
  expect(ask).toHaveBeenCalledTimes(12)
  const { book } = await store.load(owner)
  expect(book.state.waiting?.map((w) => w.last)).toEqual([evening + 11, evening + 11])
  expect(wakeAt(book)).toBe(evening + 120)
  const restarted = memory(book)
  await wake(restarted, owner, evening + 120, ask)
  expect(wakeAt((await restarted.load(owner)).book)).toBe(tomorrow - 5)
  await wake(restarted, owner, tomorrow - 5, ask)
  expect(ask).toHaveBeenCalledTimes(12)
  expect(wakeAt((await restarted.load(owner)).book)).toBe(tomorrow)
  expect(await wake(restarted, owner, tomorrow, choose)).toContain('毕业短片')
  expect((await restarted.load(owner)).book.state.invitationAttempts).toHaveLength(12)
})

function saturated(data: Book, start: number) {
  data.state.invitationAttempts = Array.from({ length: 12 }, (_, i) => ({
    at: start + i,
    end: start + 40,
    options: [{ basis: String(i), calendar: '此前的空档' }],
  }))
  return memory(data)
}

it('可选邀请满额，限期工作的回顾仍能及时提醒', async () => {
  const store = saturated(ordinary(owner), monday - 60)
  const due = at(1, 18, 25)
  expect(await advance(store, owner, monday, due)).toEqual([
    [due, expect.stringContaining('19:30')],
  ])
})

it.each([false, true])('可选邀请满额，首个空档按最新交代办，撤回进度 %s', async (retract) => {
  const data = await project()
  const store = saturated(data, evening - 90)
  const say = (id: string, text: string, now: number, follow: unknown) =>
    receive(store, { owner, id, text, conversation: 'main' }, now, async () => ({
      date: false,
      scope: 'current',
      follow,
    }))
  const rule = await say('rule', '毕业短片等我说期末论文写完了，在第一个空档叫我。', evening - 5, {
    kind: 'timing',
    range: 'once',
    rangeQuote: null,
    event: 'reported',
    firstQuote: '第一个空档',
  })
  expect(rule.reply).toContain('第一个可用空档')
  await say('report', '期末论文写完了。', evening - 2, { kind: 'report', status: 'finished' })
  if (retract)
    await say('undo', '期末论文没写完，刚说错了。', evening, { kind: 'retract', restore: false })
  const ask = vi.fn(choose)
  const text = await wake(store, owner, evening, ask)
  expect(text).toEqual(retract ? undefined : expect.stringContaining('毕业短片'))
  expect(ask).not.toHaveBeenCalled()
})
