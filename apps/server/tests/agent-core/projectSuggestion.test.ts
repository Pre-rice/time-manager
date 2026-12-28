import { expect, it, vi } from 'vitest'
import { receiveByResponsibility, wake, type Store } from '../../src/agent-core/durable'
import {
  answerProjectStep,
  openReturnMaterial,
  reviewProjectOffer,
} from '../../src/agent-core/projectDiscussion'
import { reviewProjectQuestion, suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { review } from '../../src/agent-core/review'
import { choose } from './conditions'
import { memory, monday } from './direct'
import { office, proof, readGuide } from './preparation'
import { goal, researched, tonight } from './projectReturn'
import { at } from './week'

const owner = 'student'
const now = monday + 7
const request = { owner, goal, id: 'idea', position: 1, text: '那从哪里开始好？', until: at(18, 0) }
const pick = { kind: 'offer', preparation: '问题', minutes: 12, cite: 1 }
const step = '写下还需要向对方确认的问题'
const model = async () => pick
const load = async (s: Store) => (await s.load(owner)).book
async function propose(store: Store) {
  const result = await suggestProjectStep(store, request, now, model)
  if (result.kind !== 'offer') throw Error('没有形成提议')
  const reply = { owner, id: 'approve', text: '好', replyTo: result.offer.discussion.terms.id }
  return { reply, offer: result.offer }
}

it('只有本人选的转达进入建议。提出一步后重启，答应前没有联系，答应后按提议的时长试排', async () => {
  const s = await researched()
  const before = await load(s)
  const ask = vi.fn(async (_system: string, input: string) => {
    const data = JSON.parse(input)
    expect(data.依据).toEqual([{ 编号: 1, 来源: office, 原文: proof }])
    expect(data.最长空档分钟).toBe(30)
    expect(input).not.toContain('今年无须到场报名')
    expect(input).not.toContain(step)
    expect(input).not.toContain(owner)
    return pick
  })
  const result = await suggestProjectStep(s, request, now, ask)
  if (result.kind !== 'offer') throw Error('未形成提议')
  const { offer } = result
  expect(offer.basis).toMatchObject({
    kind: '已转达',
    position: 1,
    text: proof,
    source: office,
    before: [],
    after: [],
    preparation: '问题',
  })
  expect(offer.discussion.terms).toMatchObject({
    step,
    minutes: 12,
    until: request.until,
    when: 'free',
  })
  const b = await load(s)
  expect(b.facts.invitations).toBeUndefined()
  const restart = memory(JSON.parse(JSON.stringify(b)))
  expect(await reviewProjectOffer(restart, owner, now + 1)).toEqual(offer)
  expect(await wake(memory(b), owner, tonight, ask)).toBeUndefined()
  expect(await suggestProjectStep(restart, request, now + 1, ask)).toEqual({ kind: 'stale' })
  expect(ask).toHaveBeenCalledTimes(1)
  const ordinary = vi.fn(async () => ({ kind: 'quiet', reason: '无事' }))
  await review({ ...b.state, next: now + 1 }, b.facts, now + 1, ordinary)
  expect(ordinary).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(ordinary.mock.calls)).not.toContain(step)
  const reply = { owner, id: 'agree', replyTo: offer.discussion.terms.id, text: '好啊' }
  expect(
    await answerProjectStep(
      restart,
      offer,
      reply,
      offer.discussion.terms,
      { position: 1 },
      now + 2,
      async () => ({ answer: 'accept' }),
    ),
  ).toBe('accept')
  const sent = await wake(restart, owner, tonight, choose)
  expect(sent).toContain('12 分钟' + step)
  expect(sent).toContain(office)
  expect((await openReturnMaterial(restart, owner, 2, tonight))?.text).toContain(proof)
  const after = await load(restart)
  expect(after.state.readings).toEqual(before.state.readings)
  expect(after.facts.bookings).toEqual(before.facts.bookings)
  expect(after.facts.matters).toEqual(before.facts.matters)
})

