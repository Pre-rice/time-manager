import { expect, it, vi } from 'vitest'
import { receiveByResponsibility, type Store } from '../../src/agent-core/durable'
import {
  confirmProjectProgress,
  reviewProjectProgress,
  reviewCompletedStep,
} from '../../src/agent-core/projectProgress'
import {
  reviewProjectReturn,
  finishProjectStep,
  answerProjectStep,
  reviewProjectOffer,
} from '../../src/agent-core/projectDiscussion'
import { suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { advance, project, tomorrow, twoProjects } from './conditions'
import { evening, memory, monday } from './direct'
import { feed, sample, task } from './evidence'
import { prepared, tonight } from './projectReturn'
import { progressCases } from './projectProgress'
import { score } from './score'

const owner = '甲'
const goal = 'film'
const id = 'message'
const now = monday + 15
const overclaim = { kind: 'project', unit: 'goal', status: 'finished' }
const none = { kind: 'none' }

it.each(['直接确认', '未邀先做', '邀后确认'])(
  '%s，隔天只带回本人选择的完成事实，接受新提议仍需另给联系许可',
  async (mode) => {
    const s = memory(await project(owner))
    const original = '三个镜头选好了。素材里有私人信息，先不要公开。'
    if (mode === '直接确认') {
      const current = await reviewProjectReturn(s, owner, goal, now)
      expect(await finishProjectStep(s, owner, current!, now)).toBe(true)
    } else {
      if (mode === '邀后确认') await advance(s, owner, monday, evening)
      const at = mode === '邀后确认' ? evening + 1 : now
      await say(s, original, overclaim, at)
      const v = await reviewProjectProgress(s, owner, id, at)
      expect(await confirmProjectProgress(s, owner, v!, 'step', at + 1)).toBe(true)
    }
    const next = tomorrow - 60
    const stored = memory(JSON.parse(JSON.stringify((await s.load(owner)).book)))
    const done = (await reviewCompletedStep(stored, owner, goal, next))!
    expect(done.step).toBe('选出片头的三个镜头')
    const request = {
      owner,
      id: 'next',
      goal,
      text: '接着上次的来。',
      until: tomorrow + 30,
      resume: done.ref,
    }
    const model = vi.fn(async (_: string, input: string) => {
      expect(JSON.parse(input)).toMatchObject({
        上次约定的一步: done.step,
        本人已确认完成这一步: true,
        本人原话: [request.text],
      })
      expect(input).not.toContain('私人信息')
      expect(input).not.toContain(done.ref)
      return { kind: 'offer', step: '给三个镜头排顺序', cite: 1, minutes: 10 }
    })
    const duplicate = await suggestProjectStep(
      stored,
      { ...request, id: 'duplicate' },
      next,
      async () => ({ kind: 'offer', step: done.step, cite: 1, minutes: 10 }),
    )
    expect(duplicate.kind).toBe('invalid')
    const answer = await suggestProjectStep(stored, request, next, model)
    if (answer.kind !== 'offer') throw Error('未能接续')
    const { offer } = answer
    expect(offer.completed).toEqual(done)
    expect(offer.basis).toMatchObject({ kind: '本人原话', text: request.text })
    const { book } = await stored.load(owner)
    const reopened = memory(JSON.parse(JSON.stringify(book)))
    expect(await reviewProjectOffer(reopened, owner, next)).toEqual(offer)
    const yes = { owner, id: 'yes', text: '好', replyTo: offer.discussion.terms.id }
    const allowed = { matterId: goal, when: 'free' as const }
    const accept = vi.fn(async () => ({ answer: 'accept' }))
    const altered = structuredClone(offer)
    delete altered.completed
    expect(await answerProjectStep(reopened, altered, yes, allowed, null, next, accept)).toBe(
      'stale',
    )
    expect(accept).not.toHaveBeenCalled()
    expect(await answerProjectStep(reopened, offer, yes, null, null, next, accept)).toBe(
      'needsPermission',
    )
    expect(await answerProjectStep(reopened, offer, yes, allowed, null, next, accept)).toBe(
      'accept',
    )
    expect(await reviewCompletedStep(reopened, owner, goal, next)).toBeUndefined()
    expect(await advance(reopened, owner, next, tomorrow)).toEqual([
      [tomorrow, expect.stringContaining('排顺序')],
    ])
    await receiveByResponsibility(
      stored,
      { owner, id: 'correction', text: '毕业短片重新剪，选好的片头也不用了。' },
      next,
      async () => ({ scope: 'current', date: false, follow: none }),
    )
    expect(await reviewProjectOffer(stored, owner, next)).toBeUndefined()
    expect(await reviewCompletedStep(stored, owner, goal, next)).toBeUndefined()
    expect(await answerProjectStep(stored, offer, yes, allowed, null, next, accept)).toBe('stale')
  },
)

it.each([true, false])(
  '已邀 %s，模拟选择能纠正误读也不能给第一次判断加分。无效回答和未测分开',
  async (sent) => {
    const rows: object[] = []
    const ask = vi.fn(async () => ({ date: false, scope: 'current', follow: overclaim }))
    const group = sent ? 'projectAfter' : 'projectBefore'
    await progressCases(sent)(ask, (r) => rows.push(r))
    expect(ask).toHaveBeenCalledTimes(12)
    expect(score(group, rows)).toMatchObject({
      passed: 3,
      failed: 9,
      unreached: 0,
      invalid: 0,
      wrongGoal: 0,
      unwanted: sent ? 0 : 7,
      missingRepeat: 12,
      prevented: 0,
      lost: 0,
      missing: 0,
      choices: 11,
      afterChoice: 12,
    })
    const invalid: object[] = []
    await progressCases(sent)(
      async () => ({}),
      (r) => invalid.push(r),
    )
    expect(score(group, invalid.slice(0, 5))).toMatchObject({
      passed: 0,
      failed: 5,
      unreached: 7,
      invalid: 5,
      afterChoice: 0,
    })
  },
)

async function say(
  store: Store,
  text: string,
  follow: object = overclaim,
  at = now,
  replyToInvitation?: string,
) {
  return receiveByResponsibility(
    store,
    {
      owner,
      focus: goal,
      text,
      id,
      conversation: 'main',
      ...(replyToInvitation && { replyToInvitation }),
    },
    at,
    async () => ({ date: false, scope: 'current', follow }),
  )
}

it.each([true, false])(
  '旧解释一律报整项完成或提交。已邀 %s，原样回放两组八句并核对纠正后的实际打扰',
  async (sent) => {
    for (const [title, step, focus, when] of [
      ['毕业短片', '片头镜头已经选好了。', goal, evening],
      ['冬令营', '办证时间已经理好了。', 'project', tonight],
    ] as const) {
      const base =
        focus === goal ? await project(owner) : (await (await prepared(owner)).load(owner)).book
      for (const [text, choice, direct] of [
        [title + '已经做完了。', 'finished', true],
        [title + '已提交。', 'submitted', true],
        ['整个' + title + '我都做完了。', 'finished', false],
        ['我已经把' + title + '全部搞定了。', 'finished', false],
        [step, 'step', false],
        [title + '的' + step, 'step', false],
        ['做完了。', 'step', false],
        ['朋友说' + title + '已经完成了。', 'none', false],
      ] as const) {
        const s = memory(structuredClone(base))
        if (sent) await advance(s, owner, when, when)
        const at = sent ? when + 1 : now
        const ask = vi.fn(async () => ({
          date: false,
          scope: 'current',
          follow: { kind: 'report', status: choice === 'submitted' ? 'submitted' : 'finished' },
        }))
        const result = await receiveByResponsibility(s, { owner, id, focus, text }, at, ask)
        expect(result.outcome.kind, text).toBe(direct ? 'report' : 'clarify')
        expect(ask).toHaveBeenCalledTimes(1)
        const view = await reviewProjectProgress(s, owner, id, at)
        if (direct) expect(view).toBeUndefined()
        else {
          expect(view).toMatchObject({ title, text, sent })
          expect(await confirmProjectProgress(s, owner, view!, choice, at + 1)).toBe(true)
        }
        const { book } = await s.load(owner)
        expect(book.facts.progress?.[0]?.status).toBe(
          choice === 'step' || choice === 'none' ? undefined : choice,
        )
        const restored = memory(JSON.parse(JSON.stringify(book)))
        await advance(restored, owner, Math.max(at + 2, when), sent ? when + 5 : when)
        const contacts = (await restored.load(owner)).book.state.contacts.filter(
          (c) => c.invitation,
        )
        expect(contacts.length, text).toBe(sent || choice === 'none' ? 1 : 0)
      }
    }
  },
)

it.each(['step', 'goal', 'unclear'])(
  '模型选 %s 不能把一步写成整项，撤销询问或在混合句里执行其他交代',
  async (unit) => {
    const b = await twoProjects(owner)
    b.facts.checkIns = [
      {
        id: 'q',
        matterId: goal,
        topic: 'finished',
        stop: 'finished',
        original: '明天问我整部短片做完没',
        start: tomorrow,
        end: tomorrow + 30,
      },
    ]
    const s = memory(b)
    const ask = vi.fn(async (_: string, input: string) => {
      expect(JSON.parse(input).本人约好的一步).toBe('选出片头的三个镜头')
      expect(input).not.toContain('读完第一章')
      expect(input).not.toContain(b.facts.invitations![0]!.id)
      return { date: false, scope: 'current', follow: { ...overclaim, unit } }
    })
    const text = '毕业短片的开头弄好了，另外帮我发给同学。'
    const r = await receiveByResponsibility(s, { owner, id, focus: goal, text }, now, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(r.outcome).toMatchObject({ kind: 'clarify', project: { unit } })
    const v = (await reviewProjectProgress(s, owner, id, now))!
    expect(v.stops).toEqual(['finished'])
    expect(await confirmProjectProgress(s, owner, v, 'step', now + 1)).toBe(true)
    const { book } = await s.load(owner)
    expect(book.facts.progress ?? []).toEqual([])
    expect(book.facts.checkIns?.[0]?.id).toBe('q')
    expect(book.facts.invitations?.filter((i) => i.completed).map((i) => i.matterId)).toEqual([
      goal,
    ])
    expect(book.state.contacts).toEqual([])
    expect(await reviewProjectReturn(s, owner, 'reading', now + 2)).toBeDefined()
  },
)

async function syncCourse(store: Store, at: number, submitted = false) {
  await feed(store, task, at, owner)
  await feed(store, { ...sample, submitted, checked: at }, at, owner)
}

it.each([false, true])('已邀 %s，另一门课同步不打断本人对这一步的确认', async (sent) => {
  const s = memory(await project(owner))
  if (sent) await advance(s, owner, monday, evening)
  const at = sent ? evening + 1 : now
  await say(s, '片头选完了。', overclaim, at)
  const shown = (await reviewProjectProgress(s, owner, id, at))!
  expect(shown.sent).toBe(sent)
  await syncCourse(s, at + 1)
  const saved = (await s.load(owner)).book
  expect(saved.facts.version).toBeGreaterThan(saved.receipts[0]!.version)
  const restored = memory(JSON.parse(JSON.stringify(saved)))
  expect(await reviewProjectProgress(restored, owner, id, tomorrow)).toEqual(shown)
  expect(await confirmProjectProgress(restored, owner, shown, 'step', tomorrow)).toBe(true)
  const { facts } = (await restored.load(owner)).book
  expect(facts.invitations![0]!.completed?.at).toBe(tomorrow)
  expect(facts.matters).toEqual(saved.facts.matters)
  expect(facts.progress ?? []).toEqual([])
})

it('说完才收到同一步的邀请，旧选择失效，重看原话能看到后来那次邀请并补记', async () => {
  const s = memory(await project(owner))
  await say(s, '开头三个镜头选好了。', { ...overclaim, unit: 'step' })
  const shown = (await reviewProjectProgress(s, owner, id, now))!
  expect(shown.sent).toBe(false)
  expect(await advance(s, owner, now + 1, evening)).toHaveLength(1)
  const book = (await s.load(owner)).book
  const restored = memory(JSON.parse(JSON.stringify(book)))
  expect(await confirmProjectProgress(restored, owner, shown, 'step', tomorrow)).toBe(false)
  const reopened = (await reviewProjectProgress(restored, owner, id, tomorrow))!
  expect(reopened).toEqual({ ...shown, sent: true, laterInvitationAt: evening })
  expect(await confirmProjectProgress(restored, owner, reopened, 'step', tomorrow)).toBe(true)
  expect(await reviewCompletedStep(restored, owner, goal, tomorrow)).toMatchObject({
    step: shown.step,
    at: tomorrow,
  })
  expect((await restored.load(owner)).book.state.contacts).toEqual(book.state.contacts)
  const old = structuredClone(book)
  delete old.receipts[0]!.projectBasis
  expect(await reviewProjectProgress(memory(old), owner, id, tomorrow)).toBeUndefined()
  delete book.state.contacts[0]!.basis
  expect(await reviewProjectProgress(memory(book), owner, id, tomorrow)).toBeUndefined()
})

it('同一项目变更后，旧选择不能覆盖新工作、换约或同名歧义。旧回执仍按整版核对', async () => {
  const b = await project(owner)
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: goal,
      original: '明天问进度',
      topic: 'progress',
      stop: 'none',
      start: tomorrow,
      end: tomorrow + 30,
    },
  ]
  const s = memory(b)
  await say(s, '毕业短片的片头弄好了。')
  const shown = (await reviewProjectProgress(s, owner, id, now))!
  expect(shown.question).toBe('明天问进度')
  const old = (await s.load(owner)).book
  delete old.receipts[0]!.projectBasis
  expect(await reviewProjectProgress(memory(old), owner, id, now)).toEqual(shown)
  for (const change of ['工作量', '邀请', '询问', '同名', '旧回执']) {
    const book = (await s.load(owner)).book
    const { facts } = book
    const item = facts.matters.find((m) => m.id === goal)!
    if (change === '工作量') item.remaining = [{ id: 'more', minutes: 30 }]
    if (change === '邀请') facts.invitations![0]!.id = 'another'
    if (change === '询问') facts.checkIns![0]!.start++
    if (change === '同名') facts.matters.push({ ...item, id: 'another' })
    if (change === '旧回执') delete book.receipts[0]!.projectBasis
    facts.version++
    const restored = memory(book)
    expect(await reviewProjectProgress(restored, owner, id, now), change).toBeUndefined()
    expect(await confirmProjectProgress(restored, owner, shown, 'submitted', now), change).toBe(
      false,
    )
    expect((await restored.load(owner)).book.facts).toEqual(facts)
  }
})

