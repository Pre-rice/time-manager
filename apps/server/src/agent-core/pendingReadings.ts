import { isDeepStrictEqual } from 'node:util'
import type { Book } from './durable'
import { confirmsProgress } from './checkIn'
import { matchingTerms } from './openMandates'
import type { Preparation } from './preparation'
import { namesIn, offersStopReading, pendingScope } from './turnReading'

type Pending = Book['inbox'][number]

export function samePreparation(entry: Pending, job: Preparation) {
  return entry.preparations?.some(
    (p) =>
      p.grant === job.grant && p.matterId === job.matterId && p.confirmation === job.confirmation,
  )
}

// 只核对整句话是否指向一份查阅。是否正式停查仍等本人接手或按序处理。
function stopClause(book: Book, entry: Pending, text: string) {
  const ids = pendingScope(book, text, undefined, true)
  if (ids.size !== 1) return
  // 队首可能已办完同一份停查。只能承认收件时的那份，不能影响重新授权的同名委托。
  const jobs = book.preparations?.filter(
    (j) => ids.has(j.matterId) && (j.step.kind !== 'end' || samePreparation(entry, j)),
  )
  if (jobs?.length !== 1) return
  const job = jobs[0]!
  if (!job.confirmation || !samePreparation(entry, job)) return
  const title = book.facts.matters.find((m) => m.id === job.matterId)?.title
  if (!title || !offersStopReading(text, title)) return
  return { title, job }
}

export function readingStop(book: Book, entry: Pending) {
  const { turn } = entry
  if (turn.owner !== book.facts.owner || entry.quoted || entry.signal || turn.replyToTiming) return
  const stop = stopClause(book, entry, turn.text)
  if (!stop || stop.job.step.kind === 'end') return
  const { job, title } = stop
  const { grant, matterId, confirmation } = job
  if (!confirmation || (turn.focus && turn.focus !== matterId)) return
  return { kind: 'stopReading' as const, title, grant, matterId, confirmation }
}

