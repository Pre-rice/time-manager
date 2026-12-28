import { expect, it, vi } from 'vitest'
import { receiveByResponsibility, schedule, wake, type Book } from '../../src/agent-core/durable'
import { invitationKey } from '../../src/agent-core/commitments'
import { inboxStatus, stopPreparation } from '../../src/agent-core/handoff'
import { review } from '../../src/agent-core/review'
import {
  editInitiative,
  reviewInitiative,
  reviewInvitationContact,
  timingReview,
} from '../../src/agent-core/timingReview'
import {
  editProjectReturn,
  finishProjectStep,
  openReturnMaterial,
  reviewProjectReturn,
  reviewProjectOffer,
  answerProjectStep,
} from '../../src/agent-core/projectDiscussion'
import { advance, choose } from './conditions'
import { memory, monday } from './direct'
import { guide, office, proof, readGuide } from './preparation'
import {
  agree,
  goal,
  left,
  nextNight,
  note,
  prepared,
  step,
  tonight,
  researched,
  offerStep,
} from './projectReturn'

const owner = 'student'
it('只完成一步就单独结束这次邀请，保留整个项目与另一项询问，重约同一步不能拿旧画面确认', async () => {
  const b = await left()
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: goal,
      topic: 'finished',
      stop: 'finished',
      original: '到时候问我整个冬令营做完没',
      start: tonight,
      end: tonight + 30,
    },
  ]
  const s = memory(b)
  const before = await reviewProjectReturn(s, owner, goal, monday + 8)
  const result = await receiveByResponsibility(
    s,
    { owner, id: 'got', focus: goal, text: '冬令营的材料已经列好了。' },
    monday + 9,
    async () => ({ date: false, scope: 'current', follow: { kind: 'report', status: 'finished' } }),
  )
  expect(result.outcome.kind).toBe('clarify')
  expect(await finishProjectStep(s, owner, before!, monday + 10)).toBe(false)
  const view = await reviewProjectReturn(s, owner, goal, monday + 10)
  const finish = () => finishProjectStep(s, owner, view!, monday + 10)
  expect((await Promise.all([finish(), finish()])).sort()).toEqual([false, true])
  const saved = (await s.load(owner)).book
  expect(saved.projectReturns).toBeUndefined()
  expect(saved.facts.progress ?? []).toEqual([])
  expect(saved.facts.matters).toEqual(b.facts.matters)
  expect(await reviewProjectReturn(s, owner, goal, monday + 11)).toBeUndefined()
  const restored = memory(JSON.parse(JSON.stringify(saved)))
  expect(await advance(restored, owner, monday + 11, nextNight)).toEqual([
    [tonight, expect.stringContaining('做完了吗')],
  ])
  await agree(s, owner, monday + 11)
  expect(await finishProjectStep(s, owner, view!, monday + 13)).toBe(false)
  const next = await reviewProjectReturn(s, owner, goal, monday + 13)
  expect(next!.target.invitation).not.toBe(view!.target.invitation)
  expect(next!.target.step).toBe(view!.target.step)
})

it.each(['finished', 'submitted'])(
  '自报整个项目 %s 后不再主动邀，纠正时只恢复仍有效的邀请',
  async (status) => {
    const s = await prepared()
    const say = (text: string, follow: object, now: number) =>
      receiveByResponsibility(
        s,
        { owner, focus: goal, id: String(now), conversation: 'main', text },
        now,
        async () => ({ date: false, scope: 'current', follow }),
      )
    const claim = await say(
      status === 'finished' ? '冬令营已经做完了。' : '冬令营已经提交了。',
      { kind: 'report', status },
      monday + 9,
    )
    expect(claim.outcome.kind).toBe('report')
    expect((await timingReview(s, owner, goal, monday + 10))?.invitation?.condition).toMatchObject({
      ready: false,
      blockedBy: '项目进度',
    })
    const ask = vi.fn(choose)
    expect(await advance(s, owner, monday + 10, tonight, ask)).toEqual([])
    expect(ask).not.toHaveBeenCalled()
    const correction = await say(
      '刚才说错了，冬令营还没做完。',
      { kind: 'retract', restore: false },
      tonight + 31,
    )
    expect(correction.outcome.kind).toBe('retract')
    expect(await advance(s, owner, tonight + 32, nextNight)).toEqual([
      [nextNight, expect.stringContaining(step)],
    ])
  },
)

