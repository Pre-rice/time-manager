import { expect, it, vi } from 'vitest'
import { settle } from '../../src/agent-core/actions'
import { schedule, wake, wakeAt, type Store } from '../../src/agent-core/durable'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import type { InitiativeEdit } from '../../src/agent-core/initiative'
import { review } from '../../src/agent-core/review'
import {
  editInitiative,
  reviewInitiative,
  reviewInvitationContact,
} from '../../src/agent-core/timingReview'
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
    expect(await reviewInvitationContact(s, user, 1, tomorrow)).toMatchObject({
      reason: expect.stringContaining('这个项目的临时设置'),
      basis: { rule: { goal: first, until: late } },
    })
    expect(await reviewInvitationContact(s, user, 2, tomorrow)).toMatchObject({
      reason: expect.stringContaining('这个项目的长期设置'),
      basis: { rule: { goal: second, until: null } },
    })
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
  expect((await reviewInvitationContact(s, owner, 1, evening + 5))?.reason).toContain('默认设置')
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
  const result = settle(turn!.state, facts, evening, new Map(), exchange.id)
  expect(result.message).toContain('毕业短片')
  expect(result.state.contacts[0]?.basis).toMatchObject({ channel: 'conversation' })
  expect(result.state.contacts[0]?.basis).not.toHaveProperty('rule')
  const during = memory({ ...(await s.load(owner)).book, state: result.state })
  expect((await reviewInvitationContact(during, owner, 1, evening))?.reason).toContain('在对话里')
  const decide = vi.fn(async () => ({ kind: 'wait', reason: '已提过' }))
  await review(result.state, facts, evening + 1, decide, undefined, { ...exchange, id: 'other' })
  expect(decide).toHaveBeenCalledWith(
    expect.objectContaining({
      contacts: [expect.not.objectContaining({ basis: expect.anything() })],
    }),
  )
  expect(result.state.contacts[0]?.basis).toMatchObject({ channel: 'conversation' })
})

it('同一项目换下一步，临时暂停结束后再联系，解释各自保留当时的设置和步骤', async () => {
  let s = memory(await project(owner))
  await set(s, null, consider)
  const ask = vi.fn(choose)
  expect(await wake(s, owner, evening, ask)).toContain('选出片头')
  const history = (position: number) => reviewInvitationContact(s, owner, position, tomorrow + 2)
  const first = await history(1)
  expect(first).toMatchObject({
    basis: { channel: 'optional', step: '选出片头的三个镜头', minutes: 20, acceptedAt: monday },
    reason: expect.stringContaining('所有项目的长期设置'),
  })
  await set(s, null, quiet, evening + 1)
  await set(s, 'film', consider, evening + 2)
  await set(s, null, { ...quiet, until: tomorrow }, evening + 3)
  const { book, revision } = await s.load(owner)
  const now = evening + 4
  const terms = {
    step: '校对结尾字幕',
    minutes: 15,
    matterId: 'film',
    timeZone: book.prefs.timeZone,
    until: tomorrow + 60,
    when: 'free' as const,
  }
  const proposal = discuss(book.state, book.facts, now, terms)
  expect(proposal.discussion!.terms.original).toContain('暂停')
  const replyTo = proposal.discussion!.terms.id
  const result = await answerDiscussion(
    book.state,
    proposal,
    now,
    { owner, id: 'again', text: '好', replyTo },
    terms,
    async () => ({ answer: 'accept' }),
  )
  expect(result.result).toBe('accept')
  book.facts = result.facts
  schedule(book, now, true)
  expect(await s.save(owner, revision, book)).toBe(true)
  expect(await advance(s, owner, now, late, ask)).toEqual([])
  s = memory(JSON.parse(JSON.stringify((await s.load(owner)).book)))
  expect(await advance(s, owner, late, tomorrow, ask)).toEqual([
    [tomorrow, expect.stringContaining(terms.step)],
  ])
  expect(ask).toHaveBeenCalledTimes(2)
  await set(s, 'film', quiet, tomorrow + 1)
  expect(await history(1)).toEqual(first)
  expect(await history(2)).toMatchObject({
    invitation: replyTo,
    basis: {
      step: terms.step,
      minutes: 15,
      acceptedAt: now,
      rule: { goal: 'film', mode: 'consider' },
    },
    reason: expect.stringContaining('这个项目的长期设置'),
  })
  expect(await history(3)).toBeUndefined()
  expect(await history(0)).toBeUndefined()
  await expect(reviewInvitationContact(s, '乙', 1, tomorrow + 2)).rejects.toThrow('账号不符')
  const old = (await s.load(owner)).book
  delete old.state.contacts[0]!.basis
  s = memory(old)
  expect(await history(1)).toMatchObject({
    basis: null,
    reason: expect.stringContaining('无法核实'),
  })
})
