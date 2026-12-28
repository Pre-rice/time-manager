import { expect, it, vi } from 'vitest'
import {
  expandProjectMemory,
  editProjectMemory,
  reviewProjectMemory,
} from '../../src/agent-core/projectMemory'
import {
  answerProjectStep,
  reviseProjectBasis,
  reviewProjectOffer,
} from '../../src/agent-core/projectDiscussion'
import { reviewProjectQuestion, suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { receiveByResponsibility, schedule, type Store } from '../../src/agent-core/durable'
import { editInitiative, reviewInitiative } from '../../src/agent-core/timingReview'
import { advance, project, tomorrow, twoProjects } from './conditions'
import { evening, memory, monday } from './direct'
import { at } from './week'

const owner = '甲'
const goal = 'film'
const conversation = '项目讨论'
const rule = '只用自己拍的素材，三个镜头挑了两个。'
const update = '第三个用日出。'
const ask = async () => ({ date: false, scope: 'current', follow: { kind: 'none' } })
const offer = async () => ({ kind: 'offer', step: '给三个镜头排个顺序', minutes: 10, cite: 1 })
const request = { owner, goal, id: '继续', text: '接着上次的继续吧。', until: at(7, 21) }
const review = (s: Store) => reviewProjectMemory(s, owner, goal, conversation, tomorrow)
async function say(
  s: Store,
  user: string,
  focus: string,
  id: string,
  text: string,
  time: number,
  direct = true,
  room = conversation,
) {
  const { book } = await s.load(user)
  const sent = book.state.contacts.findLast((c) => c.subjects[0]?.id === focus)
  await receiveByResponsibility(
    s,
    {
      owner: user,
      id,
      focus,
      text,
      conversation: room,
      ...(direct && { replyToInvitation: sent!.invitation! }),
    },
    time,
    ask,
  )
}

async function setup(followReplies = false) {
  const s = memory(await project(owner))
  await advance(s, owner, monday, evening)
  await say(s, owner, goal, '1', rule, evening + 1)
  await say(s, owner, goal, '2', '这条不留。', evening + 2)
  const view = await review(s)
  expect(
    await editProjectMemory(s, owner, view!, { selected: ['1'], followReplies }, tomorrow),
  ).toBe(true)
  return { s, resume: (await review(s))!.resume! }
}

it('一周内两人各推进两个项目，四次整段确认，六次商量都有依据，普通更正可由本人一并选入', async () => {
  const start = at(4, 16)
  const until = at(7, 21)
  let selections = 0,
    discussions = 0
  for (const user of ['甲', '乙']) {
    const b = await twoProjects(user)
    const order = user === '甲' ? ['film', 'reading'] : ['reading', 'film']
    b.facts.windows = [2, 3, 4, 5, 6, 7].map((day) => ({
      start: at(day, 19),
      end: at(day, 19, 30),
    }))
    let s = memory(b)
    const book = async () => (await s.load(user)).book
    const restart = async () => {
      s = memory(JSON.parse(JSON.stringify(await book())))
    }
    const lines: Record<string, string[]> = {
      film:
        user === '甲'
          ? [rule, '收尾暂用夜景。', update]
          : ['素材只用背影，片头剪好了。', '留原声。', '想了想，改成静音。'],
      reading:
        user === '甲'
          ? ['以后只读原版，第一章看完了。', '从第十八页继续。', '是第十九页。']
          : ['以后先听音频再看书。第一章读完了。', '接下来读第二章。', '勘误，第二章附录先不读。'],
    }
    await advance(s, user, monday, evening, async () => ({
      picks: [user === '甲' ? 1 : 2],
      reason: '有空档',
    }))
    for (const [i, g] of order.entries()) {
      if (i) await advance(s, user, evening + 5, tomorrow)
      for (const [n, line] of lines[g]!.entries())
        await say(s, user, g, g + n, line, at(i + 2, 19, n + 1), n !== 2)
      await restart()
    }
    const steps: Record<string, string> = {
      film: '给片头镜头排一次顺序',
      reading: '整理第一章的三个关键问题',
    }
    const view = (g: string, t: number) => reviewProjectMemory(s, user, g, conversation, t)
    async function discuss(g: string, time: number, progress?: string) {
      const resume = (await view(g, time))!.resume
      expect(resume).toBeTruthy()
      const result = await suggestProjectStep(
        s,
        { ...request, owner: user, goal: g, id: '继续' + time, until, resume: resume! },
        time,
        async (_, input) => {
          discussions++
          const data = JSON.parse(input)
          expect(data.本人原话).toEqual([
            ...lines[g]!,
            ...(progress ? [progress] : []),
            request.text,
          ])
          expect(input).not.toContain(resume!)
          if (progress) {
            expect(data.历史回复对应的步骤.at(-1)).toBe(steps[g])
            expect(data.历史回复对应的步骤[0]).not.toBe(steps[g])
            return { kind: 'offer', step: '列出两个待核对的问题', minutes: 5, cite: 1 }
          }
          return { kind: 'offer', step: steps[g], minutes: 10, cite: 3 }
        },
      )
      if (result.kind !== 'offer') throw Error('没接上项目')
      const { offer } = result
      if (progress) {
        expect(offer.basis).toMatchObject({
          text: lines[g]![0],
          step: g === 'film' ? '选出片头的三个镜头' : '读完第一章',
        })
        return
      }
      expect(offer.basis).toEqual({
        kind: '本人原话',
        text: lines[g]![2],
        at: at(order.indexOf(g) + 2, 19, 3),
        memory: { ref: resume, position: 3, clears: false },
      })
      expect(
        await answerProjectStep(
          s,
          offer,
          { owner: user, id: '同意' + time, text: '好', replyTo: offer.discussion.terms.id },
          { matterId: g, when: 'free' },
          null,
          time + 1,
          async () => ({ answer: 'accept' }),
        ),
      ).toBe('accept')
    }
    await advance(s, user, tomorrow + 5, start)
    for (const [i, g] of order.entries()) {
      const time = start + 1 + i * 2
      const preview = (await view(g, time))!
      expect(
        await editProjectMemory(
          s,
          user,
          preview,
          { selected: preview.lines.map((l) => l.id), followReplies: true },
          time,
        ),
      ).toBe(true)
      selections++
      await restart()
      await discuss(g, time)
    }
    for (const g of order) {
      const setting = await reviewInitiative(s, user, g, at(4, 17))
      expect(
        await editInitiative(s, user, setting!, { mode: 'quiet', until: at(5, 16) }, at(4, 17)),
      ).toBe(true)
    }
    expect(await advance(s, user, at(4, 17, 1), at(4, 21))).toEqual([])
    const updated = await book()
    updated.facts.matters.push({
      id: 'urgent',
      title: '实验复核',
      due: at(5, 19, 30),
      done: false,
      remaining: [{ id: 'final', minutes: 25 }],
    })
    updated.facts.windows.splice(5, 0, { start: at(6, 21), end: at(6, 21, 30) })
    updated.facts.version++
    schedule(updated, at(5, 12), true)
    s = memory(updated)
    expect(await advance(s, user, at(5, 12), at(5, 19, 30))).toEqual([])
    const done = await book()
    done.facts.matters.at(-1)!.done = true
    done.facts.version++
    schedule(done, at(5, 19, 31), true)
    s = memory(done)
    await advance(s, user, at(5, 19, 31), at(6, 21))
    const first = order[0]!
    const progress = first === 'film' ? '三个镜头顺序排好了。' : '三个问题整理好了。'
    await say(s, user, first, '新进度', progress, at(6, 21, 1))
    await say(
      s,
      user,
      order[1]!,
      '另一项',
      user === '甲' ? '暂时不想继续了。' : '整个短片交付完毕。',
      at(6, 21, 2),
    )
    await restart()
    await advance(s, user, at(6, 21, 3), at(7, 15))
    await discuss(first, at(7, 15, 1), progress)
    await advance(s, user, at(7, 15, 2), at(7, 20))
    expect((await book()).state.contacts.map((c) => c.at)).toEqual([
      evening,
      tomorrow,
      at(6, 19),
      at(6, 21),
    ])
  }
  expect([selections, discussions]).toEqual([4, 6])
})

it.each(['普通更正', '直接回复'])(
  '跨月积压中间的%s不能被最后十二句盖住，逐批复核以前不可沿用',
  async (mode) => {
    const { s, resume } = await setup(true)
    const old = '收尾用天台夜景。'
    const correction = '不能上天台了，改用日出。'
    const now = at(34, 15)
    for (let i = 3; i <= 28; i++) {
      await say(
        s,
        owner,
        goal,
        String(i),
        i === 3 ? old : i === 15 ? correction : '进度' + i + '。',
        at(i + 1, 14),
        i !== 15 || mode === '直接回复',
      )
    }
    const page = (store: Store) => reviewProjectMemory(store, owner, goal, conversation, now)
    const first = (await page(s))!
    expect(first.lines.find((l) => l.id === '15')?.text).toBe(correction)
    expect(first.lines.length).toBeLessThanOrEqual(24)
    expect(first.lines.some((l) => l.id === '28')).toBe(false)
    expect(first.more).toBe(true)
    expect(first.pending).toContain('15')
    const chosen = { selected: ['1', '15'], followReplies: true }
    expect(
      await editProjectMemory(s, owner, first, { ...chosen, selected: ['1', '28'] }, now),
    ).toBe(false)
    expect(await editProjectMemory(s, owner, first, chosen, now)).toBe(true)
    const restarted = memory(JSON.parse(JSON.stringify((await s.load(owner)).book)))
    const last = (await page(restarted))!
    expect(last).toMatchObject({ more: false, paused: 'review', resume: null })
    expect(last.lines.filter((l) => l.selected).map((l) => l.id)).toEqual(['1', '15'])
    expect(last.lines.find((l) => l.id === '28')?.text).toBe('进度28。')
    expect(last.pending).toEqual(['26', '27', '28'])
    expect(await editProjectMemory(restarted, owner, first, chosen, now)).toBe(false)
    const next = { ...request, until: now + 120 }
    const model = vi.fn(async (_: string, input: string) => {
      expect(JSON.parse(input).本人原话).toEqual([rule, correction, '进度28。', request.text])
      return { kind: 'quiet' }
    })
    expect((await suggestProjectStep(restarted, { ...next, resume }, now, model)).kind).toBe(
      'stale',
    )
    expect(model).not.toHaveBeenCalled()
    expect(
      await editProjectMemory(
        restarted,
        owner,
        last,
        { selected: ['1', '15', '28'], followReplies: true },
        now,
      ),
    ).toBe(true)
    const b = (await restarted.load(owner)).book
    b.facts.windows = [{ start: now, end: now + 30 }]
    const final = memory(b)
    const fresh = (await page(final))!
    expect(
      (await suggestProjectStep(final, { ...next, resume: fresh.resume! }, now, model)).kind,
    ).toBe('quiet')
    expect(model).toHaveBeenCalledOnce()
  },
)

it('复核时整批都不要也能继续。重启后只保留末批选中的话', async () => {
  const { s } = await setup()
  for (let i = 3; i <= 15; i++) await say(s, owner, goal, String(i), '临时讨论' + i, tomorrow)
  const page = (await review(s))!
  expect(page.more).toBe(true)
  expect(page.pending).toHaveLength(12)
  const cleared = memory((await s.load(owner)).book)
  expect(await editProjectMemory(cleared, owner, (await review(cleared))!, null, tomorrow)).toBe(
    true,
  )
  expect((await review(cleared))!.saved).toBe(false)
  expect(
    await editProjectMemory(s, owner, page, { selected: [], followReplies: true }, tomorrow),
  ).toBe(true)
  const fresh = memory((await s.load(owner)).book)
  const last = (await review(fresh))!
  expect(last).toMatchObject({ more: false, paused: 'review', pending: ['15'], resume: null })
  expect(last.lines.some((l) => l.selected)).toBe(false)
  expect(await editProjectMemory(fresh, owner, last, { selected: ['15'] }, tomorrow)).toBe(true)
  const current = (await review(fresh))!
  expect(current.resume).toBeTruthy()
  expect(current.lines.filter((l) => l.selected).map((l) => l.id)).toEqual(['15'])
})

it('普通讨论不带历史，未开启跟随后新的直接回复需复核，原提议和抢先答应均失效', async () => {
  const { s, resume } = await setup()
  const plain = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).本人原话).toEqual([request.text])
    return { kind: 'quiet' }
  })
  await suggestProjectStep(s, { ...request, id: '普通' }, tomorrow, plain)
  expect(plain).toHaveBeenCalledOnce()
  const result = await suggestProjectStep(s, { ...request, resume }, tomorrow, offer)
  if (result.kind !== 'offer') throw Error('未生成建议')
  await say(s, owner, goal, '3', update, tomorrow)
  expect((await review(s))!.resume).toBeNull()
  expect(await reviewProjectOffer(s, owner, tomorrow, goal)).toBeUndefined()
  expect(
    await answerProjectStep(
      s,
      result.offer,
      { owner, id: '好', text: '好', replyTo: result.offer.discussion.terms.id },
      { matterId: goal, when: 'free' },
      null,
      tomorrow,
      plain,
    ),
  ).toBe('stale')
  expect(plain).toHaveBeenCalledOnce()
})

