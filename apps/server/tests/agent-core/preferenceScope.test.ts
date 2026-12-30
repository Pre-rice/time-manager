import { expect, it } from 'vitest'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import { receiveLegacy as receive, receiveTogether, type Store } from '../../src/agent-core/durable'
import { advance, late, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { answer } from './sharedReading'
import { at } from './week'

const midnight = at(3, 0)
const tonight = '今晚先别提毕业短片了。'
const restart = async (s: Store) => memory(JSON.parse(JSON.stringify(await saved(s))))
const model =
  (range: string, rangeQuote: string | null, event = 'pause', goalQuote?: string) =>
  async () => ({
    scope: 'current',
    date: false,
    follow: { kind: 'timing', event, range, rangeQuote, goalQuote },
  })

async function setup(enabled = false) {
  const s = memory(await project(owner))
  if (enabled) {
    await feed(s, { ...task, title: '古建调研', course: '建筑史' })
    await feed(s, sample)
    await feed(s, { ...coverage, read: null })
    const { book, revision } = await s.load(owner)
    book.facts.matters.find((m) => m.submission && m.title.includes('古建调研'))!.remaining = []
    book.facts.version++
    await s.save(owner, revision, book)
  }
  return s
}

for (const enabled of [true, false])
  for (const focus of [true, false])
    it.each(['today', 'once', 'ongoing'])(
      `另一课提醒 ${enabled}，项目内 ${focus}，今晚被标作 %s，次日晚仍应邀请`,
      async (range) => {
        const s = await setup(enabled)
        let shared = false
        let separate = false
        const r = await receiveTogether(
          s,
          { ...say(tonight), ...(focus && { focus: 'film' }) },
          evening - 1,
          async (system, input) => {
            const d = JSON.parse(input)
            if (d.本人这次说) {
              separate = true
              return model(range, '今晚', 'pause', '毕业短片')()
            }
            const result = await answer(system, input)
            if (d.当前事项) {
              shared = true
              if (range !== 'today') return { ...(result as object), current: { kind: '另办' } }
            }
            return result
          },
        )
        expect(shared).toBe(enabled && focus)
        expect(separate).toBe(!shared || range !== 'today')
        expect(r.reply).toContain('今天「毕业短片」')
        expect((await saved(s)).facts.timings).toEqual([
          {
            goal: 'film',
            original: tonight,
            turn: 'change',
            range: 'today',
            until: midnight,
            wait: { event: 'pause' },
          },
        ])
        expect(await advance(s, owner, evening - 1, midnight - 1)).toEqual([])
        const next = await restart(s)
        expect(await advance(next, owner, midnight, tomorrow + 5)).toEqual([
          [tomorrow, expect.stringContaining('毕业短片')],
        ])
        const { facts, state, inbox } = await saved(next)
        expect(state.contacts).toMatchObject([
          { at: tomorrow, invitation: facts.invitations![0]!.id },
        ])
        expect(inbox).toEqual([])
      },
    )

it('先约长期条件，再约本次例外和今晚暂停。分别撤回一层，换下一步时重问，长期条件仍有效', async () => {
  const s = await setup()
  const future = '今后毕业短片等我说期末论文写完再提。'
  await receive(s, say(future, 'future'), monday + 1, model('ongoing', '今后', 'reported'))
  await receive(
    s,
    say('这次毕业短片等期末论文截止再提。', 'once'),
    monday + 2,
    model('once', '这次', 'deadline'),
  )
  await receive(s, say(tonight), evening - 3, model('ongoing', '今晚'))
  const b = await saved(s)
  expect(b.facts.timings).toMatchObject([
    { range: 'ongoing', original: future, wait: { event: 'reported' } },
    { range: 'once', invitation: b.facts.invitations![0]!.id, wait: { event: 'deadline' } },
    { range: 'today', until: midnight, wait: { event: 'pause' } },
  ])
  const keep = await restart(s)
  expect(await advance(keep, owner, evening - 2, midnight - 1)).toEqual([])
  expect(await advance(await restart(keep), owner, midnight)).toEqual([
    [tomorrow, expect.stringContaining('毕业短片')],
  ])

  const remove = await restart(s)
  const undo = await receive(
    remove,
    say('取消毕业短片今天的暂停。', 'undo'),
    evening - 2,
    model('today', '今天', 'forget'),
  )
  expect(undo.reply).toContain('已移除「毕业短片」今天')
  expect(await advance(remove, owner, evening - 1, late)).toEqual([
    [late, expect.stringContaining('毕业短片')],
  ])
  const book = await saved(remove)
  const terms = {
    matterId: 'film',
    step: '剪辑第二段',
    minutes: 20,
    when: 'free' as const,
    timeZone: book.prefs.timeZone,
    until: at(4, 0),
  }
  const offer = discuss(book.state, book.facts, late + 1, terms)
  const next = offer.discussion!.terms
  expect(next.original).toContain(future)
  book.facts = (
    await answerDiscussion(
      book.state,
      offer,
      late + 2,
      { owner, id: 'again', text: '好', replyTo: next.id },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  const renewed = await restart(memory(book))
  expect(await advance(renewed, owner, midnight)).toEqual([])
  await receive(renewed, say('期末论文写完了。', 'done'), tomorrow + 1, async () => ({
    scope: 'current',
    date: false,
    follow: { kind: 'report', status: 'finished' },
  }))
  expect(await advance(renewed, owner, tomorrow + 2, tomorrow + 5)).toEqual([
    [tomorrow + 2, expect.stringContaining('剪辑第二段')],
  ])
  expect((await saved(renewed)).state.contacts.map((c) => c.invitation)).toEqual([
    b.facts.invitations![0]!.id,
    next.id,
  ])

  const revert = await restart(s)
  await receive(
    revert,
    say('取消毕业短片这次的偏好。', 'reset'),
    evening - 2,
    model('once', '这次', 'forget'),
  )
  expect((await saved(revert)).facts.timings?.map((t) => t.range)).toEqual(['ongoing', 'today'])
  expect(await advance(revert, owner, evening - 1)).toEqual([])
})

it.each([
  ['这次毕业短片先别提。', 'ongoing', '这次'],
  ['别把今晚当成以后，毕业短片先放放。', 'ongoing', '以后'],
  ['毕业短片等期末论文截止以后再提。', 'ongoing', '以后'],
  ['毕业短片暂时别提。', 'ongoing', '暂时'],
  ['不是今后都不提毕业短片。', 'ongoing', '今后'],
  ['今晚起先别提毕业短片。', 'today', '今晚'],
  ['这周先别提毕业短片。', 'once', null],
  [tonight, 'once', null],
] as const)(
  '核对不了期限时只暂缓到当天结束，不能答个项目名就写入 %s',
  async (text, range, quote) => {
    const s = await setup()
    const r = await receive(
      s,
      say(text),
      evening - 2,
      model(range, quote, text.includes('截止') ? 'deadline' : 'pause'),
    )
    expect(r.outcome).toMatchObject({ kind: 'clarify', unresolved: true })
    const b = await saved(s)
    expect(b.facts.timings ?? []).toEqual([])
    expect(b.facts.pendingTimings?.[0]).not.toHaveProperty('change')
    expect(b.facts.pendingTimings?.[0]?.options).toMatchObject([{ goal: 'film', until: midnight }])
    expect(await advance(await restart(s), owner, evening - 1)).toEqual([
      [tomorrow, expect.stringContaining('毕业短片')],
    ])
  },
)

it('不能把项目标题当成期限', async () => {
  const b = await project(owner)
  b.facts.matters[1]!.title = '以后再见'
  const s = memory(b)
  const r = await receive(s, say('以后再见先放一放。'), evening - 1, model('ongoing', '以后'))
  expect(r.outcome.kind).toBe('clarify')
  expect((await saved(s)).facts.timings ?? []).toEqual([])
})

it('简称追问按最初的当晚保存，答复项目名也不能扩大范围或挪到明天', async () => {
  const s = await setup()
  const text = '今晚别提醒我剪片子。'
  const question = await receive(
    s,
    say(text),
    evening - 2,
    model('once', '今晚', 'pause', '剪片子'),
  )
  expect(question.reply).toContain('今天先不提')
  const pending = (await saved(s)).facts.pendingTimings![0]!
  expect(pending).toMatchObject({
    change: { range: 'today', rangeQuote: '今晚' },
    options: [{ until: midnight }],
  })
  for (const now of [evening - 1, midnight]) {
    const branch = await restart(s)
    const reply = await receive(
      branch,
      { ...say('毕业短片', 'reply'), replyToTiming: 'change' },
      now,
      async () => null,
    )
    expect(reply.outcome.kind).toBe(now === midnight ? 'dismiss' : 'timing')
    const b = await saved(branch)
    if (now === midnight) expect(b.facts.timings ?? []).toEqual([])
    else
      expect(b.facts.timings).toMatchObject([{ original: text, range: 'today', until: midnight }])
    expect(await advance(branch, owner, now)).toEqual([
      [tomorrow, expect.stringContaining('毕业短片')],
    ])
  }
})

it('明确本次和截止以后同时出现，保留本次的等待条件', async () => {
  const s = await setup()
  const r = await receive(
    s,
    say('这次等期末论文截止以后再叫我做毕业短片。'),
    evening - 1,
    model('once', '这次', 'deadline'),
  )
  expect(r.outcome).toMatchObject({ kind: 'timing', range: 'once' })
  expect(await advance(s, owner, evening)).toEqual([[late, expect.stringContaining('毕业短片')]])
})

it('旧追问误存为长期，即便隔天答出正确项目名也不能写入', async () => {
  const s = await setup()
  await receive(
    s,
    say('今晚别提醒我剪片子。'),
    evening - 2,
    model('today', '今晚', 'pause', '剪片子'),
  )
  const b = await saved(s)
  const pending = b.facts.pendingTimings![0]!
  pending.change!.range = 'ongoing'
  pending.options[0]!.until = at(4, 0)
  const old = memory(b)
  const r = await receive(
    old,
    { ...say('毕业短片', 'reply'), replyToTiming: 'change' },
    midnight,
    async () => null,
  )
  expect(r.outcome.kind).toBe('dismiss')
  expect((await saved(old)).facts.timings ?? []).toEqual([])
  expect(await advance(old, owner, midnight)).toEqual([
    [tomorrow, expect.stringContaining('毕业短片')],
  ])
})

it('撤销今天不能删长期。跨午夜才返回时也不能声称刚撤掉了今天的偏好', async () => {
  const s = await setup()
  await receive(
    s,
    say('今后毕业短片等我说期末论文写完再提。', 'long'),
    monday + 1,
    model('ongoing', '今后', 'reported'),
  )
  await receive(s, say(tonight), evening - 2, model('today', '今晚'))
  const existing = (await saved(s)).facts.timings
  for (const range of ['once', 'ongoing', 'today']) {
    const branch = await restart(s)
    const r = await receive(
      branch,
      say('撤销毕业短片今天的暂停。', 'undo'),
      evening - 1,
      model(range, '今天', 'forget'),
      () => (range === 'today' ? midnight : evening - 1),
    )
    expect(r.outcome.kind).toBe('clarify')
    expect((await saved(branch)).facts.timings).toEqual(existing)
    expect(await advance(branch, owner, range === 'today' ? midnight : evening)).toEqual([])
  }
})

it('撤销长期偏好不替本人解除另一条暂缓。按原邀请时区等到午夜', async () => {
  const b = await project(owner)
  b.prefs.timeZone = 'Asia/Tokyo'
  b.facts.windows.splice(2, 0, { start: midnight - 30, end: midnight })
  const s = memory(b)
  await receive(s, say('今后毕业短片先别提。', 'long'), monday + 1, model('ongoing', '今后'))
  await receive(s, say(tonight), evening - 2, model('once', null))
  await receive(
    s,
    say('取消毕业短片今后的暂停。', 'undo'),
    evening - 1,
    model('ongoing', '今后', 'forget'),
  )
  const { facts } = await saved(s)
  expect(facts.timings).toEqual([])
  expect(facts.pendingTimings?.[0]?.options[0]?.until).toBe(midnight)
  expect(await advance(await restart(s), owner, evening)).toEqual([
    [tomorrow, expect.stringContaining('毕业短片')],
  ])
})