it('创作项目无需资料。追问一次后跨进程按本人最新回答提出不同的一步，不重问背景', async () => {
  const b = await load(await researched())
  b.facts.matters[0]!.title = '旅行短片'
  b.state.contacts = []
  b.facts.grants = []
  delete b.preparations
  const start = {
    owner,
    goal,
    id: 'start',
    text: '两条片子都没剪，今天想先做一条。',
    until: request.until,
  }
  const question = '这次想先剪哪条？'
  const first = memory(b)
  expect(
    await suggestProjectStep(first, start, now, async () => ({ kind: 'clarify', question })),
  ).toEqual({ kind: 'clarify', question, replyTo: 'start' })
  const store = memory(await load(first))
  const reply = {
    ...start,
    id: 'reply',
    replyTo: 'start',
    text: '改主意了，海边那条已剪好，今天只做雪山。',
  }
  const ask = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input)).toMatchObject({
      本人原话: [start.text, reply.text],
      上次追问: question,
    })
    expect(input).not.toContain(office)
    return { kind: 'offer', step: '从雪山素材里挑出开场镜头', minutes: 15, cite: 2 }
  })
  expect((await suggestProjectStep(store, { ...reply, goal: 'other' }, now + 1, ask)).kind).toBe(
    'stale',
  )
  expect((await suggestProjectStep(store, { ...reply, position: 1 }, now + 1, ask)).kind).toBe(
    'stale',
  )
  expect(await suggestProjectStep(store, reply, now + 2, ask)).toMatchObject({
    kind: 'offer',
    offer: {
      basis: { kind: '本人原话', text: reply.text },
      discussion: { terms: { minutes: 15 } },
    },
  })
  expect(ask).toHaveBeenCalledTimes(1)
})

it('跨日找回原问，按新空档商量。项目变更或材料到期则不能复用原问', async () => {
  const store = await researched(owner, async (q) => ({
    ...(await readGuide(q)),
    validUntil: tonight,
  }))
  const question = '资格证明是否已经办好？'
  await suggestProjectStep(store, request, now, async () => ({ kind: 'clarify', question }))
  const b = await load(store)
  b.facts.windows = [{ start: tonight, end: tonight + 13 }]
  b.facts.version++
  const restart = memory(b)
  const tomorrow = now + 1440
  const q = await reviewProjectQuestion(restart, owner, goal, tomorrow)
  expect(q).toEqual({ question, replyTo: request.id, until: request.until })
  const reply = { owner, goal, id: 'reply', text: '还没办', replyTo: q!.replyTo, until: q!.until }
  const ask = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input)).toMatchObject({
      最长空档分钟: 13,
      上次追问: question,
      依据: [{ 原文: proof }],
    })
    return pick
  })
  expect(await reviewProjectQuestion(memory(b), owner, goal, tonight)).toBeUndefined()
  expect((await suggestProjectStep(memory(b), reply, tonight, ask)).kind).toBe('stale')
  expect((await suggestProjectStep(restart, reply, tomorrow, ask)).kind).toBe('offer')
  expect(await reviewProjectQuestion(restart, owner, goal, tomorrow)).toBeUndefined()
  b.facts.matters[0]!.title = '新项目'
  expect((await suggestProjectStep(memory(b), reply, tomorrow, ask)).kind).toBe('stale')
  expect(ask).toHaveBeenCalledTimes(1)
})

