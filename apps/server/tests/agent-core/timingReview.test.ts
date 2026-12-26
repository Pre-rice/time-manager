import { expect, it } from 'vitest'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import { receiveByResponsibility as send, wake, type Store } from '../../src/agent-core/durable'
import { timingReview, withdrawTiming } from '../../src/agent-core/timingReview'
import { advance, late, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import { at } from './week'

const owner = '甲'
const wait = '以后毕业短片等期末论文截止。'
const pause = '今天别提毕业短片。'
const once = '这次毕业短片等我说期末论文写完。'
const review = (s: Store, now = evening) => timingReview(s, owner, 'film', now)
const restart = async (s: Store) => memory(JSON.parse(JSON.stringify((await s.load(owner)).book)))
async function change(
  s: Store,
  text: string,
  event: string,
  range: string,
  now: number,
  user = owner,
) {
  const receipt = await send(
    s,
    { id: String(now), owner: user, conversation: 'main', focus: 'film', text },
    now,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'timing', range, rangeQuote: text.slice(0, 2), event },
    }),
  )
  expect(receipt.outcome.kind).toBe('timing')
}

it('相同日历和项目，甲等论文截止，乙今天休息。重启后各自的原话能解释实际邀请时刻', async () => {
  const a = memory(await project(owner)),
    b = memory(await project('乙'))
  await change(a, wait, 'deadline', 'ongoing', evening - 3)
  await change(b, pause, 'pause', 'today', evening - 3, '乙')
  const first = await restart(a),
    second = memory(JSON.parse(JSON.stringify((await b.load('乙')).book)))
  const before = await first.load(owner)
  expect(await review(first)).toMatchObject({
    invitation: { condition: { ready: false, blockedBy: '时机偏好', next: at(2, 21) } },
    rules: [
      {
        active: true,
        range: 'ongoing',
        wait: { title: '期末论文' },
        source: { text: wait, at: evening - 3 },
      },
    ],
  })
  expect(await first.load(owner)).toEqual(before)
  expect(await timingReview(second, '乙', 'film', evening)).toMatchObject({
    rules: [{ range: 'today', until: at(3, 0), source: { text: pause } }],
  })
  await expect(timingReview(first, '乙', 'film', evening)).rejects.toThrow('账号')
  expect((await advance(first, owner, evening)).map(([t]) => t)).toEqual([late])
  expect((await advance(second, '乙', evening)).map(([t]) => t)).toEqual([tomorrow])
  expect(await review(first, tomorrow)).toMatchObject({
    invitation: null,
    rules: [{ active: false, source: { text: wait } }],
  })
  expect((await timingReview(second, '乙', 'film', tomorrow))!.rules).toEqual([])
})

it('逐项撤回今天、本次和长期，重新核对哪一条生效，原邀请仍然只有一次', async () => {
  const store = memory(await project(owner))
  await change(store, wait, 'deadline', 'ongoing', evening - 9)
  await change(store, once, 'reported', 'once', evening - 8)
  await change(store, pause, 'pause', 'today', evening - 7)
  const s = await restart(store)
  const rules = async (now: number) =>
    (await review(s, now))!.rules.map((r) => [r.active, r.source?.text])
  expect(await rules(evening - 6)).toEqual([
    [true, pause],
    [false, once],
    [false, wait],
  ])
  await change(s, '今天毕业短片不再按刚才的偏好来。', 'forget', 'today', evening - 5)
  expect(await rules(evening - 5)).toEqual([
    [true, once],
    [false, wait],
  ])
  await change(s, '这次毕业短片不再按刚才的偏好来。', 'forget', 'once', evening - 4)
  expect(await rules(evening - 4)).toEqual([[true, wait]])
  await change(s, '以后毕业短片不再按刚才的偏好来。', 'forget', 'ongoing', evening - 3)
  expect(await rules(evening - 3)).toEqual([])
  expect((await advance(await restart(s), owner, evening)).map(([t]) => t)).toEqual([evening])
})

it('撤回偏好不会撤掉原先商议的前置条件', async () => {
  const b = await project(owner, { event: 'deadline', matterId: 'report' })
  const s = memory(b)
  await change(s, pause, 'pause', 'today', evening - 3)
  await change(s, '今天毕业短片不再按刚才的偏好来。', 'forget', 'today', evening - 2)
  expect(await review(s)).toMatchObject({
    rules: [],
    invitation: { condition: { ready: false, blockedBy: '原邀请' } },
  })
  expect((await advance(s, owner, evening)).map(([t]) => t)).toEqual([late])
})