// 能给本人一个候选选项，还不足以自动继续其他工作。另一份委托的原话也可能用这个称呼。
function exclusive(
  book: Book,
  entry: Pending,
  text: string,
  stop: { title: string; matterId: string },
) {
  if (
    /[？?“”‘’「」"『』]/.test(text) ||
    stop.title.length < 2 ||
    !/查阅?了?[。，,！!；;\s]*$/.test(text) ||
    entry.targets?.some((t) => t.matterId === stop.matterId) ||
    book.facts.invitations?.some(
      (i) =>
        i.matterId !== stop.matterId &&
        i.names?.some((n) => n.conversation === entry.turn.conversation && n.name === stop.title),
    ) ||
    matchingTerms(stop.title, namesIn(book)).some((n) => n.id !== stop.matterId && n.terms.length)
  )
    return
  return stop.matterId
}

export function readingOnly(book: Book, entry: Pending) {
  if (entry.reminderPlan?.question || entry.alerts?.length) return
  const stop = readingStop(book, entry)
  return stop && exclusive(book, entry, entry.turn.text, stop)
}

function stillReadingOnly(book: Book, entry: Pending) {
  return entry.readingOnly && readingOnly(book, entry) === entry.readingOnly
    ? entry.readingOnly
    : undefined
}

// 引用只能确定进度的对象。整条原话必须能逐段核对，才能在模型回答前排除其他约定。
// 复用已有的完整自报和单项停查核对。这里不写进度，也不决定是否撤销许可。
export type ReplyScope = { progress: string | null; reading?: { matterId: string; quote: string } }

export function replyScope(book: Book, entry: Pending): ReplyScope | undefined {
  const { turn, quoted, progressAtArrival: subject } = entry
  if (
    turn.owner !== book.facts.owner ||
    !turn.replyToCheckIn ||
    !quoted ||
    quoted.choice ||
    !subject ||
    subject.item.id !== quoted.matterId ||
    (turn.focus && turn.focus !== quoted.matterId) ||
    !turn.conversation?.trim() ||
    !book.receipts.some(
      (r) =>
        r.turn.id === turn.replyToCheckIn &&
        r.turn.conversation === turn.conversation &&
        r.outcome.kind === 'add' &&
        r.matterId === quoted.matterId,
    ) ||
    entry.signal ||
    turn.replyToTiming ||
    !book.state.contacts.some(
      (c) =>
        c.checkIn === turn.replyToCheckIn &&
        c.at <= entry.at &&
        c.subjects.length === 1 &&
        c.subjects[0]!.id === quoted.matterId &&
        c.text === quoted.text,
    )
  )
    return
  const progress = (s: string) =>
    confirmsProgress(s, '', 'finished') || confirmsProgress(s, '', 'submitted')
  if (progress(turn.text)) return { progress: turn.text }
  if (!entry.preparations?.length) return
  // 停查须是首句、末句或完整原话。剩余原话必须全部是对所引询问的回答。
  const raw = turn.text
  function reading(quote: string) {
    const stop = stopClause(book, entry, quote)
    const matterId =
      stop && exclusive(book, entry, quote, { title: stop.title, matterId: stop.job.matterId })
    if (matterId && matterId !== quoted!.matterId) return { matterId, quote }
    return
  }
  const only = reading(raw)
  if (only) return { progress: null, reading: only }
  const separator = /[，,。！!；;\n]/
  const first = raw.search(separator)
  if (first < 0) return
  let last = raw.length
  while (last && /[，,。！!；;\s]/.test(raw[last - 1]!)) last--
  while (last && !separator.test(raw[last - 1]!)) last--
  for (const [report, quote] of [
    [raw.slice(first + 1), raw.slice(0, first + 1)],
    [raw.slice(0, last), raw.slice(last)],
  ] as const) {
    if (!quote.trim() || !progress(report)) continue
    const stop = reading(quote)
    if (stop) return { progress: report, reading: stop }
  }
  return
}

export function currentReplyScope(book: Book, entry: Pending) {
  return entry.replyScope && isDeepStrictEqual(entry.replyScope, replyScope(book, entry))
    ? entry.replyScope
    : undefined
}

// 做完不等于交了。只要不涉及更正以往的提交自报，写完与否不改变提交提醒和改期警示。
// 空数组表示不影响任何既有提醒，缺少证据时仍需逐项复核。
export function pendingSubmissionScope(book: Book, entry: Pending): string[] | undefined {
  if (stillReadingOnly(book, entry)) return []
  const scope = currentReplyScope(book, entry)
  if (!scope) return
  if (!scope.progress) return []
  if (
    confirmsProgress(scope.progress, '', 'finished') &&
    !entry.progressAtArrival!.reports.some((p) => p.status === 'submitted') &&
    !book.facts.progress?.some(
      (p) => p.matterId === entry.quoted!.matterId && p.status === 'submitted',
    )
  )
    return []
  return [entry.quoted!.matterId]
}

// 每句都要在收件时和执行时指向同一项。缺少依据的旧记录保持等待。
export function pendingReadings(book: Book) {
  const held = new Set<string>()
  for (const entry of book.inbox) {
    const scope = currentReplyScope(book, entry)
    if (scope) {
      if (scope.progress) held.add(entry.quoted!.matterId)
      if (scope.reading) held.add(scope.reading.matterId)
      continue
    }
    const id = stillReadingOnly(book, entry)
    if (!id) return
    held.add(id)
  }
  return held
}

export function readingPaused(book: Book, job: Preparation, held: Set<string> | undefined) {
  return (
    !held ||
    held.has(job.matterId) ||
    book.inbox.some((e) => !job.confirmation || !job.scope || !samePreparation(e, job))
  )
}

export function pausedTitles(book: Book) {
  const held = pendingReadings(book)
  return (book.preparations ?? [])
    .filter((j) => j.step.kind !== 'end' && readingPaused(book, j, held))
    .map((j) => book.facts.matters.find((m) => m.id === j.matterId)?.title ?? j.edition)
}

export const pauseNotice = (name: string) => '「' + name + '」的资料查阅已暂停。'