it('改口暂停旧记忆，本人只留新说法后不再带回原要求，重启后可清空，清空不删原回执', async () => {
  const { s, resume } = await setup(true)
  const before = (await review(s))!
  await suggestProjectStep(s, { ...request, resume }, tomorrow, async () => ({
    kind: 'clarify',
    question: '要先排日出吗？',
  }))
  const text = '改用授权素材。'
  await say(s, owner, goal, '3', text, tomorrow, false)
  expect(await reviewProjectQuestion(s, owner, goal, tomorrow)).toBeUndefined()
  expect(await editProjectMemory(s, owner, before, null, tomorrow)).toBe(false)
  const paused = (await review(s))!
  expect(paused.resume).toBeNull()
  expect(await editProjectMemory(s, owner, paused, { selected: ['3'] }, tomorrow)).toBe(true)
  const fresh = memory((await s.load(owner)).book)
  const revised = (await review(fresh))!
  const model = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).本人原话).toEqual([text, request.text])
    expect(input).not.toContain(rule)
    expect(await editProjectMemory(fresh, owner, (await review(fresh))!, null, tomorrow)).toBe(true)
    return offer()
  })
  expect(
    (
      await suggestProjectStep(
        fresh,
        { ...request, id: '继续2', resume: revised.resume! },
        tomorrow,
        model,
      )
    ).kind,
  ).toBe('stale')
  expect(model).toHaveBeenCalledOnce()
  const { book } = await fresh.load(owner)
  expect(book.projectMemories).toBeUndefined()
  expect(book.receipts).toHaveLength(3)
  expect(await reviewProjectOffer(fresh, owner, tomorrow, goal)).toBeUndefined()
})