it('同一周交替商量两件事。课程临时加作业，答应剪片不顶掉报名，撤权仅使报名建议失效', async () => {
  const b = await load(await researched())
  b.facts.matters.push({ id: 'film', title: '旅行短片', due: null, remaining: null, done: false })
  const store = memory(b)
  const film = {
    id: 'film-start',
    owner,
    goal: 'film',
    until: request.until,
    text: '两条片子想先剪好一条。',
  }
  for (const [subject, question] of [
    [request, '证明办了吗？'],
    [film, '剪哪条？'],
  ] as const) {
    expect(
      (await suggestProjectStep(store, subject, now, async () => ({ kind: 'clarify', question })))
        .kind,
    ).toBe('clarify')
  }
  const later = now + 1440
  const restart = memory(await load(store))
  const next = async (goal: string, id: string, text: string, minutes: number) => {
    const q = await reviewProjectQuestion(restart, owner, goal, later)
    expect(q?.question).toBe(goal === 'film' ? '剪哪条？' : '证明办了吗？')
    const result = await suggestProjectStep(
      restart,
      { owner, goal, id, text, replyTo: q!.replyTo, until: q!.until },
      later,
      async (_, input) => {
        expect(input.includes(office)).toBe(goal !== 'film')
        return goal === 'film'
          ? { kind: 'offer', step: '挑出海边开场的三个镜头', minutes, cite: 2 }
          : { ...pick, minutes }
      },
    )
    if (result.kind !== 'offer') throw Error('无法继续项目')
    return result.offer
  }
  const camp = await next(goal, 'camp-answer', '还没办。', 12)
  const movie = await next('film', 'movie-answer', '海边。', 8)
  expect((await load(restart)).facts).toEqual(b.facts)
  expect(await reviewProjectOffer(restart, owner, later)).toBeUndefined()
  const updated = await load(restart)
  updated.facts.version++
  updated.facts.windows = updated.facts.windows.slice(0, 1)
  const report = { id: 'r', minutes: 18 }
  updated.facts.matters.push({
    id: 'report',
    title: '报告',
    due: tonight + 30,
    done: false,
    remaining: [report],
  })
  const atWeek = now + 7 * 1440
  const week = memory(updated)
  expect(await reviewProjectOffer(week, owner, atWeek, goal)).toEqual(camp)
  expect(await reviewProjectOffer(week, owner, atWeek, 'film')).toEqual(movie)
  const done = structuredClone(updated)
  done.facts.progress = [
    { turn: 'correction', matterId: goal, status: 'finished', at: atWeek, blocks: [] },
  ]
  expect(await reviewProjectOffer(memory(done), owner, atWeek)).toBeUndefined()
  expect(await reviewProjectOffer(memory(done), owner, atWeek, goal)).toBeUndefined()
  expect(await reviewProjectOffer(memory(done), owner, atWeek, 'film')).toEqual(movie)
  const reply = { owner, id: 'ok', text: '好', replyTo: movie.discussion.terms.id }
  const agree = vi.fn(async () => ({ answer: 'accept' }))
  expect(
    await answerProjectStep(week, camp, reply, camp.discussion.terms, null, atWeek, agree),
  ).toBe('stale')
  report.minutes = 23
  expect(
    await answerProjectStep(
      memory(updated),
      movie,
      reply,
      movie.discussion.terms,
      null,
      atWeek,
      agree,
    ),
  ).toBe('stale')
  report.minutes = 18
  expect(
    await answerProjectStep(week, movie, reply, movie.discussion.terms, null, atWeek, agree),
  ).toBe('accept')
  expect(agree).toHaveBeenCalledTimes(1)
  expect(await reviewProjectOffer(week, owner, atWeek + 1, goal)).toEqual(camp)
  const revoked = await load(week)
  revoked.facts.grants = []
  revoked.facts.version++
  const last = memory(revoked)
  expect(await reviewProjectOffer(last, owner, atWeek + 2, goal)).toBeUndefined()
  expect((await load(last)).facts.invitations?.map((i) => i.matterId)).toEqual(['film'])
})

it('本人看到的主动联系条件在答复判断期间到期，不能按旧展示建立新约定', async () => {
  const b = await load(await researched())
  b.facts.initiative = [{ goal, mode: 'quiet', at: now, until: now + 2 }]
  const store = memory(b)
  const { offer, reply } = await propose(store)
  expect(offer.discussion.terms.original).toContain('主动邀请暂停')
  const ask = vi.fn(async () => ({ answer: 'accept' }))
  expect(
    await answerProjectStep(
      store,
      offer,
      reply,
      offer.discussion.terms,
      null,
      now + 1,
      ask,
      () => now + 2,
    ),
  ).toBe('stale')
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await load(store)).facts.invitations).toBeUndefined()
})

it('有来源的追问不能解绑来源。第二次仍想问就停止，不编造可接受的提议', async () => {
  const store = await researched()
  const ask = vi.fn(async () => ({ kind: 'clarify', question: '资格证明已经办了吗？' }))
  const first = await suggestProjectStep(store, request, now, ask)
  expect(first.kind).toBe('clarify')
  const reply = {
    owner,
    goal,
    id: 'more',
    text: '正在申请。',
    replyTo: request.id,
    until: request.until,
  }
  expect((await suggestProjectStep(store, reply, now + 1, ask)).kind).toBe('invalid')
  expect((await suggestProjectStep(store, { ...reply, id: 'again' }, now + 2, ask)).kind).toBe(
    'stale',
  )
  expect(ask).toHaveBeenCalledTimes(2)
  expect(await reviewProjectOffer(store, owner, now + 3)).toBeUndefined()
})