it('同意前重启，按原提议一次保存。只问原样接受与否，不让模型挑选来源或读留话', async () => {
  const first = await researched()
  const { offer, reply, terms } = await offerStep(first, owner, monday + 7)
  const store = memory((await first.load(owner)).book)
  expect(await reviewProjectOffer(store, owner, monday + 8)).toEqual(offer)
  const ask = vi.fn(async () => ({ answer: 'accept' }))
  const submit = () =>
    answerProjectStep(store, offer, reply, terms, { note, position: 1 }, monday + 8, ask)
  expect(await submit()).toBe('accept')
  expect(await submit()).toBe('stale')
  expect(ask).toHaveBeenCalledTimes(1)
  const input = JSON.stringify(ask.mock.calls)
  expect(input).toContain(step)
  for (const privateText of [note, proof, office]) expect(input).not.toContain(privateText)
  expect((await reviewProjectReturn(store, owner, goal, monday + 9))?.saved).toMatchObject({
    note,
    position: 1,
  })
})

it.each(['decline', 'revise', 'unclear', 'needsPermission', 'stale'])(
  '商议结果 %s，项目和留话都不擅自登记',
  async (result) => {
    const store = await researched()
    const { offer, reply, terms } = await offerStep(store, owner, monday + 7)
    const ask = async () => ({
      answer: ['decline', 'revise', 'unclear'].includes(result) ? result : 'accept',
    })
    if (result === 'stale') offer.discussion.terms.step = '换一个步骤'
    expect(
      await answerProjectStep(
        store,
        offer,
        reply,
        result === 'needsPermission' ? null : terms,
        { note, position: 1 },
        monday + 8,
        ask,
      ),
    ).toBe(result)
    const { book } = await store.load(owner)
    expect(book.projectReturns).toBeUndefined()
    expect(book.facts.invitations).toBeUndefined()
    expect(await wake(store, owner, tonight, choose)).toBeUndefined()
  },
)

it('同意期间资料到期或本人撤权，不能只保存一半', async () => {
  for (const revoke of [false, true]) {
    const store = await researched(owner, async (q) => ({
      ...(await readGuide(q)),
      validUntil: monday + 9,
    }))
    const { offer, reply, terms } = await offerStep(store, owner, monday + 7)
    const ask = async () => {
      if (revoke) {
        const { book, revision } = await store.load(owner)
        book.facts.grants = []
        book.facts.version++
        await store.save(owner, revision, book)
      }
      return { answer: 'accept' }
    }
    expect(
      await answerProjectStep(
        store,
        offer,
        reply,
        terms,
        { note, position: 1 },
        monday + 8,
        ask,
        () => monday + (revoke ? 8 : 9),
      ),
    ).toBe('stale')
    const { book } = await store.load(owner)
    expect(book.projectReturns).toBeUndefined()
    expect(book.facts.invitations).toBeUndefined()
  }
})