it('先直接补进度再普通改口，复核时只需加选更正，不能悄悄丢掉已经沿用的进度', async () => {
  const { s, resume } = await setup(true)
  const progress = '挑了两段，缺收尾。'
  await say(s, owner, goal, '3', progress, tomorrow)
  const before = (await review(s))!
  expect(before.resume).not.toBe(resume)
  await say(s, owner, goal, '4', update, tomorrow, false)
  const paused = (await review(s))!
  expect(paused).toMatchObject({ paused: 'review', resume: null })
  expect(paused.lines.filter((l) => l.selected).map((l) => l.id)).toEqual(['1', '3'])
  const model = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).本人原话).toEqual([rule, progress, update, request.text])
    return offer()
  })
  expect(
    (await suggestProjectStep(s, { ...request, resume: before.resume! }, tomorrow, model)).kind,
  ).toBe('stale')
  const selected = paused.lines.filter((l) => l.selected || l.id === '4').map((l) => l.id)
  expect(await editProjectMemory(s, owner, paused, { selected }, tomorrow)).toBe(true)
  expect(
    (
      await suggestProjectStep(
        s,
        { ...request, resume: (await review(s))!.resume! },
        tomorrow,
        model,
      )
    ).kind,
  ).toBe('offer')
  expect(model).toHaveBeenCalledOnce()
})