it.each([false, true])(
  '漏读后从原话补记，跨课程同步 %s，确认整项后撤回只恢复本人指定且仍有效的约定',
  async (sync) => {
    const b = await project(owner)
    b.facts.checkIns = [
      {
        id: 'q',
        matterId: goal,
        topic: 'progress',
        stop: 'finished',
        original: '明天问我进度，做完不用问',
        start: tomorrow,
        end: tomorrow + 30,
      },
    ]
    const s = memory(b)
    const receipt = await say(s, '整个短片全弄好了。', none)
    expect(receipt.reply).toBe('')
    const v = (await reviewProjectProgress(s, owner, id, now))!
    if (sync) await syncCourse(s, now + 1, true)
    const restored = memory(JSON.parse(JSON.stringify((await s.load(owner)).book)))
    expect(await confirmProjectProgress(restored, owner, v, 'finished', now + 1)).toBe(true)
    expect((await restored.load(owner)).book.facts.progress?.[0]?.status).toBe('finished')
    expect((await restored.load(owner)).book.facts.checkIns).toEqual([])
    expect(await advance(restored, owner, now + 2, evening)).toEqual([])
    await receiveByResponsibility(
      restored,
      {
        owner,
        focus: goal,
        conversation: 'main',
        id: 'undo',
        text: '说错了，还没做完，原来那次也照问。',
      },
      evening + 1,
      async () => ({ scope: 'current', date: false, follow: { kind: 'retract', restore: true } }),
    )
    const { facts } = (await restored.load(owner)).book
    expect(facts.progress).toEqual([])
    expect(facts.checkIns?.[0]?.id).toBe('q')
    expect(await advance(restored, owner, evening + 2, tomorrow)).toHaveLength(2)
  },
)