it.each(['offer', 'clarify'])(
  '同一分钟另聊的项目不影响资料草稿，同一项目有后文就不再沿用 %s',
  async (kind) => {
    const b = await load(await researched())
    b.facts.matters.push({ id: 'film', title: '旅行短片', due: null, remaining: null, done: false })
    const store = memory(b)
    const question = { kind: 'clarify', question: '资格证明办好了吗？' }
    const result = await suggestProjectStep(store, request, now, async () =>
      kind === 'offer' ? pick : question,
    )
    expect(result.kind).toBe(kind)
    const review = async () =>
      kind === 'offer'
        ? reviewProjectOffer(store, owner, now, goal)
        : reviewProjectQuestion(store, owner, goal, now)
    const update = (focus: string, text: string) =>
      receiveByResponsibility(store, { owner, focus, id: focus, text }, now, async () => ({
        date: false,
        scope: 'current',
        follow: { kind: 'none' },
      }))
    await update('film', '样片已拿到。')
    expect(await review()).toBeDefined()
    await update(goal, '资格证明我已拿到。')
    expect(await review()).toBeUndefined()
    const ask = vi.fn(async () => pick)
    if (result.kind === 'offer') {
      const reply = { id: 'ok', owner, replyTo: result.offer.discussion.terms.id, text: '好' }
      expect(
        await answerProjectStep(
          store,
          result.offer,
          reply,
          result.offer.discussion.terms,
          null,
          now,
          ask,
        ),
      ).toBe('stale')
    } else {
      expect(
        (
          await suggestProjectStep(
            store,
            { owner, goal, id: 'reply', text: '拿到了', until: request.until, replyTo: request.id },
            now,
            ask,
          )
        ).kind,
      ).toBe('stale')
    }
    expect(ask).not.toHaveBeenCalled()
  },
)

it('资料草稿重开时不能丢掉来源、缺少准备类型或把现有步骤换个类型', async () => {
  const s = await researched()
  await propose(s)
  for (const change of ['丢来源', '旧草稿', '换类型']) {
    const b = await load(s)
    const draft = b.stepDrafts![0]!
    if (draft.result.kind !== 'offer') throw Error('缺少提议')
    if (change === '丢来源') {
      delete draft.source
      draft.result.quote = '伪装成本人原话'
    } else if (change === '旧草稿') delete draft.result.preparation
    else draft.result.preparation = '时间'
    expect(await reviewProjectOffer(memory(b), owner, now, goal)).toBeUndefined()
  }
})

it.each([
  { kind: 'offer', step: '网上下载资格证明，不用去服务中心', minutes: 12, cite: 1 },
  { kind: 'offer', step: '列出柜台的办理地点和取件时间', minutes: 12, cite: 1 },
  { ...pick, step: '网上下载资格证明' },
  { ...pick, preparation: '__proto__' },
  { ...pick, cite: 2 },
  { ...pick, minutes: 31 },
  { ...pick, minutes: 0 },
  { ...pick, step: '一\n二' },
  { ...pick, until: tonight },
  { ...pick, notify: true },
  { ...pick, kind: 'send' },
  '截断',
])('编号、时长、范围或格式无法核对，不替模型修补 %j', async (answer) => {
  const s = await researched()
  expect(await suggestProjectStep(s, request, now, async () => answer)).toEqual({ kind: 'invalid' })
  expect(await reviewProjectOffer(s, owner, now)).toBeUndefined()
  expect((await load(s)).facts.discussion).toBeUndefined()
})

it('即使有空档，不能挤掉当晚必须完成的工作', async () => {
  const b = await load(await researched())
  b.facts.windows = b.facts.windows.slice(0, 1)
  b.facts.matters.push({
    id: 'paper',
    title: '报告',
    due: tonight + 30,
    done: false,
    remaining: [{ id: 'p', minutes: 22 }],
  })
  const store = memory(b)
  const ask = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).最长空档分钟).toBe(8)
    return { ...pick, minutes: 8 }
  })
  expect((await suggestProjectStep(store, request, now, ask)).kind).toBe('offer')
  expect(await suggestProjectStep(memory(b), request, now, model)).toEqual({ kind: 'invalid' })
  b.facts.matters[1]!.remaining![0]!.minutes = 30
  expect(await suggestProjectStep(memory(b), request, now, ask)).toEqual({ kind: 'noTime' })
  expect(ask).toHaveBeenCalledTimes(1)
})

it('本人已经报完、来源未转达或还在等改口时不问模型，也不绕过限制改从标题推测', async () => {
  const b = await load(await researched())
  const ask = vi.fn(model)
  const done = structuredClone(b)
  done.facts.progress = [{ turn: 'done', matterId: goal, status: 'finished', at: now, blocks: [] }]
  expect((await suggestProjectStep(memory(done), request, now, ask)).kind).toBe('quiet')
  expect(
    (await suggestProjectStep(await researched(owner, readGuide, false), request, now, ask)).kind,
  ).toBe('stale')
  b.inbox.push({
    at: now,
    version: b.facts.version,
    turn: { id: 'stop', owner, text: '我不去了。' },
  })
  expect((await suggestProjectStep(memory(b), request, now, ask)).kind).toBe('stale')
  expect(ask).not.toHaveBeenCalled()
})