it('模型仍建议旧方案时，提议带上后文，去掉后文不能答应。撤去旧依据后只能看到新版本', async () => {
  const { s } = await setup(true)
  const old = '结尾用夜景。'
  await say(s, owner, goal, '3', old, tomorrow)
  await say(s, owner, goal, '4', update, tomorrow, false)
  const select = async (selected: string[]) => {
    expect(await editProjectMemory(s, owner, (await review(s))!, { selected }, tomorrow)).toBe(true)
    return (await review(s))!.resume!
  }
  const resume = await select(['1', '3', '4'])
  const result = await suggestProjectStep(s, { ...request, resume }, tomorrow, async () => ({
    kind: 'offer',
    step: '找三个夜景镜头',
    minutes: 10,
    cite: 2,
  }))
  if (result.kind !== 'offer') throw Error('没走到旧方案')
  const { offer } = result
  expect(offer.basis).toMatchObject({ text: old, later: [{ text: update }] })
  const accept = vi.fn(async () => ({ answer: 'accept' }))
  const agree = (view: typeof offer) =>
    answerProjectStep(
      s,
      view,
      { owner, id: '好', text: '好', replyTo: offer.discussion.terms.id },
      { matterId: goal, when: 'free' },
      null,
      tomorrow,
      accept,
    )
  const cropped = structuredClone(offer)
  if (cropped.basis && 'later' in cropped.basis) delete cropped.basis.later
  expect(await agree(cropped)).toBe('stale')
  expect(await reviseProjectBasis(s, owner, cropped, null, tomorrow)).toBe(false)
  expect(await reviseProjectBasis(s, owner, offer, null, tomorrow)).toBe(true)
  const view = (await review(s))!
  expect(view.lines.filter((l) => l.selected).map((l) => l.id)).toEqual(['1', '4'])
  const revised = view.resume!
  expect(await agree(offer)).toBe('stale')
  expect(accept).not.toHaveBeenCalled()
  const next = await suggestProjectStep(
    s,
    { ...request, id: '重议', resume: revised },
    tomorrow,
    async (_, input) => {
      expect(input).not.toContain(old)
      expect(JSON.parse(input).本人原话).toEqual([rule, update, request.text])
      return { kind: 'offer', step: '挑出日出镜头', minutes: 10, cite: 2 }
    },
  )
  expect(next).toMatchObject({ kind: 'offer', offer: { basis: { text: update } } })
})

