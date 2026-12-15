import type { Ask } from '../../src/agent-core/agreements'
import { type Book, type Store, receive, wake } from '../../src/agent-core/durable'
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
  kind: 'ask',
  item: 1,
  day: 1,
  part: 'evening',
  timeQuote: '明晚',
  topic: 'finished',
  stop: 'submitted',
}

export function fresh(owner = message.owner): Book {
  const facts = week()
  facts.owner = owner
  facts.matters[0] = paper()
  return {
    facts,
    state: initial(owner, monday),
    receipts: [],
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
    async due(now) {
      return data.facts.checkIns?.length && data.state.next <= now ? [data.facts.owner] : []
    },
  }
}

// 各分支从空白约定开始。只提供事项、当前话题、已有时段和本人发言，没有候选委托。
export async function directRequest(ask: Ask, record: (row: object) => void) {
  for (const [text, wanted, second] of [
    [message.text, ['add', 'finished', 'submitted', evening, true]],
    [message.text, ['add', 'finished', 'submitted', evening, false], '这篇我已经交了。'],
    [message.text, ['add', 'finished', 'submitted', evening, true], '刚写完了，还没交。'],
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
    const follow = second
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
      (!second || follow?.outcome.kind === (wanted[4] ? 'none' : 'stop')) &&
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