it('搁置两周后，半小时空档里一次带回卡点、出处和能做的一步，没有再查、再问或替本人记进度', async () => {
  const book = await left()
  const first = memory(book)
  const ask = vi.fn(choose)
  const restart = monday + 7 * 24 * 60
  expect(await advance(first, owner, monday + 9, restart, ask)).toEqual([])
  const store = memory(JSON.parse(JSON.stringify((await first.load(owner)).book)))
  const sent = await advance(store, owner, restart, nextNight, ask)
  expect(sent).toEqual([[tonight, expect.stringContaining(note)]])
  const message = sent[0]![1]
  for (const part of [step, office, '2026-12-14', '2027年', '20 分钟'])
    expect(message).toContain(part)
  expect(message).not.toContain(proof)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(ask.mock.calls)).not.toContain(note)
  expect(JSON.stringify(ask.mock.calls)).not.toContain(proof)
  const after = (await store.load(owner)).book
  expect(after.state.readings).toHaveLength(2)
  expect(after.preparations).toEqual(book.preparations)
  expect(after.facts.matters).toEqual(book.facts.matters)
  expect(after.state.contacts).toHaveLength(2)
  expect(after.projectReturns).toBeUndefined()
  expect(await reviewProjectReturn(store, owner, goal, nextNight)).toBeUndefined()
  expect(await reviewInvitationContact(store, owner, 2, nextNight)).toMatchObject({
    text: message,
    basis: { resumption: { at: monday + 8, material: { position: 1 } } },
  })
  expect(await openReturnMaterial(store, owner, 2, nextNight)).toMatchObject({
    position: 1,
    text: expect.stringContaining(proof),
  })
  expect(await openReturnMaterial(store, owner, 1, nextNight)).toBeUndefined()
  expect(await wake(store, owner, nextNight, ask)).toBeUndefined()
  const ordinary = vi.fn(async () => ({ kind: 'quiet', reason: '没有新情况' }))
  await review({ ...after.state, next: nextNight }, after.facts, nextNight, ordinary)
  expect(ordinary).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(ordinary.mock.calls)).not.toContain(note)
  expect(JSON.stringify(ordinary.mock.calls)).not.toContain(proof)
})

it.each(['后来改口', '同一分钟重新留话', '旧存档', '别的项目', '闲聊', '重选资料'])(
  '%s，保留原约定和资料，仅把有后文的旧问题收进本人回看',
  async (mode) => {
    const book = await left()
    if (mode === '旧存档') delete book.projectReturns![0]!.through
    book.facts.matters.push({ id: 'film', title: '短片', due: null, remaining: null, done: false })
    const s = memory(book)
    const at = monday + 8
    const text =
      mode === '闲聊' ? '谢谢' : mode === '别的项目' ? '换个镜头。' : '学生证已经补好了。'
    await receiveByResponsibility(
      s,
      {
        owner,
        id: '补充',
        focus: mode === '别的项目' ? 'film' : goal,
        conversation: '新会话',
        text,
      },
      at,
      async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
    )
    const revised = '带上新的学生证。'
    if (mode === '重选资料') {
      const next = () => reviewProjectReturn(s, owner, goal, at + 1)
      expect(await editProjectReturn(s, owner, (await next())!, { note }, at + 1)).toBe(true)
      expect(
        await editProjectReturn(s, owner, (await next())!, { note, position: 1 }, at + 1),
      ).toBe(true)
      expect((await next())?.saved?.at).toBe(at)
    }
    if (mode === '同一分钟重新留话') {
      const view = await reviewProjectReturn(s, owner, goal, at)
      expect(await editProjectReturn(s, owner, view!, { note: revised, position: 1 }, at)).toBe(
        true,
      )
    }
    const store = memory(JSON.parse(JSON.stringify((await s.load(owner)).book)))
    const ask = vi.fn(choose)
    const message = await wake(store, owner, tonight, ask)
    expect(message).toContain(step)
    expect(message).toContain(office)
    expect(message).not.toContain(text)
    expect(JSON.stringify(ask.mock.calls)).not.toContain(note)
    const record = await reviewInvitationContact(store, owner, 2, nextNight)
    if (mode === '别的项目' || mode === '同一分钟重新留话') {
      expect(message).toContain(mode === '别的项目' ? note : revised)
      expect(record?.basis?.resumption?.earlierNote).toBeUndefined()
    } else {
      expect(message).not.toContain(note)
      expect(message).toContain('回看')
      expect(record?.basis?.resumption?.earlierNote).toBe(note)
      const after = (await store.load(owner)).book
      const ordinary = vi.fn(async () => ({ kind: 'quiet', reason: '没有新情况' }))
      await review({ ...after.state, next: nextNight }, after.facts, nextNight, ordinary)
      expect(ordinary).toHaveBeenCalledOnce()
      expect(JSON.stringify(ordinary.mock.calls)).not.toContain(note)
    }
  },
)

