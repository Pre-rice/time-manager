import { expect, it, vi } from 'vitest'
import { receiveByResponsibility, type Store } from '../../src/agent-core/durable'
import {
  answerProjectStep,
  reviewProjectOffer,
  reviewProjectReply,
} from '../../src/agent-core/projectDiscussion'
import { reviewProjectQuestion, suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { advance, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import { projectReplies } from './projectSteps'
import { score } from './score'

const owner = '甲'
const goal = 'film'
const chosen = '片头选好了，明天再一起想下一步吧。'
const pending = '片头还没选，明天再一起想下一步吧。'
const now = tomorrow - 60
const request = { owner, goal, id: 'next', text: '接着昨天的继续吧。', until: tomorrow + 30 }
const model = async () => ({ kind: 'offer', step: '给片头的镜头排个顺序', minutes: 10, cite: 1 })

it('四段隔天对照分别计算路径，收件失败不能记作主动静默', async () => {
  const rows: object[] = []
  const ask = vi.fn(async (_: string, input: string) =>
    JSON.parse(input).本人原话
      ? model()
      : { date: false, scope: 'current', follow: { kind: 'report', status: 'finished' } },
  )
  await projectReplies(ask, (row) => rows.push(row))
  expect(ask).toHaveBeenCalledTimes(8)
  expect(score('projectReplies', rows)).toMatchObject({
    routeMatches: 3,
    unreached: 0,
    quality: '待逐条核对',
  })
  const invalid: object[] = []
  await projectReplies(
    async () => ({}),
    (row) => invalid.push(row),
  )
  expect(score('projectReplies', invalid)).toMatchObject({ routeMatches: 0, unreached: 0 })
})

async function reply(s: Store, user: string, id: string, text: string, at: number) {
  const { book } = await s.load(user)
  const invitation = book.state.contacts[0]!.invitation!
  await receiveByResponsibility(
    s,
    { owner: user, id, text, focus: goal, replyToInvitation: invitation },
    at,
    async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
  )
}
async function setup(text = chosen, user = owner) {
  const s = memory(await project(user))
  await advance(s, user, monday, evening)
  await reply(s, user, 'yesterday', text, evening + 5)
  const view = await reviewProjectReply(s, user, goal, now)
  expect(view).toMatchObject({ step: '选出片头的三个镜头', replies: [{ text, at: evening + 5 }] })
  const { book } = await s.load(user)
  return { s: memory(JSON.parse(JSON.stringify(book))), resume: view!.ref }
}

it.each([chosen, pending])(
  '模型把一步读成整个项目已完成，仍保留项目、原询问和本人原话。%s',
  async (text) => {
    const b = await project(owner)
    b.facts.checkIns = [
      {
        id: 'q',
        matterId: goal,
        topic: 'finished',
        stop: 'finished',
        original: '明天问我短片有没有全部做完',
        start: tomorrow,
        end: tomorrow + 30,
      },
    ]
    const s = memory(b)
    await advance(s, owner, monday, evening)
    const invitation = (await s.load(owner)).book.state.contacts[0]!.invitation!
    const answer = await receiveByResponsibility(
      s,
      { owner, id: 'step', text, focus: goal, replyToInvitation: invitation },
      evening + 1,
      async () => ({
        date: false,
        scope: 'current',
        follow: { kind: 'report', status: 'finished' },
      }),
    )
    expect(answer.reply).toContain('整个项目的进度没有改动')
    const { book } = await s.load(owner)
    expect(book.facts.progress?.length ?? 0).toBe(0)
    expect((await reviewProjectReply(s, owner, goal, now))?.replies[0]?.text).toBe(text)
    expect(await advance(s, owner, evening + 2, tomorrow)).toEqual([
      [tomorrow, expect.stringContaining('做完了吗')],
    ])
  },
)

it.each([chosen, pending])(
  '同一句“继续吧”沿所选回复接上前一步，需另行答应才会再邀。%s',
  async (text) => {
    const { s, resume } = await setup(text)
    const step = text === chosen ? '给片头的镜头排个顺序' : '从素材里选三个镜头'
    const answer = await suggestProjectStep(s, { ...request, resume }, now, async (_, input) => {
      const data = JSON.parse(input)
      expect(data.上次约定的一步).toBe('选出片头的三个镜头')
      expect(data.本人原话).toEqual([text, request.text])
      expect(data.依据[0].原文).toBe(text)
      expect(input).not.toContain(resume)
      return { ...(await model()), step }
    })
    if (answer.kind !== 'offer') throw Error('未形成下一步')
    const { offer } = answer
    expect(offer.basis).toMatchObject({ kind: '本人原话', text, step: '选出片头的三个镜头' })
    const { book } = await s.load(owner)
    expect(JSON.stringify(book.stepDrafts)).not.toContain(text)
    expect(book.facts.progress?.length ?? 0).toBe(0)
    expect(await advance(memory(book), owner, now, tomorrow)).toEqual([])
    const restart = memory(book)
    const accept = { owner, id: 'yes', text: '好', replyTo: offer.discussion.terms.id }
    expect(
      await answerProjectStep(restart, offer, accept, null, null, now + 1, async () => ({
        answer: 'accept',
      })),
    ).toBe('needsPermission')
    expect(
      await answerProjectStep(
        restart,
        offer,
        accept,
        { matterId: goal, when: 'free' },
        null,
        now + 1,
        async () => ({ answer: 'accept' }),
      ),
    ).toBe('accept')
    expect(await reviewProjectReply(restart, owner, goal, now + 2)).toBeUndefined()
    expect(await advance(restart, owner, now + 2, tomorrow)).toEqual([
      [tomorrow, expect.stringContaining(step)],
    ])
  },
)

it('未选回复的普通讨论不读历史。换账号、改原话或换项目不能沿用引用', async () => {
  const { s, resume } = await setup()
  const other = await setup(chosen, '乙')
  const ask = vi.fn(model)
  const { book } = await s.load(owner)
  book.receipts[0]!.turn.text = pending
  expect(await suggestProjectStep(memory(book), { ...request, resume }, now, ask)).toEqual({
    kind: 'stale',
  })
  expect(await suggestProjectStep(other.s, { ...request, owner: '乙', resume }, now, ask)).toEqual({
    kind: 'stale',
  })
  expect(await suggestProjectStep(s, { ...request, goal: 'other', resume }, now, ask)).toEqual({
    kind: 'stale',
  })
  expect(ask).not.toHaveBeenCalled()
  const ordinary = vi.fn(async (_: string, input: string) => {
    expect(input).not.toContain(chosen)
    expect(input).not.toContain('选出片头')
    return { kind: 'quiet' }
  })
  await suggestProjectStep(s, request, now, ordinary)
  expect(ordinary).toHaveBeenCalledOnce()
})

it('追问跨重启沿用同一条回复，改口后旧问题和旧建议都不能继续', async () => {
  const { s, resume } = await setup()
  const result = await suggestProjectStep(s, { ...request, resume }, now, async () => ({
    kind: 'clarify',
    question: '镜头按什么顺序？',
  }))
  expect(result.kind).toBe('clarify')
  const restored = memory((await s.load(owner)).book)
  const follow = { ...request, replyTo: request.id, id: 'after', text: '按时间。' }
  const ask = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).本人原话).toEqual([chosen, request.text, follow.text])
    return model()
  })
  const next = await suggestProjectStep(restored, follow, now + 1, ask)
  if (next.kind !== 'offer') throw Error('没接上追问')
  for (const store of [s, restored]) {
    await reply(store, owner, 'correct', pending, now + 2)
    expect((await reviewProjectReply(store, owner, goal, now + 3))?.replies.at(-1)?.text).toBe(
      pending,
    )
    expect(await reviewProjectQuestion(store, owner, goal, now + 3)).toBeUndefined()
    expect(await reviewProjectOffer(store, owner, now + 3, goal)).toBeUndefined()
  }
  expect(await suggestProjectStep(s, follow, now + 3, ask)).toEqual({ kind: 'stale' })
  const accept = { owner, id: 'yes', text: '好', replyTo: next.offer.discussion.terms.id }
  expect(
    await answerProjectStep(
      restored,
      next.offer,
      accept,
      { matterId: goal, when: 'free' },
      null,
      now + 3,
      ask,
    ),
  ).toBe('stale')
  expect(ask).toHaveBeenCalledOnce()
})