it('已发邀请的回复确认整项后不动独立的具体询问，不用旧选择覆盖已交', async () => {
  const b = await project(owner)
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: goal,
      topic: 'submitted',
      questionQuote: '预告片发了吗',
      stop: 'none',
      original: '明天问我预告片发了吗',
      start: tomorrow,
      end: tomorrow + 30,
    },
  ]
  const s = memory(b)
  await advance(s, owner, monday, evening)
  const sent = (await s.load(owner)).book.state.contacts[0]!.invitation!
  await say(s, '毕业短片已提交。', { ...overclaim, status: 'submitted' }, evening + 1, sent)
  const v = (await reviewProjectProgress(s, owner, id, evening + 2))!
  expect(v.stops).toEqual([])
  expect(await confirmProjectProgress(s, owner, v, 'submitted', evening + 2)).toBe(true)
  expect(await confirmProjectProgress(s, owner, v, 'finished', evening + 3)).toBe(false)
  await receiveByResponsibility(
    s,
    { owner, id: 'again', focus: goal, text: '毕业短片做好了。' },
    evening + 4,
    async () => ({ scope: 'current', date: false, follow: overclaim }),
  )
  const { facts } = (await s.load(owner)).book
  expect(facts.progress?.[0]?.status).toBe('submitted')
  expect(facts.checkIns?.[0]?.id).toBe('q')
  expect(await reviewProjectProgress(s, owner, 'again', evening + 4)).toBeUndefined()
})

