import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, wake, type Book, type Store } from '../../src/agent-core/durable'
import { inboxStatus, stopPreparation } from '../../src/agent-core/handoff'
import {
  answerProjectStep,
  reviewPreparedMaterials,
  reviewProjectOffer,
} from '../../src/agent-core/projectDiscussion'
import { reviewProjectQuestion, suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { memory, monday } from './direct'
import { pair } from './openConversation'
import { advancePreparation, choose, guide, office, proof, readGuide, release } from './preparation'
import { commissioned, goal, researched, tonight } from './projectReturn'

const owner = 'student'
const now = monday + 7
const request = { owner, goal, id: 'start', text: '先从哪里开始？', until: tonight + 30 }
const pick = { kind: 'offer', preparation: '问题', minutes: 10, cite: 4 }
const book = async (s: Store) => (await s.load(owner)).book
const view = (s: Store, at = now) => reviewPreparedMaterials(s, owner, goal, at)

it.each([false, true])(
  '直接叫停已结束的委托后，刷新原授权也不能继续用旧资料。允许转达=%s',
  async (notify) => {
    const store = await researched(owner, readGuide, notify)
    const saved = await book(store)
    const form = (await inboxStatus(store, owner, now)).preparations[0]!.stop!
    expect(form).toMatchObject({ owner, matterId: goal, edition: '2027年', title: '冬令营' })
    const ref = notify ? { position: 1 } : { retained: (await view(store))[0]!.reference.retained }
    const result = await suggestProjectStep(store, { ...request, ...ref }, now, async () => ({
      ...pick,
      cite: notify ? 1 : 4,
    }))
    expect(result.kind).toBe('offer')
    expect(await stopPreparation(store, owner, { ...form, owner: '乙' }, now)).toBe(false)
    expect(await stopPreparation(store, owner, { ...form, confirmation: '更早' }, now)).toBe(false)
    expect(await stopPreparation(store, owner, form, now)).toBe(true)
    expect(await stopPreparation(store, owner, form, now)).toBe(false)
    const b = await book(store)
    b.facts.grants = structuredClone(saved.facts.grants)
    b.facts.version++
    const restart = memory(b)
    const status = (await inboxStatus(restart, owner, now + 1)).preparations[0]!
    expect(status).toMatchObject({ status: 'ended', reason: '本人已叫停' })
    expect(status.stop).toBeUndefined()
    expect(await view(restart, now + 1)).toEqual([])
    expect(await reviewProjectOffer(restart, owner, now + 1)).toBeUndefined()
    const ask = vi.fn(async () => pick)
    expect(
      (await suggestProjectStep(restart, { ...request, ...ref, id: 'again' }, now + 1, ask)).kind,
    ).toBe('stale')
    expect(ask).not.toHaveBeenCalled()
    expect(b.state.readings).toEqual(saved.state.readings)
    expect(b.state.contacts).toEqual(saved.state.contacts)
  },
)

it.each(['查完', '换确认', '换范围', '换原话'])(
  '叫停写入前%s，重读后只停同一次委托',
  async (change) => {
    const s = await commissioned(owner, false)
    const form = (await inboxStatus(s, owner, monday)).preparations[0]!.stop!
    const saved = await book(s)
    expect(JSON.stringify(form)).not.toContain(saved.preparations![0]!.original)
    expect(JSON.stringify(form)).not.toContain(guide)
    const save = vi.fn(s.save).mockImplementationOnce(async (...args) => {
      await advancePreparation(s, owner, choose, readGuide, monday + 6)
      const { book: b, revision } = await s.load(owner)
      const job = b.preparations![0]!
      if (change === '换确认') job.confirmation = '第二次'
      if (change === '换范围') job.scope!.until++
      if (change === '换原话') job.mandate = ['只看提前报名']
      if (change !== '查完') expect(await s.save(owner, revision, b)).toBe(true)
      return s.save(...args)
    })
    const stopped = await stopPreparation(
      { ...s, save },
      owner,
      JSON.parse(JSON.stringify(form)),
      now,
    )
    expect(stopped).toBe(change === '查完')
    expect(save).toHaveBeenCalledTimes(stopped ? 2 : 1)
    expect((await book(s)).preparations![0]!.step).toMatchObject(
      stopped ? { reason: '本人已叫停' } : { retained: true },
    )
  },
)

it('停查与读取交错，只记已经开始的一次，不采用返回的资料', async () => {
  const s = await commissioned(owner)
  const stop = (await inboxStatus(s, owner, monday)).preparations[0]!.stop!
  const read = vi.fn<typeof readGuide>(async (q) => {
    expect(await stopPreparation(s, owner, stop, monday + 1)).toBe(true)
    return readGuide(q)
  })
  expect(await advancePreparation(s, owner, choose, read)).toEqual([])
  expect(read).toHaveBeenCalledOnce()
  const b = await book(s)
  expect(b.state.readings).toHaveLength(1)
  expect(b.preparations![0]).toMatchObject({
    step: { kind: 'end', reason: '本人已叫停' },
    evidence: [],
  })
})

it('本人打开查好的整份资料，不耗次数、不触发联系。只把指定的一份用于讨论，不能带回主动邀请', async () => {
  const s = await researched(owner, readGuide, false)
  const before = await book(s)
  expect(before.state.contacts).toEqual([])
  const [file] = await view(s)
  expect(file!.mandate).toEqual([before.receipts[0]!.turn.text])
  expect(file!.availableUntil).toBe(before.facts.grants[0]!.until)
  expect(file!.quotes.filter((q) => q.selected).map((q) => q.source)).toEqual([guide, office])
  expect(file!.quotes).toHaveLength(4)
  expect(await book(s)).toEqual(before)
  const { retained } = file!.reference
  const quiet = vi.fn(async (_: string, input: string) => {
    expect(input).not.toContain(office)
    return { kind: 'quiet' }
  })
  expect((await suggestProjectStep(s, { ...request, id: 'plain' }, now, quiet)).kind).toBe('quiet')
  for (const invalid of [{ retained: '' }, { retained, position: 1 }, { retained: 'unknown' }])
    expect((await suggestProjectStep(s, { ...request, ...invalid }, now, quiet)).kind).toBe('stale')
  expect(quiet).toHaveBeenCalledTimes(1)
  const question = '你准备申请哪里的证明？'
  const result = await suggestProjectStep(s, { ...request, retained }, now, async (_, input) => {
    expect(JSON.parse(input).依据).toEqual(
      file!.quotes.map((q, i) => ({ 编号: i + 1, 来源: q.source, 原文: q.text })),
    )
    expect(input).not.toContain(retained)
    expect(input).not.toContain(file!.mandate[0]!)
    return { kind: 'clarify', question }
  })
  expect(result.kind).toBe('clarify')
  const restart = memory(JSON.parse(JSON.stringify(await book(s))))
  expect(await reviewProjectQuestion(restart, owner, goal, now + 1)).toMatchObject({ question })
  const reply = { ...request, id: 'reply', replyTo: request.id, text: '本校的。' }
  const replay = memory(await book(restart))
  expect(
    (
      await suggestProjectStep(replay, reply, now + 1, async () => ({
        kind: 'offer',
        step: '不用到场，直接下载',
        minutes: 10,
        cite: 4,
      }))
    ).kind,
  ).toBe('invalid')
  expect(await reviewProjectOffer(replay, owner, now + 1)).toBeUndefined()
  expect((await suggestProjectStep(restart, { ...reply, retained }, now + 1, quiet)).kind).toBe(
    'stale',
  )
  const next = await suggestProjectStep(restart, reply, now + 1, async (_, input) => {
    expect(input).toContain(proof)
    return pick
  })
  if (next.kind !== 'offer') throw Error('未能接着上次的资料讨论')
  const { offer } = next
  expect(offer.basis).toMatchObject({ kind: '本人选用的留存', retained, text: proof })
  expect(offer.materials).toEqual([])
  const accept = (position?: number) =>
    answerProjectStep(
      restart,
      offer,
      {
        owner,
        id: 'agree',
        text: '好',
        replyTo: offer.discussion.terms.id,
      },
      { matterId: goal, when: 'free' },
      position ? { position } : null,
      now + 2,
      async () => ({ answer: 'accept' }),
    )
  expect(await accept(1)).toBe('stale')
  expect(await accept()).toBe('accept')
  expect((await book(restart)).state.readings).toEqual(before.state.readings)
  expect((await book(restart)).state.contacts).toEqual([])
  expect(JSON.stringify((await book(restart)).facts.invitations)).not.toContain(proof)
})

it('选课通知的限定和更正都须呈现。即便所选动作不适用，也不能截掉后文答应', async () => {
  const restriction = '以下要求仅适用于本届新生。'
  const rule = '选课须带学生证到场。'
  const correction = '更正：选课统一网上办理，原到场要求作废。'
  const s = await researched(
    owner,
    async (q) => ({
      ...q,
      kind: 'published',
      paragraphs: q.source === guide ? [restriction, rule] : [correction, '线上办理说明'],
    }),
    false,
  )
  const file = (await view(s))[0]!
  const result = await suggestProjectStep(
    s,
    { ...request, retained: file.reference.retained },
    now,
    async () => ({ ...pick, preparation: '随身物品', cite: 2 }),
  )
  if (result.kind !== 'offer') throw Error('没有复现错误选择')
  const { offer } = result
  expect(offer.basis).toMatchObject({
    before: [{ text: restriction }],
    text: rule,
    after: [{ text: correction }, { text: '线上办理说明' }],
  })
  const saved = await book(s)
  expect(JSON.stringify(saved.stepDrafts)).not.toContain(correction)
  const restart = memory(JSON.parse(JSON.stringify(saved)))
  expect(await reviewProjectOffer(restart, owner, now + 1)).toEqual(offer)
  const agree = vi.fn(async () => ({ answer: 'accept' }))
  const respond = (shown: typeof offer) =>
    answerProjectStep(
      restart,
      shown,
      { owner, id: 'yes', replyTo: offer.discussion.terms.id, text: '好' },
      offer.discussion.terms,
      null,
      now + 1,
      agree,
    )
  const cropped = structuredClone(offer)
  if (cropped.basis?.kind !== '本人选用的留存') throw Error('没有取得留存')
  cropped.basis.after = []
  expect(await respond(cropped)).toBe('stale')
  expect(agree).not.toHaveBeenCalled()
  expect(await respond(offer)).toBe('accept')
  const calls = JSON.stringify(agree.mock.calls)
  for (const line of [restriction, rule, correction]) expect(calls).not.toContain(line)
})

it('撤权、换确认、改动未摘录的更正或旧存档缺校验，不能再打开或答应旧建议', async () => {
  const s = await researched(owner, readGuide, false)
  const { reference } = (await view(s))[0]!
  const input = { ...request, retained: reference.retained }
  expect((await suggestProjectStep(s, input, now, async () => pick)).kind).toBe('offer')
  expect(await reviewProjectOffer(s, owner, now)).toBeDefined()
  const ask = vi.fn(async () => pick)
  const changes: Record<string, (b: Book, p: NonNullable<Book['preparations']>[number]) => void> = {
    撤权: (b) => (b.facts.grants = []),
    换确认: (_, p) => (p.confirmation = 'new'),
    改正文: (_, p) => (p.evidence[0]!.text = '更正，取消办理。'),
    换摘录: (_, p) => (p.selected = [1]),
    换届次: (_, p) => (p.edition = '下一届'),
    旧记录: (_, p) => delete p.selection,
    暂停: (_, p) => (p.hold = '待确认'),
    改名: (b) => (b.facts.matters[0]!.title = '其他活动'),
    停用: (b) => (b.prefs.allowed = false),
    换范围: (b, p) => {
      p.scope!.reads++
      b.facts.grants[0]!.reads++
    },
  }
  for (const [change, alter] of Object.entries(changes)) {
    const b = await book(s)
    alter(b, b.preparations![0]!)
    const other = memory(b)
    expect(await view(other), change).toEqual([])
    expect(await reviewProjectOffer(other, owner, now), change).toBeUndefined()
    expect(
      (await suggestProjectStep(other, { ...input, id: 'again' }, now, ask)).kind,
      change,
    ).toBe('stale')
  }
  expect(ask).not.toHaveBeenCalled()
})

it('思考期间另一份来源过期，迟到的建议不能保存', async () => {
  const s = await researched(
    owner,
    async (q) => ({
      ...q,
      kind: 'published',
      validUntil: q.source === guide ? now + 1 : tonight,
      paragraphs: ['第一段', '第二段'],
    }),
    false,
  )
  const file = (await view(s))[0]!
  expect(file.availableUntil).toBe(now + 1)
  const { retained } = file.reference
  const clock = vi
    .fn()
    .mockReturnValueOnce(now)
    .mockReturnValue(now + 1)
  expect(
    (await suggestProjectStep(s, { ...request, retained }, now, async () => pick, clock)).kind,
  ).toBe('stale')
  expect(await view(s, now + 1)).toEqual([])
  expect((await book(s)).stepDrafts).toEqual([])
})

it('本人只看进度也能分清还在等、已撤权、可打开和已失效。查看不会重查或泄露正文', async () => {
  const b = pair(owner)
  for (const [i, p] of b.preparations!.entries()) {
    p.scope!.reads = i === 0 ? 1 : 2
    p.scope!.until = release + 20
    p.notify = i !== 0
  }
  const s = memory(b)
  await advancePreparation(
    s,
    owner,
    async () => ({ cite: [1] }),
    async (q) =>
      q.matterId === goal
        ? { ...q, kind: 'published', paragraphs: ['相机可提前一周预约。'], validUntil: release + 4 }
        : { ...q, kind: 'pending', availableAt: release + 10 },
    release + 3,
  )
  const snapshot = await book(s)
  const restart = memory(JSON.parse(JSON.stringify(snapshot)))
  const progress = async (store: Store, minute: number) =>
    (await inboxStatus(store, owner, release + minute)).preparations
  const before = await progress(restart, 3)
  expect(before).toMatchObject([
    { matterId: goal, status: 'available', availableUntil: release + 4 },
    { matterId: 'camp', status: 'scheduled', nextCheck: release + 10 },
  ])
  expect(JSON.stringify(before)).not.toContain('相机可提前')
  expect((await progress(restart, 4))[0]).toMatchObject({
    status: 'unavailable',
    reason: expect.stringContaining('过期'),
  })
  expect(await view(restart, release + 4)).toEqual([])
  expect(await book(restart)).toEqual(snapshot)
  snapshot.facts.grants.pop()
  const closed = await progress(memory(snapshot), 3)
  expect(closed[0]).toEqual(before[0])
  expect(closed[1]).toMatchObject({ status: 'unavailable' })
  expect(closed[1]).not.toHaveProperty('nextCheck')
})

it('在途尝试的失效时刻不是下次查阅。另一份等本人确认，不因查看进度解除暂停', async () => {
  const b = pair(owner)
  b.preparations![1]!.hold = 'waiting'
  const s = memory(b)
  const read = vi.fn(async (q: Parameters<typeof readGuide>[0]) => {
    const pending = (await inboxStatus(s, owner, release)).preparations
    expect(pending).toMatchObject([
      { status: 'running', reads: 1 },
      { status: 'paused', reads: 0 },
    ])
    expect(pending[0]).not.toHaveProperty('nextCheck')
    const after = (await inboxStatus(memory(await book(s)), owner, release + 5)).preparations
    expect(after[0]).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('超时'),
    })
    return { ...q, kind: 'published' as const, paragraphs: ['须提前预约。'] }
  })
  await wake(s, owner, release, undefined, () => release, undefined, read)
  expect(read).toHaveBeenCalledTimes(1)
  expect((await book(s)).preparations![1]!.hold).toBe('waiting')
})

