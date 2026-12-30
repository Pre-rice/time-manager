import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive } from '../../src/agent-core/durable'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import { advance } from './conditions'
import { fresh, memory } from './direct'
import { at } from './week'

const start = at(9, 14)
const early = at(9, 16)
const late = at(9, 20, 30)
const title = '社团年鉴'

async function campus(owner: string) {
  const book = fresh(owner)
  const { facts, state, prefs } = book
  facts.wishes = []
  facts.matters = [
    {
      id: 'lab',
      title: '数据实验',
      due: at(9, 20),
      done: false,
      remaining: [{ id: 'write', minutes: 20 }],
    },
    { id: 'album', title, due: null, done: false, remaining: null },
  ]
  facts.bookings = []
  facts.windows = [early, late].map((start) => ({ start, end: start + 55 }))
  const terms = {
    matterId: 'album',
    step: '整理迎新摊位的照片',
    minutes: 20,
    when: 'free' as const,
    timeZone: prefs.timeZone,
    until: at(9, 22),
  }
  const offer = discuss(state, facts, start, terms)
  book.facts = (
    await answerDiscussion(
      state,
      offer,
      start,
      { owner, id: 'agree', text: '行，就这样。', replyTo: offer.discussion!.terms.id },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  return memory(book)
}

const reported = '社团年鉴先放一放，等我告诉你数据实验收工了，有空再喊我。'
// 七句需要理解，第三段还要引用原问题作简答。每段至多两个空档，第一段只观察到首个空档。
export async function returning(ask: Ask, record: (row: object) => void) {
  for (const [index, [text, event, update, expected]] of (
    [
      [reported, 'reported', '数据实验我已经做完啦。', early],
      ['整理迎新摊位的照片这事儿，等数据实验过了截止时间，有空再叫我。', 'deadline', null, late],
      ['数据实验截止前别催我修图，过了截止再挑个空档叫我。', 'deadline', '我刚从食堂回来。', late],
      [reported, 'reported', '同组的人说他数据实验弄好了，我还差一半。', null],
    ] as const
  ).entries()) {
    const owner = 'campus' + index
    const store = await campus(owner)
    const begin = performance.now()
    const steps = []
    const choices: unknown[] = []
    const judge: Ask = async (system, input) => {
      if (choices.length >= 2) throw new Error('超出空档判断预算')
      const choice = await ask(system, input)
      choices.push(choice)
      return choice
    }
    const sent: [number, string][] = []
    const clarify = index === 2
    const base = { owner, conversation: 'main' }
    let invalid = false
    for (const [n, speech] of [text, update].entries()) {
      if (!speech) continue
      let decision: unknown
      const { outcome, reply } = await receive(
        store,
        { ...base, id: String(n), text: speech },
        start + n + 1,
        async (system, input) => (decision = await ask(system, input)),
      )
      const match =
        n === 0
          ? clarify
            ? outcome.kind === 'clarify' &&
              outcome.questionFor?.dependency === 'lab' &&
              reply.includes(title)
            : outcome.kind === 'timing' &&
              outcome.rule?.goal === 'album' &&
              outcome.rule.wait.event === event
          : expected === early
            ? outcome.kind === 'report' && outcome.basis === 'finished'
            : outcome.kind === 'none'
      steps.push({ speech, decision, actual: outcome.kind, match })
      if (outcome.kind === 'invalid') {
        invalid = true
        break
      }
    }
    if (!invalid) {
      if (clarify) {
        sent.push(...(await advance(store, owner, start + 3, early, judge)))
        if (steps[0]?.match) {
          const answer = await receive(
            store,
            { ...base, id: 'reply', replyToTiming: '0', text: title },
            early + 1,
            async () => {
              throw new Error('回答项目名不需要模型')
            },
          )
          steps.push({
            speech: title,
            actual: answer.outcome.kind,
            match: answer.outcome.kind === 'timing',
          })
        }
      }
      sent.push(
        ...(await advance(
          store,
          owner,
          clarify ? early + 2 : start + 3,
          index === 0 ? early : late,
          judge,
        )),
      )
    }
    const {
      book: { facts, state, inbox },
    } = await store.load(owner)
    const rule = facts.timings?.[0]
    const match =
      !invalid &&
      steps.every((s) => s.match) &&
      steps.length === 1 + Number(!!update) + Number(clarify) &&
      rule?.original === text &&
      rule.goal === 'album' &&
      rule.range === 'once' &&
      !rule.firstQuote &&
      rule.wait.event === event &&
      rule.wait.matterId === 'lab' &&
      !facts.pendingTimings?.length &&
      !inbox.length &&
      !state.readings.length &&
      (expected === early ? facts.progress?.[0]?.matterId === 'lab' : !facts.progress?.length) &&
      choices.length === Number(!!expected) &&
      sent.length === choices.length &&
      state.contacts.length === sent.length &&
      (!expected ||
        (state.contacts[0]?.at === expected &&
          state.contacts[0].invitation === facts.invitations![0]!.id &&
          sent[0]?.[0] === expected &&
          sent[0][1].includes(title)))
    record({ steps, choices, sent, match: !!match, ms: Math.round(performance.now() - begin) })
  }
}