it('本人拒绝后重放旧请求不重提，只有新问题可以重新商量', async () => {
  const store = await researched()
  const { offer, reply } = await propose(store)
  expect(
    await answerProjectStep(
      store,
      offer,
      { ...reply, text: '算了' },
      null,
      null,
      now + 1,
      async () => ({ answer: 'decline' }),
    ),
  ).toBe('decline')
  const restart = memory(await load(store))
  const ask = vi.fn(model)
  expect((await suggestProjectStep(restart, request, now + 2, ask)).kind).toBe('stale')
  expect(await reviewProjectOffer(restart, owner, now + 2)).toBeUndefined()
  expect(
    (
      await suggestProjectStep(
        restart,
        { ...request, id: 'later', text: '我改主意了，还是先想想要问什么。' },
        now + 3,
        ask,
      )
    ).kind,
  ).toBe('offer')
  expect(ask).toHaveBeenCalledTimes(1)
})

it('判断期间空档已缩短，原本刚好放得下的一步不能再提议', async () => {
  const b = await load(await researched())
  b.facts.windows = [{ start: now, end: now + pick.minutes }]
  const store = memory(b)
  let clock = now
  const result = await suggestProjectStep(
    store,
    request,
    now,
    async () => {
      clock++
      return pick
    },
    () => clock,
  )
  expect(result.kind).toBe('noTime')
  expect(await reviewProjectOffer(store, owner, clock)).toBeUndefined()
})

it('并发争同一句只问一次。进度在途更正，迟到的建议不能覆盖', async () => {
  const store = await researched()
  const ask = vi.fn(async () => {
    const { revision, book } = await store.load(owner)
    book.facts.matters[0]!.done = true
    book.facts.version++
    await store.save(owner, revision, book)
    return pick
  })
  const run = () => suggestProjectStep(store, request, now, ask)
  expect(await Promise.all([run(), run()])).toEqual([{ kind: 'stale' }, { kind: 'stale' }])
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await load(store)).facts.discussion).toBeUndefined()
})

it('材料失效后不能答应先前展示的提议，期间过期也不能保存；本人仍可另起不依赖材料的讨论', async () => {
  for (const time of [now + 1, now + 2]) {
    const store = await researched(owner, async (q) => ({
      ...(await readGuide(q)),
      validUntil: time,
    }))
    const { reply, offer } = await propose(store)
    const ask = vi.fn(async () => ({ answer: 'accept' }))
    expect(
      await answerProjectStep(
        store,
        offer,
        reply,
        offer.discussion.terms,
        null,
        now + 1,
        ask,
        () => now + 2,
      ),
    ).toBe('stale')
    expect(ask).toHaveBeenCalledTimes(time === now + 1 ? 0 : 1)
    expect((await load(store)).facts.invitations).toBeUndefined()
    expect(await reviewProjectOffer(store, owner, now + 2)).toBeUndefined()
    const fresh = { owner, goal, id: 'new', text: '只想梳理动机。', until: request.until }
    expect(
      (
        await suggestProjectStep(store, fresh, now + 3, async () => ({
          kind: 'offer',
          minutes: 12,
          cite: 1,
          step: '写下两条报名理由',
        }))
      ).kind,
    ).toBe('offer')
  }
})

it('静默、服务失败或响应过期均不产生邀请，重放原句不自动补问', async () => {
  for (const mode of ['quiet', 'error', 'late']) {
    const store = await researched()
    let clock = now
    const ask = vi.fn(async () => {
      if (mode === 'error') throw Error('专用模型不可用')
      if (mode === 'late') clock += 5
      return { kind: 'quiet' }
    })
    const p = suggestProjectStep(store, request, now, ask, () => clock)
    if (mode === 'error') await expect(p).rejects.toThrow('专用模型不可用')
    else expect((await p).kind).toBe(mode === 'late' ? 'stale' : 'quiet')
    expect((await suggestProjectStep(memory(await load(store)), request, clock, ask)).kind).toBe(
      'stale',
    )
    expect(ask).toHaveBeenCalledTimes(1)
    expect((await load(store)).facts.discussion).toBeUndefined()
  }
})