it('永久收回邀请后清掉待用的私人留话，不再选择空档', async () => {
  const book = await left()
  book.facts.limits = [
    { key: invitationKey(book.facts.invitations![0]!), until: null, original: '这次不用再叫我了' },
  ]
  book.facts.version++
  schedule(book, tonight - 1, true)
  expect(book.projectReturns).toBeUndefined()
  const ask = vi.fn(choose)
  expect(await advance(memory(book), owner, tonight, nextNight, ask)).toEqual([])
  expect(ask).not.toHaveBeenCalled()
})

it('只选本次转达也能接续。资料到期后不再打开，不能借邀请延长授权', async () => {
  const store = await prepared(owner, async (q) => ({
    ...(await readGuide(q)),
    validUntil: nextNight,
  }))
  const view = await reviewProjectReturn(store, owner, goal, monday + 8)
  expect(view?.materials).toMatchObject([{ position: 1, sources: [office] }])
  expect(await editProjectReturn(store, owner, view!, { position: 1 }, monday + 9)).toBe(true)
  const sent = await wake(store, owner, tonight, choose)
  expect(sent).toContain(office)
  expect(sent).not.toContain(proof)
  expect(await openReturnMaterial(store, owner, 2, tonight)).toMatchObject({
    text: expect.stringContaining(proof),
  })
  expect(await openReturnMaterial(store, owner, 2, nextNight)).toBeUndefined()
})

it.each([
  [
    '撤回授权',
    (b: Book) => {
      b.facts.grants = []
    },
  ],
  [
    '只准留存',
    (b: Book) => {
      b.preparations![0]!.notify = false
    },
  ],
  [
    '授权范围已变',
    (b: Book) => {
      b.facts.grants[0]!.reads++
    },
  ],
  [
    '待确认',
    (b: Book) => {
      b.preparations![0]!.hold = '待确认'
    },
  ],
  [
    '更换确认',
    (b: Book) => {
      b.preparations![0]!.confirmation = 'another'
    },
  ],
  [
    '原联系已变',
    (b: Book) => {
      b.state.contacts[0]!.text += '旧版'
    },
  ],
  [
    '未引用的更正变动',
    (b: Book) => {
      b.preparations![0]!.evidence[0]!.text = '办理流程已取消'
    },
  ],
  [
    '有效期被延长',
    (b: Book) => {
      b.preparations![0]!.evidence[0]!.validUntil = nextNight
    },
  ],
] as const)('%s，仍带回本人的问题，不能带回或打开旧资料', async (_, change) => {
  const book = await left()
  change(book)
  const store = memory(book)
  const message = await wake(store, owner, tonight, choose)
  expect(message).toContain(note)
  expect(message).toContain('无法核实')
  expect(message).not.toContain(office)
  expect(message).not.toContain(proof)
  expect(await openReturnMaterial(store, owner, 2, tonight)).toBeUndefined()
})

it('本人叫停资料，已经单独约好的邀请和留话仍在，无法再打开旧资料', async () => {
  const store = memory(await left())
  const now = monday + 9
  const form = (await inboxStatus(store, owner, now)).preparations[0]!.stop!
  expect(await stopPreparation(store, owner, form, now)).toBe(true)
  const message = await wake(store, owner, tonight, choose)
  expect(message).toContain(note)
  expect(message).toContain(step)
  expect(message).not.toContain(office)
  expect(message).not.toContain(proof)
  expect(await openReturnMaterial(store, owner, 2, tonight)).toBeUndefined()
})

it.each([guide, office])('%s 恰在邀请时失效，不用旧结论，也不另起查阅', async (source) => {
  const b = await left(owner, note, async (q) => ({
    ...(await readGuide(q)),
    validUntil: q.source === source ? tonight : nextNight,
  }))
  const store = memory(b)
  const read = vi.fn(readGuide)
  expect(await wake(store, owner, tonight, choose, () => tonight, undefined, read)).toContain(
    '无法核实',
  )
  expect(read).not.toHaveBeenCalled()
  expect((await store.load(owner)).book.state.contacts[1]!.text).not.toContain(office)
})