it.each(['原记录', '换账号', '换会话', '答非所问', '原话改变', '丢失回执'])(
  '先说条件后指认项目，回看必须核对两份回执 %s',
  async (mode) => {
    const s = memory(await project(owner))
    const main = { owner, conversation: 'main' }
    const text = '等期末论文截止了再喊我剪片子。'
    await send(s, { ...main, id: 'a', text }, monday + 1, async () => ({
      date: false,
      scope: 'current',
      follow: {
        kind: 'timing',
        event: 'deadline',
        range: 'once',
        goalQuote: '剪片子',
      },
    }))
    expect(await review(s, monday + 1)).toMatchObject({
      rules: [],
      invitation: { condition: { ready: false, blockedBy: '待澄清' } },
    })
    await send(
      s,
      { ...main, id: 'b', text: '毕业短片', replyToTiming: 'a' },
      monday + 2,
      async () => {
        throw Error('不应再次判断')
      },
    )
    const { book } = await (await restart(s)).load(owner)
    const [origin, selection] = book.receipts
    if (mode === '换账号') origin!.turn.owner = '乙'
    if (mode === '换会话') selection!.turn.conversation = 'else'
    if (mode === '答非所问') selection!.turn.text = '同学说的'
    if (mode === '原话改变') origin!.turn.text = '毕业短片'
    if (mode === '丢失回执') book.receipts.pop()
    const stored = memory(book)
    const result = await review(stored)
    expect(result!.rules[0]!.source).toEqual(
      mode === '原记录'
        ? {
            turn: 'a',
            at: monday + 1,
            text,
            selection: { turn: 'b', at: monday + 2, text: '毕业短片' },
          }
        : null,
    )
    expect(result!.invitation!.condition.ready).toBe(false)
    expect(await withdrawTiming(stored, owner, result!, 'a', evening)).toBe(mode === '原记录')
  },
)

it('不经模型撤销回看中的今日例外，再按原条件唤醒，不能重复撤销或补发', async () => {
  const s = memory(await project(owner))
  await change(s, wait, 'deadline', 'ongoing', evening - 3)
  await change(s, pause, 'pause', 'today', evening - 2)
  expect(await advance(s, owner, evening, evening)).toEqual([])
  const view = JSON.parse(JSON.stringify(await review(s)))
  const turn = view.rules[0].source.turn
  expect(await withdrawTiming(s, owner, view, turn, evening + 1)).toBe(true)
  expect(await withdrawTiming(s, owner, view, turn, evening + 1)).toBe(false)
  const after = await restart(s)
  expect(await review(after, evening + 2)).toMatchObject({
    rules: [{ active: true, source: { text: wait } }],
  })
  expect((await advance(after, owner, evening + 2)).map(([t]) => t)).toEqual([late])
  const ended = (await review(after, tomorrow))!
  expect(ended.invitation).toBeNull()
  expect(await withdrawTiming(after, owner, ended, ended.rules[0]!.source!.turn, tomorrow)).toBe(
    true,
  )
  expect((await review(after, tomorrow))!.rules).toEqual([])
  expect((await after.load(owner)).book.receipts).toHaveLength(2)
  expect(await advance(after, owner, tomorrow)).toEqual([])
})

it.each([
  '已改口',
  '操作时过了午夜',
  '换了本人',
  '回执丢失',
  '变成转述',
  '改了期限',
  '未办来信',
  '写入竞争',
])('旧选择不能移除时机约定 %s', async (mode) => {
  const s = memory(await project(owner))
  await change(s, pause, 'pause', 'today', evening - 3)
  const view = (await review(s))!
  const turn = view.rules[0]!.source!.turn
  if (mode === '已改口')
    await change(s, '今天毕业短片等期末论文截止。', 'deadline', 'today', evening + 1)
  if (mode === '换了本人') view.owner = '乙'
  if (mode === '改了期限') view.rules[0]!.range = 'ongoing'
  if (mode === '未办来信') {
    await send(
      s,
      { owner, id: 'next', text: '毕业短片先别再提了。', focus: 'film' },
      evening + 1,
      async () => ({}),
    )
    expect((await s.load(owner)).book.inbox).toHaveLength(1)
  }
  const copy = await s.load(owner)
  if (mode === '回执丢失') copy.book.receipts.pop()
  if (mode === '变成转述') copy.book.receipts[0]!.turn.text = '同学说' + pause
  const damaged = mode === '回执丢失' || mode === '变成转述'
  const store = damaged ? memory(copy.book) : s
  if (mode === '写入竞争') store.save = async () => false
  const now = mode === '操作时过了午夜' ? at(3, 0) : evening + 2
  const current = (await review(store, now))!
  if (damaged) expect(current.rules[0]!.source).toBeNull()
  if (mode === '未办来信') expect(current.pending).toBe(true)
  expect(
    await withdrawTiming(store, owner, damaged || current.pending ? current : view, turn, now),
  ).toBe(false)
  expect((await store.load(owner)).book).toEqual(copy.book)
})

