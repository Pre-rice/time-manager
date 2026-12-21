import { isDeepStrictEqual } from 'node:util'
import { active, alertAt } from './actions'
import {
  read,
  applyControls,
  waitingFor,
  schedule,
  type Book,
  type Edition,
  type Store,
} from './durable'
import { independent, recoveryFor, completeTurn, requestLimit } from './responsibilities'
import { pendingScope, offersStopReading } from './turnReading'
import {
  contactTargets,
  pendingSubmissions,
  sameContact,
  stopped,
  type Target,
} from './submissionContact'

type Pending = Book['inbox'][number]
type Choice = { owner: string; revision: number; id: string; text: string } & (
  | { kind: 'stopReading'; title: string; matterId: string; grant: string; confirmation: string }
  | { kind: 'keepReminder'; target: Target }
)

// 只有整句明确指向一份仍有效的查阅，才能让本人一次确认处理整句。
// 复合改口不能只办前半句就移除后半句的保护。
function reading(book: Book, e: Pending) {
  if (stopped(e.alerts).length || e.quoted || e.signal || e.turn.replyToTiming) return
  const text = e.turn.text
  const scope = pendingScope(book, text, undefined, true)
  if (scope.size !== 1) return
  const jobs =
    book.preparations?.filter((j) => scope.has(j.matterId) && j.step.kind !== 'end') ?? []
  const job = jobs[0]
  if (jobs.length !== 1 || !job?.confirmation || (e.turn.focus && e.turn.focus !== job.matterId))
    return
  const { grant, matterId, confirmation } = job
  if (
    !e.preparations?.some(
      (p) => p.grant === grant && p.matterId === matterId && p.confirmation === confirmation,
    )
  )
    return
  const title = book.facts.matters.find((m) => m.id === matterId)?.title
  if (!title || !offersStopReading(text, title)) return
  return { kind: 'stopReading' as const, title, grant, matterId, confirmation }
}

function describe({ book, revision }: Edition, now: number) {
  const { facts, state } = book
  const title = (id: string) => facts.matters.find((m) => m.id === id)?.title
  const pending = waitingFor(book).map(({ ids, entry: e }, index) => {
    const { id, text, owner } = e.turn
    if (owner !== facts.owner) throw Error('收件账号不符')
    const base = { id, text, owner, revision }
    const recovery =
      index && !independent(book, index) ? { kind: 'ordered' as const } : recoveryFor(e)
    const choices: Choice[] = []
    const questions = (facts.checkIns ?? [])
      .filter((q) => q.awaiting && !q.needsTime && (!ids.size || ids.has(q.matterId)))
      .map(({ matterId, start, end }) => ({
        matterId,
        title: title(matterId),
        start,
        end,
        expired: end <= now,
      }))
    const held = pendingSubmissions(book, [{ ids, entry: e }])
    const submissions = facts.matters
      .filter((m) => held.includes(m.id) && active(m, now))
      .map((m) => ({
        matterId: m.id,
        title: m.title,
        due: m.due,
        alertAt: alertAt(state, facts, m),
      }))
    if (recovery.kind === 'blocked' && now >= e.at) {
      const stop = !index && reading(book, e)
      if (stop) choices.push({ ...base, ...stop })
      for (const target of contactTargets(book, e.turn, now) ?? []) {
        if (!e.targets?.some((t) => sameContact(t, target)) || !held.includes(target.matterId))
          continue
        const prior = e.alerts?.find((t) => sameContact(t, target))
        if (!prior || prior.decision === '等待')
          choices.push({ ...base, kind: 'keepReminder', target })
      }
    }
    return {
      id,
      text,
      at: e.at,
      recovery,
      requestsLeft: requestLimit - (e.requests ?? 0),
      questions,
      submissions,
      choices,
    }
  })
  const completed = (book.ahead ?? []).map(({ receipt: r }) => ({
    id: r.turn.id,
    text: r.turn.text,
    reply: r.reply,
  }))
  // 当前仍有未决消息时，查阅整体暂停。不能把每项都描述成本人要求停止。
  const pausedReadings = book.inbox.length
    ? (book.preparations ?? []).filter((j) => j.step.kind !== 'end').map((j) => title(j.matterId))
    : []
  return { pending, completed, pausedReadings }
}

export async function inboxStatus(store: Store, owner: string, now: number) {
  return describe(await read(store, owner, now), now)
}

// 只接受可信的本人操作。重新生成选项并整份核对，旧页面和另一个账号不能复用。
// 竞争失败应重新查看状态，不能把本次确认套到新的授权或原话上。
export async function takeOver(store: Store, owner: string, choice: Choice, now: number) {
  const edition = await read(store, owner, now)
  const { revision, book } = edition
  const selected = describe(edition, now)
    .pending.flatMap((p) => p.choices)
    .find((c) => isDeepStrictEqual(c, choice))
  if (!selected) return false
  const entry = book.inbox.find((e) => e.turn.id === selected.id)!
  if (selected.kind === 'keepReminder') {
    // 此处是本人对整句影响的直接确认。保留其余对象，也不把原话作为可删去的维持分句。
    entry.alerts = [
      ...(entry.alerts ?? []).filter((c) => !sameContact(c, selected.target)),
      {
        ...selected.target,
        decision: '照旧',
        confirmedAt: now,
        quote: entry.turn.text,
      },
    ]
  } else {
    const { matterId, grant, confirmation, title } = selected
    const controls = [
      { matterId, grant, confirmation, title, action: '停止准备' as const, quote: entry.turn.text },
    ]
    const reply = applyControls(book, entry, controls)
    completeTurn(book, 0, {
      turn: entry.turn,
      at: entry.at,
      version: entry.version,
      ...(entry.requests !== undefined && { requests: entry.requests }),
      ...(entry.recovery && { recovery: entry.recovery }),
      matterId,
      controls,
      reply,
      outcome: { kind: 'none', reply: '' },
      contactCount: book.state.contacts.length,
      confirmedAt: now,
    })
  }
  schedule(book, now, true)
  return store.save(owner, revision, book)
}
