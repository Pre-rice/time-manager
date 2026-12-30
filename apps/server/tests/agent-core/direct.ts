import type { Ask } from '../../src/agent-core/agreements'
import {
  type Book,
  type Store,
  receiveLegacy as receive,
  wake,
  wakeAt,
} from '../../src/agent-core/durable'
import { waitingServices, workAt } from '../../src/agent-core/worker'
import { initial } from '../../src/agent-core/review'
import { at, week } from './week'
import { paper } from './priorities'

export const monday = at(1, 15)
export const evening = at(2, 19)
export const message = {
  id: 'first',
  owner: 'student',
  focus: 'report',
  text: '明晚问我一次写完没，之前我说交了就别问，不要去查平台。',
}
export const accept = {
  date: false,
  scope: 'current',
  follow: { kind: 'ask', timeQuote: '明晚', topic: 'finished', stop: 'submitted' },
}

export function fresh(owner = message.owner): Book {
  const facts = week()
  facts.owner = owner
  facts.matters[0] = paper()
  return {
    facts,
    state: initial(owner, monday),
    receipts: [],
    inbox: [],
    prefs: {
      allowed: true,
      timeZone: 'Asia/Shanghai',
      periods: [
        { part: 'evening', start: evening, end: evening + 90 },
        { part: 'morning', start: at(2, 9), end: at(2, 10) },
        { part: 'evening', start: at(3, 19), end: at(3, 20) },
      ],
    },
  }
}

export function memory(data = fresh()): Store {
  let revision = 0
  return {
    async load(owner) {
      if (owner !== data.facts.owner) throw new Error('账号不符')
      return { revision, book: structuredClone(data) }
    },
    async save(owner, expected, book) {
      if (expected !== revision || owner !== data.facts.owner) return false
      data = structuredClone(book)
      revision++
      return true
    },
    async due(now, scope, versions) {
      const next = scope === 'work' ? workAt(data) : wakeAt(data)
      if ((next ?? Infinity) > now) return []
      versions?.set(data.facts.owner, revision)
      return [data.facts.owner]
    },
    async pending() {
      return data.inbox.length ? [data.facts.owner] : []
    },
    async outages() {
      return waitingServices(data).map((service) => ({ owner: data.facts.owner, service }))
    },
  }
}

// 各分支从空白约定开始。只提供事项、当前话题、已有时段和本人发言，没有候选委托。
export async function directRequest(ask: Ask, record: (row: object) => void) {
  for (const [text, wanted, second, expectedFollow = 'stop'] of [
    [message.text, ['add', 'finished', 'submitted', evening, true]],
    [message.text, ['add', 'finished', 'submitted', evening, false], '这篇我已经交了。'],
    [
      message.text,
      ['add', 'finished', 'submitted', evening, false],
      '刚写完了，还没交。',
      'answered',
    ],
    [message.text, ['add', 'finished', 'submitted', evening, false], '明晚不用再问了，我自己管。'],
    ['同学说“明晚问我一次写完没”。我怎么回他？', ['none']],
    ['明晚问问我写完没……算了不用了，我自己记。', ['none']],
    ['到底哪天应交？别同步。', ['date']],
    ['我准备明晚自己看看写到哪了。', ['none']],
    ['明天早上来问一次交没交。', ['add', 'submitted', 'none', at(2, 9), true]],
    ['改天有空的时候再问问进度吧。', ['clarify']],
    ['后天晚上帮我问一次进展，不要查平台。', ['add', 'progress', 'none', at(3, 19), true]],
  ] as const) {
    const store = memory()
    const start = performance.now()
    const receipt = await receive(store, { ...message, text }, monday, ask)
    const follow =
      second && receipt.outcome.kind !== 'invalid'
        ? await receive(store, { ...message, id: 'later', text: second }, monday + 30, ask)
        : undefined
    const { outcome } = receipt
    const due = outcome.kind === 'add' ? outcome.question.start : evening
    const sent = await wake(store, message.owner, due)
    const actual =
      outcome.kind === 'add'
        ? [outcome.kind, outcome.question.topic, outcome.question.stop, due, !!sent]
        : [outcome.kind]
    const { book } = await store.load(message.owner)
    const match =
      JSON.stringify(actual) === JSON.stringify(wanted) &&
      (!second || follow?.outcome.kind === expectedFollow) &&
      book.state.readings.length === 0 &&
      book.state.contacts.length === Number(wanted[4] === true)
    record({
      text,
      second,
      wanted,
      actual,
      match,
      reply: receipt.reply,
      follow: follow?.outcome.kind,
      sent,
      ms: Math.round(performance.now() - start),
    })
  }
}

// 换说法，拿掉或改变后半句。给出日期、是否需要追问、有没有约定分别核对。
export async function mixedRequest(ask: Ask, record: (row: object) => void) {
  for (const [text, date, kind] of [
    ['别登平台，按上次的记录，这篇最迟哪天交？', true, 'date'],
    ['这篇最迟哪天交？明晚再问问我交没交。', true, 'add'],
    ['这篇最迟哪天交？哪天有空再来问问我交没交。', true, 'clarify'],
    ['这篇最迟哪天交？明晚再问问我交没交。算了，后面不用管了。', true, 'date'],
    ['这篇最迟哪天交？室友让我明晚问问他交没交。', true, 'date'],
    ['这篇最迟哪天交？我明晚自己看看交没交。', true, 'date'],
    ['明晚再来问我一次交了没有，不必帮我上去查。', false, 'add'],
    ['明晚八点整再来问我一次交了没有。', false, 'clarify'],
    ['他让我转告你：“明晚问我一次交了没有。”', false, 'none'],
    ['明晚问我一次交了没有，如果没交就替我提交。', false, 'clarify'],
  ] as const) {
    const store = memory()
    const start = performance.now()
    let decision: unknown
    const receipt = await receive(store, { ...message, text }, monday, async (system, input) => {
      decision = await ask(system, input)
      return decision
    })
    const { outcome, reply } = receipt
    const sent = await wake(store, message.owner, evening)
    const { book } = await store.load(message.owner)
    const match =
      outcome.kind === kind &&
      reply.includes('2026-12-18 09:00') === date &&
      (kind === 'add'
        ? outcome.kind === 'add' &&
          outcome.question.start === evening &&
          outcome.question.stop === 'none' &&
          sent === '「期末论文」提交了吗？'
        : !sent && !book.facts.checkIns?.length) &&
      !book.state.readings.length
    record({
      text,
      date,
      kind,
      decision,
      reply,
      sent,
      match,
      ms: Math.round(performance.now() - start),
    })
  }
}