it('新提议跨过午夜时，说明今天的例外结束后仍须等本人说写完', async () => {
  const s = memory(await project(owner))
  const future = '以后毕业短片等我说期末论文写完。'
  const today = '今天毕业短片等期末论文截止。'
  await change(s, future, 'reported', 'ongoing', evening - 3)
  await change(s, today, 'deadline', 'today', evening - 2)
  expect((await advance(s, owner, evening, late)).map(([t]) => t)).toEqual([late])
  const { book } = await s.load(owner)
  const terms = {
    matterId: 'film',
    step: '剪第二段',
    minutes: 15,
    when: 'free' as const,
    timeZone: book.prefs.timeZone,
    until: at(4, 0),
  }
  const offer = discuss(book.state, book.facts, late + 1, terms)
  const next = offer.discussion!.terms
  expect(next.original).toContain(today)
  expect(next.original).toContain(future)
  const short = discuss(book.state, book.facts, late + 1, { ...terms, until: at(3, 0) })
  expect(short.discussion!.terms.original).not.toContain(future)
  book.facts = (
    await answerDiscussion(
      book.state,
      offer,
      late + 2,
      {
        owner,
        id: 'second',
        text: '行',
        replyTo: next.id,
      },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  const renewed = memory(book)
  expect(await review(renewed, tomorrow)).toMatchObject({
    invitation: { id: next.id, condition: { ready: false, blockedBy: '时机偏好' } },
    rules: [{ active: true, source: { text: future } }],
  })
  expect(await advance(renewed, owner, tomorrow)).toEqual([])
})

it('只纠正本次条件，重启后原来的截止时间不再触发邀请', async () => {
  const s = memory(await project(owner))
  await change(s, '这次毕业短片等期末论文截止。', 'deadline', 'once', evening - 3)
  await change(s, once, 'reported', 'once', evening - 2)
  const second = await restart(s)
  expect(await review(second, late)).toMatchObject({
    invitation: { condition: { ready: false, blockedBy: '时机偏好' } },
    rules: [{ active: true, range: 'once', wait: { event: 'reported' }, source: { text: once } }],
  })
  expect(await advance(second, owner, evening)).toEqual([])
})

it('在晨读约定上改口，不把原话传给毕业短片，也不重问同一空档', async () => {
  const b = await project(owner)
  b.facts.matters.push({ id: 'reading', title: '晨读', due: null, remaining: null, done: false })
  const terms = {
    matterId: 'reading',
    step: '读完第一章',
    minutes: 15,
    until: at(4, 0),
    when: 'conversation' as const,
    timeZone: b.prefs.timeZone,
  }
  const offer = discuss(b.state, b.facts, monday + 1, terms)
  b.facts = (
    await answerDiscussion(
      b.state,
      offer,
      monday + 1,
      {
        owner,
        id: 'agree-reading',
        text: '好',
        replyTo: offer.discussion!.terms.id,
      },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  const s = memory(b)
  const seen: string[] = []
  const ask = async (_: string, input: string) => {
    const data = JSON.parse(input)
    expect(data.选项.map((o: { 涉及: string[] }) => o.涉及)).toEqual([['毕业短片']])
    seen.push(input)
    return { picks: [], reason: '先不打扰' }
  }
  await wake(s, owner, evening, ask)
  const text = '今天别提晨读。'
  const r = await send(
    s,
    { owner, id: 'pause', conversation: 'main', focus: 'reading', text },
    evening + 1,
    async () => ({
      scope: 'current',
      date: false,
      follow: { kind: 'timing', event: 'pause', range: 'today', rangeQuote: '今天' },
    }),
  )
  expect(r.outcome.kind).toBe('timing')
  const second = await restart(s)
  expect(await timingReview(second, owner, 'reading', evening + 1)).toMatchObject({
    rules: [{ active: true, source: { text } }],
  })
  expect((await review(second, evening + 1))!.rules).toEqual([])
  await wake(second, owner, evening + 1, ask)
  expect(seen).toHaveLength(1)
  await wake(second, owner, late, ask)
  expect(seen).toHaveLength(2)
  expect(seen[1]).not.toContain('晨读')
})

// 旧的无范围文字仅作对照，不把这项行为当成新记忆的验收条件。
it('旧输入只有整份偏好，改晨读也会让同一空档的毕业短片重问模型', async () => {
  const wish = '只有晨读的事，等我自己提起来再聊。'
  for (const edit of [false, true]) {
    const s = memory(await project(owner))
    const seen: string[][] = []
    const ask = async (_: string, input: string) => {
      const data = JSON.parse(input)
      expect(data.选项[0].涉及).toEqual(['毕业短片'])
      seen.push(data.本人原话)
      return { picks: [], reason: '先不打扰' }
    }
    await wake(s, owner, evening, ask)
    const { book, revision } = await s.load(owner)
    if (edit) book.facts.wishes.push(wish)
    book.facts.version++
    await s.save(owner, revision, book)
    await wake(await restart(s), owner, evening + 1, ask)
    expect(seen).toEqual(edit ? [[], [wish]] : [[]])
  }
})