it('连续补充和致谢不覆盖前文，选中的整段跨重启可引用第二句，不混入另一会话', async () => {
  const first = '三个镜头选了两个，缺收尾。'
  const second = '最后一个用夜景。'
  const { s, resume } = await setup(first)
  await reply(s, owner, 'more', second, evening + 6)
  await reply(s, owner, 'ok', '谢谢', evening + 6)
  const { book } = await s.load(owner)
  const view = await reviewProjectReply(s, owner, goal, now)
  expect(view?.replies.map((r) => r.text)).toEqual([first, second, '谢谢'])
  const ask = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).本人原话).toEqual([first, second, '谢谢', request.text])
    return { ...(await model()), step: '挑出一个夜景镜头', cite: 2 }
  })
  expect(await suggestProjectStep(s, { ...request, resume }, now, ask)).toEqual({ kind: 'stale' })
  const restored = memory(book)
  const next = await suggestProjectStep(restored, { ...request, resume: view!.ref }, now, ask)
  expect(next).toMatchObject({ kind: 'offer', offer: { basis: { text: second, at: evening + 6 } } })
  expect(ask).toHaveBeenCalledOnce()
  const separate = structuredClone(book)
  separate.receipts[0]!.turn.conversation = 'private'
  expect(
    (await reviewProjectReply(memory(separate), owner, goal, now))?.replies.map((r) => r.text),
  ).toEqual([second, '谢谢'])
})

it('选中回复后，在途提议不能盖过本人最新改口', async () => {
  const { s, resume } = await setup()
  const result = await suggestProjectStep(s, { ...request, resume }, now, async () => {
    await reply(s, owner, 'correct', pending, now)
    return model()
  })
  expect(result.kind).toBe('stale')
  expect(await reviewProjectOffer(s, owner, now, goal)).toBeUndefined()
})
