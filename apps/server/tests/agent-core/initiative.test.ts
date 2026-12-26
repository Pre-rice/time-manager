import { expect, it, vi } from 'vitest'
import { settle } from '../../src/agent-core/actions'
import { wake, wakeAt, type Store } from '../../src/agent-core/durable'
import type { InitiativeEdit } from '../../src/agent-core/initiative'
import { review } from '../../src/agent-core/review'
import { editInitiative, reviewInitiative } from '../../src/agent-core/timingReview'
import { advance, choose, late, project, tomorrow, twoProjects } from './conditions'
import { evening, memory, monday } from './direct'

const owner = '甲'
const quiet = { mode: 'quiet', until: null } as const
const consider = { mode: 'consider', until: null } as const
async function set(
  s: Store,
  goal: string | null,
  edit: InitiativeEdit,
  now = monday + 2,
  user = owner,
) {
  const view = await reviewInitiative(s, user, goal, now)
  expect(await editInitiative(s, user, view!, edit, now)).toBe(true)
}

it.each([
  [owner, 'film', '毕业短片', 'reading', '晨读'],
  ['乙', 'reading', '晨读', 'film', '毕业短片'],
] as const)(
  '%s 的临时例外只放行一个项目，翌日恢复另一项长期例外',
  async (user, first, title, second, later) => {
    let s = memory(await twoProjects(user))
    await set(s, null, quiet, monday + 2, user)
    await set(s, second, consider, monday + 3, user)
    await set(s, null, { ...quiet, until: tomorrow }, monday + 4, user)
    await set(s, first, { ...consider, until: late }, monday + 5, user)
    const seen: string[][] = []
    const ask = async (_: string, input: string) => {
      const data = JSON.parse(input)
      seen.push(data.选项.flatMap((o: { 涉及: string[] }) => o.涉及))
      expect(data.本人原话).toEqual([])
      return choose()
    }
    expect(await advance(s, user, evening, late, ask)).toEqual([
      [evening, expect.stringContaining(title)],
    ])
    s = memory(JSON.parse(JSON.stringify((await s.load(user)).book)))
    expect(await advance(s, user, late, tomorrow, ask)).toEqual([
      [tomorrow, expect.stringContaining(later)],
    ])
    expect(seen).toEqual([[title], [later]])
    const { book } = await s.load(user)
    expect(book.state.contacts.map((c) => [c.at, c.subjects.map((m) => m.id)])).toEqual([
      [evening, [first]],
      [tomorrow, [second]],
    ])
    expect((await reviewInitiative(s, user, first, tomorrow))?.mode).toBe('quiet')
  },
)

it('只重新考虑刚放开的晨读，同一空档内短片判断不重做', async () => {
  const s = memory(await twoProjects(owner))
  await set(s, 'reading', quiet)
  const seen: string[][] = []
  const ask = async (_: string, input: string) => {
    seen.push(JSON.parse(input).选项.flatMap((o: { 涉及: string[] }) => o.涉及))
    return { picks: [], reason: '暂不打扰' }
  }
  await wake(s, owner, evening, ask)
  await set(s, 'reading', { remove: 'ongoing' }, evening + 1)
  await wake(s, owner, evening + 1, ask)
  await set(s, null, quiet, evening + 2)
  await set(s, null, consider, evening + 3)
  await wake(s, owner, evening + 3, ask)
  expect(seen).toEqual([['毕业短片'], ['晨读']])
})

it('安静到空档中途，精确到期唤醒。旧文字不能越过本人设置或变成新规则', async () => {
  const b = await project(owner)
  b.facts.wishes = ['以后有空就提醒我。']
  const s = memory(b)
  expect((await reviewInitiative(s, owner, 'film', evening))?.rules).toEqual([])
  await set(s, null, { ...quiet, until: evening + 5 }, evening)
  const ask = vi.fn(choose)
  await wake(s, owner, evening, ask)
  expect(ask).not.toHaveBeenCalled()
  expect(wakeAt((await s.load(owner)).book)).toBe(evening + 5)
  expect(await wake(s, owner, evening + 5, ask)).toContain('毕业短片')
  expect(ask).toHaveBeenCalledOnce()
})

