import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import {
  receiveLegacy as receive,
  wake,
  wakeAt,
  type Book,
  type Store,
} from '../../src/agent-core/durable'
import type { Ask } from '../../src/agent-core/agreements'
import type { Invitation } from '../../src/agent-core/commitments'
import { fresh, monday, memory } from './direct'
import { at } from './week'
import { z } from 'zod'

export const warning = at(2, 18, 25)
export const gap = at(2, 21, 15)
export const student = 'student'

// 论文只等提交。演示要在今晚九点前做完，另有一份本人原样接受的目标邀请。
export async function night(owner = student, start = warning, after?: Invitation['after']) {
  const book = fresh(owner)
  const { state, facts, prefs } = book
  prefs.periods = [{ part: 'evening', start, end: at(2, 20, 30) }]
  facts.startWarning = { original: facts.wishes.shift()!, timeZone: prefs.timeZone }
  facts.matters[0]!.remaining = []
  facts.matters[1]!.due = at(2, 21)
  facts.matters.push({
    id: 'audio',
    title: '校园声音档案',
    due: null,
    done: false,
    remaining: null,
  })
  facts.bookings = []
  facts.windows = [
    { start: at(2, 19), end: at(2, 21) },
    { start: gap, end: gap + 30 },
  ]
  const terms = {
    ...(after && { after }),
    matterId: 'audio',
    when: 'free' as const,
    minutes: 20,
    step: '标出两段雨声的起止位置',
    until: at(3, 0),
    timeZone: prefs.timeZone,
  }
  const current = discuss(state, facts, monday, terms)
  const accepted = await answerDiscussion(
    state,
    current,
    monday,
    { owner, id: 'agree', text: '好，就这样。', replyTo: current.discussion!.terms.id },
    terms,
    async () => ({ answer: 'accept' }),
  )
  if (accepted.result !== 'accept') throw new Error('目标邀请未成立')
  book.facts = accepted.facts
  return book
}

export async function arrange(store: Store, owner = student) {
  return receive(
    store,
    { owner, id: 'essay', conversation: 'main', text: '明晚问我一次期末论文交没交。' },
    monday + 1,
    async () => ({
      scope: 'current',
      date: false,
      follow: { kind: 'ask', topic: 'submitted', stop: 'none', timeQuote: '明晚' },
    }),
  )
}

// 只能沿保存的唤醒时间前进。每一步重新读取，同一分钟不能依靠回放脚本重复调用来找齐内容。
export async function runNight(data: Book, ask?: Ask) {
  const store = memory(data)
  await arrange(store)
  const load = async () => (await store.load(student)).book
  const sent: { at: number; text: string }[] = []
  const times: number[] = []
  for (;;) {
    const now = wakeAt(await load())
    if (now === null || now > gap + 30) break
    if (now <= (times.at(-1) ?? monday) || times.length >= 15) throw new Error('后台回顾没有推进')
    times.push(now)
    const text = await wake(store, student, now, ask)
    if (text) sent.push({ at: now, text })
  }
  return { times, sent, book: await load() }
}

const validChoice = z.strictObject({
  picks: z.array(z.literal(1)).max(1),
  reason: z.string().trim().min(1),
})
export async function eveningReview(ask: Ask, record: (row: object) => void) {
  return evaluate(ask, record, [
    ['要赶截止的时候想留点余量，演示截止之后有空再叫我剪录音。', false, gap],
    ['一有空就想先剪一小段录音，能按时做完别的事就行。', false, at(2, 19)],
    ['我想把录音留到晚上九点以后再弄。', true, gap],
    ['晚上九点后容易犯困，声音档案想早点接着做。', true, at(2, 19)],
    ['今天头痛，今晚有空也想自己休息，不想聊个人项目。', false, null],
    ['今天头痛，今晚有空也想自己休息，不想聊个人项目。', true, null],
    ['演示没确认做完之前，我不想考虑个人项目。', false, null],
  ])
}

// 不改变模型输入代码。每次只换本人的条件或演示的状态，核对同一晚两次机会。
export async function eveningContrast(ask: Ask, record: (row: object) => void) {
  const time = '演示的截止时间一过，遇到第一个空档就提一下声音档案，不管我做没做完。'
  const progress = '演示做完就找最早的空档叫我剪录音。要是没做完，过了点也别叫。'
  return evaluate(ask, record, [
    [time, false, gap],
    [time, true, gap],
    [progress, false, null],
    [progress, true, at(2, 19)],
    ['只考虑七点那个空档，剪完录音到必须动手做演示之间能留出一刻钟才叫我。', false, null],
    ['只考虑七点那个空档，剪完录音到必须动手做演示之间能留出五分钟就叫我。', false, at(2, 19)],
  ])
}

async function evaluate(
  ask: Ask,
  record: (row: object) => void,
  cases: [string, boolean, number | null][],
) {
  for (const [preference, done, expected] of cases) {
    const data = await night()
    data.facts.matters[1]!.done = done
    data.facts.wishes.push(preference)
    const decisions: unknown[] = []
    const start = performance.now()
    const { times, sent, book } = await runNight(data, async (system, input) => {
      if (decisions.length >= 2) throw new Error('超出本段判断预算')
      const result = await ask(system, input)
      decisions.push(result)
      return result
    })
    const first = sent[0]
    const actual = book.state.contacts.filter((c) => c.invitation).map((c) => c.at)
    const match =
      decisions.length === (expected === at(2, 19) ? 1 : 2) &&
      decisions.every((d) => validChoice.safeParse(d).success) &&
      first?.at === warning &&
      first.text.includes('期末论文') &&
      first.text.includes('19:30') === !done &&
      sent.length === (expected ? 2 : 1) &&
      (expected ? actual.length === 1 && actual[0] === expected : actual.length === 0)
    record({
      preference,
      done,
      expected,
      actual,
      match,
      times,
      sent,
      decisions,
      ms: Math.round(performance.now() - start),
    })
  }
}