it('撤去唯一原话前会说明清空；本人拒绝、临时提问或失效的提议都不能代替撤去', async () => {
  const { s, resume } = await setup(true)
  const result = await suggestProjectStep(s, { ...request, resume }, tomorrow, offer)
  if (result.kind !== 'offer') throw Error('未生成建议')
  const original = result.offer
  expect(original.basis).toMatchObject({ memory: { ref: resume, position: 1, clears: true } })
  const copy = () => s.load(owner).then(({ book }) => memory(book))
  const changed = await copy()
  await say(changed, owner, goal, '3', update, tomorrow)
  expect(await reviseProjectBasis(changed, owner, original, null, tomorrow)).toBe(false)
  expect((await review(changed))!.lines.filter((l) => l.selected)).toHaveLength(2)
  const declined = await copy()
  expect(
    await answerProjectStep(
      declined,
      original,
      { owner, id: '不', text: '不了', replyTo: original.discussion.terms.id },
      null,
      null,
      tomorrow,
      async () => ({ answer: 'decline' }),
    ),
  ).toBe('decline')
  expect((await review(declined))!.resume).toBe(resume)
  expect(await reviseProjectBasis(declined, owner, original, null, tomorrow)).toBe(false)
  const ordinary = await suggestProjectStep(declined, { ...request, id: '临时' }, tomorrow, offer)
  if (ordinary.kind !== 'offer') throw Error('未生成临时提议')
  expect(await reviseProjectBasis(declined, owner, ordinary.offer, null, tomorrow)).toBe(false)
  const before = await s.load(owner)
  const results = await Promise.all(
    [1, 2].map(() => reviseProjectBasis(s, owner, original, null, tomorrow)),
  )
  expect(results.sort()).toEqual([false, true])
  const { book } = await s.load(owner)
  expect(book.projectMemories).toBeUndefined()
  expect(book.receipts).toEqual(before.book.receipts)
  expect(book.facts).toEqual(before.book.facts)
  expect(await reviewProjectOffer(s, owner, tomorrow, goal)).toBeUndefined()
})