it.each([false, true])(
  '两个项目用同一来源、不同届次，一份改口时另一份仍独立留存，停查=%s',
  async (stop) => {
    const b = pair(owner)
    for (const [i, p] of b.preparations!.entries()) {
      p.edition = String(2027 + i)
      p.scope!.sources = [guide]
      p.scope!.reads = 1
      p.step = { kind: 'read', source: guide }
      p.notify = i === 0
    }
    const s = memory(b)
    const read = vi.fn(async (q: Parameters<typeof readGuide>[0]) => ({
      ...q,
      kind: 'published' as const,
      paragraphs: [q.edition + '年办理须知'],
    }))
    const ask = vi.fn(async (_: string, input: string) => {
      const data = JSON.parse(input)
      if (data.适用范围 === '2028') return { cite: [1] }
      const text = stop ? '短片拍摄不用查了。' : '短片拍摄只查不说。'
      await receive(s, { owner, focus: goal, id: 'stop', text }, release + 1, async () => ({
        change: stop ? '停止准备' : '只查不说',
        quote: text,
      }))
      return { result: '符合', reason: '须本人办理', cite: [1] }
    })
    expect(await advancePreparation(s, owner, ask, read, release + 4)).toEqual([])
    const after = await book(s)
    expect(after.preparations!.map((p) => p.decisions)).toEqual([1, 1])
    expect(read.mock.calls.map(([q]) => q.edition)).toEqual(['2027', '2028'])
    expect(after.state.contacts).toEqual([])
    const restart = memory(JSON.parse(JSON.stringify(after)))
    const at = release + 5
    const camp = await reviewPreparedMaterials(restart, owner, 'camp', at)
    expect(camp[0]!.quotes.map((q) => q.text)).toEqual(['2028年办理须知'])
    const camera = await view(restart, at)
    expect(camera.flatMap((m) => m.quotes.map((q) => q.text))).toEqual(
      stop ? [] : ['2027年办理须知'],
    )
    expect(await wake(restart, owner, at)).toBeUndefined()
  },
)