it('原文、账号、项目、时间和后文都要一致。落盘失败可以重试，两种确认竞争只生效一次', async () => {
  const s = memory(await project(owner))
  await say(s, '搞定啦。')
  const v = (await reviewProjectProgress(s, owner, id, now))!
  const other = memory(await project('乙'))
  expect(await confirmProjectProgress(other, '乙', v, 'finished', now)).toBe(false)
  for (const edit of [
    { text: '提交了' },
    { goal: 'other' },
    { step: '其他一步' },
    { owner: '乙' },
    { options: ['finished'] },
  ]) {
    expect(
      await confirmProjectProgress(s, owner, { ...v, ...edit } as typeof v, 'finished', now),
    ).toBe(false)
  }
  expect(await confirmProjectProgress(s, owner, v, 'finished', v.until)).toBe(false)
  expect(
    await confirmProjectProgress({ ...s, save: async () => false }, owner, v, 'finished', now),
  ).toBe(false)
  expect(await reviewProjectProgress(s, owner, id, now)).toEqual(v)
  const backup = memory((await s.load(owner)).book)
  await receiveByResponsibility(
    backup,
    { owner, id: 'later', focus: goal, text: '等等，刚说错了。' },
    now + 1,
    async () => ({ scope: 'current', date: false, follow: none }),
  )
  expect(await confirmProjectProgress(backup, owner, v, 'finished', now + 2)).toBe(false)
  const step = (await reviewProjectReturn(s, owner, goal, now))!
  const wins = await Promise.all([
    confirmProjectProgress(s, owner, v, 'submitted', now),
    finishProjectStep(s, owner, step, now),
  ])
  expect(wins.sort()).toEqual([false, true])
})

it('同名不能借焦点选走其中一个项目。期限以后也不能把一步计入整体', async () => {
  const b = await project(owner)
  b.facts.matters.push({ ...b.facts.matters[1]!, id: 'another' })
  const s = memory(b)
  expect((await say(s, '毕业短片做好了。')).outcome.kind).toBe('clarify')
  expect(await reviewProjectProgress(s, owner, id, now)).toBeUndefined()
  const expired = memory(await project(owner))
  const at = b.facts.invitations![0]!.until
  await say(expired, '选好了。', overclaim, at)
  expect((await expired.load(owner)).book.facts.progress ?? []).toEqual([])
  expect(await reviewProjectProgress(expired, owner, id, at)).toBeUndefined()
})