it('同一分钟说过两次相同的话，只撤去建议所引的那条，保留其余进度及跟随选择', async () => {
  const { s } = await setup(true)
  await say(s, owner, goal, '3', update, tomorrow)
  await say(s, owner, goal, '4', update, tomorrow)
  const resume = (await review(s))!.resume!
  const result = await suggestProjectStep(s, { ...request, resume }, tomorrow, async () => ({
    ...(await offer()),
    cite: 2,
  }))
  if (result.kind !== 'offer') throw Error('未生成建议')
  const forged = structuredClone(result.offer)
  if (forged.basis && 'memory' in forged.basis && forged.basis.memory)
    forged.basis.memory.position = 3
  expect(await reviseProjectBasis(s, owner, forged, null, tomorrow)).toBe(false)
  expect(await reviseProjectBasis(s, owner, result.offer, null, tomorrow)).toBe(true)
  const page = (await review(s))!
  expect(page.followReplies).toBe(true)
  expect(page.lines.filter((l) => l.selected).map((l) => l.id)).toEqual(['1', '4'])
})

it('一句里有两个要求时，能从提议只留仍有效的连续原话，重启、重选和再次缩短都不复活旧话', async () => {
  const { s } = await setup(true)
  const keep = '素材只用自己拍的。'
  const original = '结尾用天台夜景，' + keep + '📷📷'
  await say(s, owner, goal, '3', original, tomorrow)
  await say(s, owner, goal, '4', update, tomorrow)
  async function suggest(store: Store, id: string, expected: string) {
    const resume = (await review(store))!.resume!
    const result = await suggestProjectStep(
      store,
      { ...request, id, resume },
      tomorrow,
      async (_, input) => {
        const data = JSON.parse(input)
        expect(data.本人原话).toEqual([rule, expected, update, request.text])
        if (expected !== original) {
          expect(input).not.toContain('天台')
          expect(data.本人选留的原话片段编号).toEqual([2])
        }
        return { ...(await offer()), cite: 2 }
      },
    )
    if (result.kind !== 'offer') throw Error('未生成建议')
    return result.offer
  }
  const before = await suggest(s, '提议', original)
  for (const text of ['', original, '天台素材只用自己拍的。', '自行拍摄', '📷', '\ud83d']) {
    expect(await reviseProjectBasis(s, owner, before, text, tomorrow)).toBe(false)
  }
  expect(await reviseProjectBasis(s, owner, before, keep, tomorrow)).toBe(true)
  const { book } = await s.load(owner)
  expect(JSON.stringify(book.projectMemories)).not.toContain(keep)
  const fresh = memory(JSON.parse(JSON.stringify(book)))
  const view = (await review(fresh))!
  expect(view.lines.find((l) => l.id === '3')).toMatchObject({
    text: original,
    part: [original.indexOf(keep), original.indexOf(keep) + keep.length],
  })
  expect(await editProjectMemory(fresh, owner, view, { selected: ['1', '3', '4'] }, tomorrow)).toBe(
    true,
  )
  const next = await suggest(fresh, '重议', keep)
  expect(next.basis).toMatchObject({ excerpt: true, text: keep, later: [{ text: update }] })
  expect(await reviseProjectBasis(fresh, owner, next, original, tomorrow)).toBe(false)
  expect(await reviseProjectBasis(fresh, owner, next, '自己拍的', tomorrow)).toBe(true)
  await suggest(fresh, '继续聊', '自己拍的')
  book.receipts.find((r) => r.turn.id === '3')!.turn.text = original.replace('天台', '楼下')
  expect((await review(memory(book)))!.paused).toBe('source')
})