it('本人在判断中途叫停，旧判断不能写出联系，下一空档也不打扰', async () => {
  const s = memory(await project(owner))
  const ask = vi.fn(async () => {
    await set(s, 'film', quiet, evening)
    return choose()
  })
  expect(await wake(s, owner, evening, ask)).toBeUndefined()
  expect(await advance(s, owner, evening, tomorrow, ask)).toEqual([])
  expect(ask).toHaveBeenCalledOnce()
  expect((await s.load(owner)).book.state.contacts).toEqual([])
})

it('本人查到四层来源，逐层撤回。不能在项目中删除继承的设置', async () => {
  const s = memory(await project(owner))
  await set(s, null, consider)
  await set(s, 'film', quiet)
  await set(s, null, { ...quiet, until: tomorrow })
  await set(s, 'film', { ...consider, until: late })
  const view = () => reviewInitiative(s, owner, 'film', evening)
  expect((await view())?.rules.map((r) => [r.goal, r.until])).toEqual([
    ['film', late],
    [null, tomorrow],
    ['film', null],
    [null, null],
  ])
  await set(s, 'film', { remove: 'temporary' }, evening)
  expect((await view())?.mode).toBe('quiet')
  expect(await editInitiative(s, owner, (await view())!, { remove: 'temporary' }, evening)).toBe(
    false,
  )
  await set(s, 'film', { remove: 'ongoing' }, evening)
  expect((await view())?.mode).toBe('quiet')
  await set(s, null, { remove: 'temporary' }, evening)
  expect((await view())?.mode).toBe('consider')
})

it('换人、过期、竞争、篡改范围与输入错误均不能静默覆盖', async () => {
  const s = memory(await project(owner))
  const other = memory(await project('乙'))
  expect(await reviewInitiative(s, owner, 'report', evening)).toBeUndefined()
  expect(await reviewInitiative(s, owner, '不存在', evening)).toBeUndefined()
  const view = (await reviewInitiative(s, owner, 'film', evening))!
  expect(await editInitiative(other, '乙', view, quiet, evening)).toBe(false)
  expect(await editInitiative(s, owner, { ...view, goal: null }, quiet, evening)).toBe(false)
  const change = () => editInitiative(s, owner, view, { ...quiet, until: late }, evening)
  expect((await Promise.all([change(), change()])).filter(Boolean)).toHaveLength(1)
  expect(await change()).toBe(false)
  const temporary = (await reviewInitiative(s, owner, 'film', evening))!
  for (const edit of [
    { remove: 'unknown' },
    { ...quiet, goal: null },
    { ...quiet, until: evening },
    { mode: 'quiet' },
  ])
    expect(await editInitiative(s, owner, temporary, edit as InitiativeEdit, evening)).toBe(false)
  expect(await editInitiative(s, owner, temporary, quiet, late)).toBe(false)
  expect((await s.load(owner)).revision).toBe(1)
})

it('允许考虑不能把顺带聊或尚未同意的项目变成后台邀请', async () => {
  const b = await twoProjects(owner, 'conversation')
  b.facts.matters.push({ id: 'new', title: '新项目', done: false, due: null, remaining: null })
  const s = memory(b)
  await set(s, null, consider)
  await set(s, 'film', quiet)
  await set(s, 'new', consider)
  expect((await reviewInitiative(s, owner, 'new', evening))?.invitation).toBeNull()
  expect((await reviewInitiative(s, owner, 'reading', evening))?.invitation?.when).toBe(
    'conversation',
  )
  const ask = vi.fn(choose)
  expect(await advance(s, owner, evening, tomorrow, ask)).toEqual([])
  expect(ask).not.toHaveBeenCalled()
})

it('暂停后台邀请后，本人仍可在对话中接续，不能把这次答复转为主动联系', async () => {
  const s = memory(await project(owner))
  await set(s, 'film', quiet)
  const { facts, state } = (await s.load(owner)).book
  const exchange = { id: 'continue', owner, text: '现在可以接着做什么？' }
  const turn = await review(
    state,
    facts,
    evening,
    async (input) => {
      expect(input.facts.initiative).toBeUndefined()
      expect(input.offers.map((o) => o.matterId)).toEqual(['film'])
      return { kind: 'message', parts: [{ kind: 'offer', index: 0 }], reason: '本人来聊' }
    },
    undefined,
    exchange,
  )
  expect(settle(turn!.state, facts, evening, new Map()).message).toBeUndefined()
  expect(settle(turn!.state, facts, evening, new Map(), exchange.id).message).toContain('毕业短片')
})
