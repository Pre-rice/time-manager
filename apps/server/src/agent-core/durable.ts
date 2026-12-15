import { createBusinessTimeZone } from '@tm/shared'
import type { Ask } from './agreements'
import type { Exchange } from './commitments'
import { check, type Snapshot, type State } from './actions'
import { interpret, type Outcome, type Preferences } from './checkIn'
import { dueCheckIn, settle } from './review'

export type Turn = Exchange & { focus?: string }
type Receipt = { turn: Turn; at: number; outcome: Outcome; reply: string }
export type Book = { facts: Snapshot; state: State; prefs: Preferences; receipts: Receipt[] }
export type Edition = { revision: number; book: Book }

// 一次条件写入同时保存交代、唤醒和回执。模型调用期间不持有数据库锁。
export type Store = {
  load(owner: string): Promise<Edition>
  save(owner: string, revision: number, book: Book): Promise<boolean>
  due(now: number): Promise<string[]>
}

async function read(store: Store, owner: string, now: number) {
  const { revision, book } = await store.load(owner)
  if (book.facts.owner !== owner) throw new Error('账号不符')
  check(book.state, book.facts, now)
  return { revision, book: structuredClone(book) }
}

function existing(book: Book, turn: Turn) {
  const receipt = book.receipts.find((r) => r.turn.id === turn.id)
  if (
    receipt &&
    (receipt.turn.text !== turn.text ||
      receipt.turn.focus !== turn.focus ||
      receipt.turn.owner !== turn.owner)
  )
    throw new Error('同一条消息的内容不一致')
  return receipt
}

function apply(book: Book, outcome: Outcome) {
  const { facts, prefs } = book
  if (outcome.kind !== 'add' && outcome.kind !== 'stop') return outcome.reply
  facts.version++
  if (outcome.kind === 'stop') {
    facts.checkIns = facts.checkIns!.filter((q) => q.id !== outcome.id)
    return '这次就不再问了。'
  }
  const q = outcome.question
  facts.checkIns = [...(facts.checkIns ?? []), q]
  const zone = createBusinessTimeZone(prefs.timeZone)
  const time = (minute: number) => zone.format(new Date(minute * 60000)).slice(0, 16)
  const title = facts.matters.find((m) => m.id === q.matterId)!.title
  const stop = {
    none: '',
    submitted: '如果之前你说已经交了，我就不问了。',
    finished: '如果之前你说已经做完，我就不问了。',
  }[q.stop]
  const topic = { finished: '是否做完', submitted: '是否提交', progress: '的进展' }[q.topic]
  return `已安排在 ${time(Math.max(q.start, facts.quietUntil ?? q.start))} 至 ${time(q.end).slice(-5)} 间问一次「${title}」${topic}。${stop}这次不查平台。`
}

export async function receive(store: Store, input: Turn, now: number, ask: Ask) {
  const turn = structuredClone(input)
  const { owner, id, text } = turn
  if (!owner.trim() || !id.trim() || !text.trim()) throw new Error('本人消息无效')
  const { revision, book } = await read(store, owner, now)
  const prior = existing(book, turn)
  if (prior) return prior
  const { answer, outcome } = await interpret(book.facts, book.prefs, now, turn, ask)
  const receipt = {
    turn,
    at: now,
    outcome,
    reply: [answer, apply(book, outcome)].filter(Boolean).join('\n'),
  }
  book.receipts.push(receipt)
  // 更新唤醒，不能等用户下次打开才发现约定。其余主动服务不在这个实验进程里执行。
  if (outcome.kind === 'add' || outcome.kind === 'stop') schedule(book, now)
  if (await store.save(owner, revision, book)) return receipt
  const matched = existing((await read(store, owner, now)).book, turn)
  if (matched) return matched
  throw new Error('期间记录已变化，本次未写入，请重新判断')
}

// 这份实验记录只负责约定询问。没有未结项时，存储层不需要再调度它。
function schedule(book: Book, now: number) {
  const { facts, state, prefs } = book
  if (state.pending) throw new Error('不能接管其他待执行动作')
  const open = (facts.checkIns ?? []).filter(
    (q) =>
      prefs.allowed &&
      q.end > now &&
      facts.matters.some(
        (m) => m.id === q.matterId && !m.done && (m.due === null || m.due > now),
      ) &&
      !state.contacts.some((c) => c.checkIn === q.id),
  )
  facts.checkIns = open
  const times = open.map((q) => {
    const start = Math.max(q.start, now, facts.quietUntil ?? now)
    return Math.min(q.end, start)
  })
  state.next = times.length ? Math.min(...times) : now + facts.cadence
  state.reason = times.length ? '约定询问' : '暂无待询问事项'
  state.version = facts.version
}

export async function wake(store: Store, owner: string, now: number) {
  const { revision, book } = await read(store, owner, now)
  if (book.state.next > now && book.facts.version === book.state.version) return
  schedule(book, now)
  const pending = dueCheckIn(book.state, book.facts, now)
  const { state, message } = settle(
    { ...book.state, pending: pending ?? null },
    book.facts,
    now,
    new Map(),
  )
  book.state = state
  schedule(book, now)
  if (!pending && book.state.next <= now) book.state.next = now + 1
  if (await store.save(owner, revision, book)) return message
  // 竞争失败的模拟消息不得返回。仍然到期的记录由下一轮扫描继续处理。
  return
}