it('月底才开始记，能往前找回月初的限制，不丢中途的改口，只确认一次', async () => {
  const s = memory(await twoProjects(owner))
  const now = at(31, 15)
  const old = '第三个用夜景。'
  for (let i = 1; i <= 29; i++) {
    const text = i === 1 ? rule : i === 2 ? old : i === 15 ? update : '随手记' + i
    await say(s, owner, goal, String(i), text, at(i, 12), false)
  }
  await say(s, owner, 'reading', '30', '读书笔记', now, false)
  await say(s, owner, goal, '31', '另一段会话', now, false, '私聊')
  const before = await s.load(owner)
  const first = (await reviewProjectMemory(s, owner, goal, conversation, now))!
  expect(first.lines).toHaveLength(12)
  expect(first.remaining).toBe(17)
  const middle = (await expandProjectMemory(s, owner, first, 'earlier', now))!
  expect(middle.remaining).toBe(5)
  expect(middle.lines.find((l) => l.id === '15')?.text).toBe(update)
  const all = (await expandProjectMemory(s, owner, middle, 'earlier', now))!
  expect(all.remaining).toBe(0)
  expect(all.lines.map((l) => l.id)).toEqual(Array.from({ length: 29 }, (_, i) => String(i + 1)))
  expect(await expandProjectMemory(s, owner, all, 'earlier', now)).toBeUndefined()
  expect(await s.load(owner)).toEqual(before)
  expect(all.outside).toBe(true)
  const choice = { selected: ['15', '1'], skipOutside: true }
  const cropped = { ...all, lines: all.lines.filter((l) => l.text !== update) }
  expect(await editProjectMemory(s, owner, cropped, { ...choice, selected: ['2'] }, now)).toBe(
    false,
  )
  expect(await editProjectMemory(s, owner, all, { selected: choice.selected }, now)).toBe(false)
  expect(await editProjectMemory(s, owner, middle, choice, now)).toBe(false)
  expect(await editProjectMemory(s, owner, all, choice, now)).toBe(true)
  const { book } = await s.load(owner)
  book.facts.windows = [{ start: now, end: now + 30 }]
  const fresh = memory(book)
  const saved = (await reviewProjectMemory(fresh, owner, goal, conversation, now))!
  expect(saved.lines.map((l) => l.text)).toEqual([rule, update])
  const model = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).本人原话).toEqual([rule, update, request.text])
    return { kind: 'quiet' }
  })
  await suggestProjectStep(
    fresh,
    { ...request, until: now + 120, resume: saved.resume! },
    now,
    model,
  )
  expect(model).toHaveBeenCalledOnce()
})