it.each([monday + 1, monday + 2, monday + 5, NaN])(
  '原资料时限 %s 无效或在准备时到期，第一次转达就得停',
  async (validUntil) => {
    const store = await prepared(owner, async (q) => ({ ...(await readGuide(q)), validUntil }))
    const { book } = await store.load(owner)
    expect(book.state.contacts).toEqual([])
    expect(book.preparations![0]!.step.kind).toBe('end')
    expect((await reviewProjectReturn(store, owner, goal, monday + 8))?.materials).toEqual([])
  },
)

it('只查不说时不能选原文，能独立留下问题。旧页面、跨账号和清除后均不串用', async () => {
  const store = await prepared(owner, readGuide, false)
  const now = monday + 8
  const view = await reviewProjectReturn(store, owner, goal, now)
  expect((await store.load(owner)).book.preparations![0]!.selected).toEqual([2, 4])
  expect(view?.materials).toEqual([])
  for (const edit of [{ note, position: 1 }, { note: ' ' }, { note: '一\n二' }, {}])
    expect(await editProjectReturn(store, owner, view!, edit, now)).toBe(false)
  expect(await editProjectReturn(store, owner, view!, { note }, now)).toBe(true)
  expect(await editProjectReturn(store, owner, view!, null, now)).toBe(false)
  const current = await reviewProjectReturn(store, owner, goal, now)
  expect(current?.saved?.note).toBe(note)
  const other = await prepared('other', readGuide, false)
  expect(await editProjectReturn(other, 'other', view!, { note }, now)).toBe(false)
  expect(await editProjectReturn(store, owner, current!, null, now)).toBe(true)
  const message = await wake(store, owner, tonight, choose)
  expect(message).toContain(step)
  expect(message).not.toContain(note)
  expect(message).not.toContain(office)
})

it('本人改写问题后今晚不想做，次日晚只带回新的问题，不沿用已去掉的来源', async () => {
  const store = memory(await left())
  const now = tonight - 1
  const view = await reviewProjectReturn(store, owner, goal, now)
  const revised = '还要带照片吗？'
  expect(await editProjectReturn(store, owner, view!, { note: revised }, now)).toBe(true)
  const setting = await reviewInitiative(store, owner, goal, now)
  expect(
    await editInitiative(store, owner, setting!, { mode: 'quiet', until: nextNight }, now),
  ).toBe(true)
  const ask = vi.fn(choose)
  const sent = await advance(store, owner, tonight, nextNight, ask)
  expect(sent).toEqual([[nextNight, expect.stringContaining(revised)]])
  expect(sent[0]![1]).not.toContain(note)
  expect(sent[0]![1]).not.toContain(office)
  expect(ask).toHaveBeenCalledTimes(1)
})

it('今晚只剩十九分钟，下一晚才能接上。换一个步骤也不借上一条留话', async () => {
  const b = await left()
  b.facts.windows[0]!.end = tonight + 19
  const store = memory(b)
  const ask = vi.fn(choose)
  expect(await advance(store, owner, tonight, nextNight, ask)).toEqual([
    [nextNight, expect.stringContaining(note)],
  ])
  expect(ask).toHaveBeenCalledTimes(1)
  const { book } = await store.load(owner)
  book.facts.windows.push({ start: nextNight + 60, end: nextNight + 90 })
  book.projectReturns = b.projectReturns!
  const next = memory(book)
  await agree(next, owner, nextNight + 1, '填写报名表')
  expect((await reviewProjectReturn(next, owner, goal, nextNight + 2))?.saved).toBeNull()
  const sent = await wake(next, owner, nextNight + 60, choose)
  expect(sent).toContain('填写报名表')
  expect(sent).not.toContain(note)
  expect(sent).not.toContain(office)
})

it('判断中途删掉留话，迟到的结果不写入，也不再占用这次判断', async () => {
  const store = memory(await left())
  const ask = vi.fn(async () => {
    const view = await reviewProjectReturn(store, owner, goal, tonight)
    expect(await editProjectReturn(store, owner, view!, null, tonight)).toBe(true)
    return choose()
  })
  expect(await wake(store, owner, tonight, ask)).toBeUndefined()
  expect(await wake(store, owner, tonight + 1, ask)).toBeUndefined()
  expect((await store.load(owner)).book.state.contacts).toHaveLength(1)
  expect(ask).toHaveBeenCalledTimes(1)
})