it('本人可主动找回曾经没选的话，翻阅不解暂停，后到的改口令旧页面失效', async () => {
  const { s } = await setup()
  await say(s, owner, goal, '3', update, tomorrow, false)
  const view = (await review(s))!
  expect(view.lines.map((l) => l.id)).toEqual(['1', '3'])
  expect(await editProjectMemory(s, owner, view, { selected: ['2'] }, tomorrow)).toBe(false)
  const expanded = (await expandProjectMemory(s, owner, view, 'earlier', tomorrow))!
  expect(expanded).toMatchObject({ pending: ['3'], resume: null, remaining: 0 })
  expect(expanded.lines.map((l) => l.id)).toEqual(['1', '2', '3'])
  await say(s, owner, goal, '4', '日出换成日落。', tomorrow, false)
  expect(await expandProjectMemory(s, owner, view, 'earlier', tomorrow)).toBeUndefined()
  expect(await editProjectMemory(s, owner, expanded, { selected: ['2'] }, tomorrow)).toBe(false)
  const current = (await expandProjectMemory(s, owner, (await review(s))!, 'earlier', tomorrow))!
  expect(current.pending).toEqual(['3', '4'])
  expect(await editProjectMemory(s, owner, current, { selected: ['2', '4'] }, tomorrow)).toBe(true)
  expect((await review(s))!.lines.map((l) => l.id)).toEqual(['2', '4'])
})

it('超出容量先暂停，不截掉最早的约束，也不跳过最新的纠正', async () => {
  const { s, resume } = await setup(true)
  await say(s, owner, goal, '3', '新'.repeat(2400), tomorrow)
  const paused = (await review(s))!
  expect(paused).toMatchObject({ paused: 'limit', resume: null })
  expect(await editProjectMemory(s, owner, paused, { selected: ['1', '3'] }, tomorrow)).toBe(false)
  const model = vi.fn(offer)
  expect((await suggestProjectStep(s, { ...request, resume }, tomorrow, model)).kind).toBe('stale')
  expect(model).not.toHaveBeenCalled()
})

it('其他会话的发言、来源变化、整项结束都不能续用旧依据，关闭后仍能撤回', async () => {
  const { s, resume } = await setup(true)
  const { book } = await s.load(owner)
  expect(JSON.stringify(book.projectMemories)).not.toContain(rule)
  const other = memory(book)
  await say(other, owner, goal, '3', '另一段私聊。', tomorrow, true, '另一个会话')
  const view = (await review(other))!
  expect(view.resume).toBeNull()
  expect(view.lines.map((l) => l.id)).toEqual(['1'])
  const expanded = (await expandProjectMemory(other, owner, view, 'earlier', tomorrow))!
  expect(expanded.lines.map((l) => l.id)).toEqual(['1', '2'])
  expect(expanded.outside).toBe(true)
  expect(JSON.stringify(expanded)).not.toContain('另一段私聊')
  expect(view.outside).toBe(true)
  expect(JSON.stringify(view)).not.toContain('另一段私聊')
  expect(await editProjectMemory(other, owner, view, { selected: ['1'] }, tomorrow)).toBe(false)
  expect(
    await editProjectMemory(other, owner, view, { selected: ['3'], skipOutside: true }, tomorrow),
  ).toBe(false)
  expect(
    await editProjectMemory(other, owner, view, { selected: ['1'], skipOutside: true }, tomorrow),
  ).toBe(true)
  expect((await review(other))!.resume).toBeTruthy()
  const changed = structuredClone(book)
  changed.receipts[0]!.turn.text = '替换后的原话'
  const model = vi.fn(offer)
  expect(
    (await suggestProjectStep(memory(changed), { ...request, resume }, tomorrow, model)).kind,
  ).toBe('stale')
  const closed = structuredClone(book)
  closed.facts.matters.find((m) => m.id === goal)!.done = true
  expect(
    (await suggestProjectStep(memory(closed), { ...request, resume }, tomorrow, model)).kind,
  ).toBe('quiet')
  expect(model).not.toHaveBeenCalled()
  book.prefs.allowed = false
  const disabled = memory(book)
  expect(await editProjectMemory(disabled, owner, (await review(disabled))!, null, tomorrow)).toBe(
    true,
  )
})
