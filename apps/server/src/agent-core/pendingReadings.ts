import { isDeepStrictEqual } from 'node:util'
import type { Book } from './durable'
import { confirmsProgress } from './checkIn'
import { durationOf } from './duration'
import { clauseBody } from './intentReview'
import { matchingTerms } from './openMandates'
import type { Preparation } from './preparation'
import { roleSubject } from './role'
import { sharedSubject } from './sharedReading'
import { matterId } from './submission'
import { namesIn, offersStopReading, pendingScope, simpleControl } from './turnReading'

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

// 只有整句完整点名且只要求停止一项进度询问，才足以排除无关提醒。
// 不能据此取消询问。相同话题、简称、转述和多项交代仍要等整句判断。
export function questionOnly(book: Book, entry: Pending) {
  const { turn } = entry
  if (
    !book.facts.checkIns?.length ||
    turn.owner !== book.facts.owner ||
    entry.signal ||
    entry.quoted ||
    turn.replyToTiming ||
    turn.replyToAlert ||
    turn.replyToInvitation ||
    entry.reminderPlan?.question ||
    /[？?]/.test(turn.text)
  )
    return
  const ids = pendingScope(book, turn.text, turn.focus, true)
  if (ids.size !== 1) return
  const matches = book.facts.checkIns.filter((q) => ids.has(q.matterId))
  const q = matches[0]
  if (matches.length !== 1 || !q || q.needsTime || entry.at >= q.end) return
  const item = book.facts.matters.find((m) => m.id === q.matterId)
  const text = clauseBody(turn.text)
  if (
    !item ||
    item.submission ||
    item.title.length < 2 ||
    !text.startsWith(item.title) ||
    simpleControl.exec(text.slice(item.title.length))?.[1] !== '问'
  )
    return
  return { id: q.id, matterId: q.matterId, title: item.title }
}

function stillReadingOnly(book: Book, entry: Pending) {
  return entry.readingOnly && readingOnly(book, entry) === entry.readingOnly
    ? entry.readingOnly
    : undefined
}

// 引用只能确定进度的对象。整条原话必须能逐段核对，才能在模型回答前排除其他约定。
// 复用已有的完整自报和单项停查核对。这里不写进度，也不决定是否撤销许可。
export type ReplyScope = {
  progress: string | null
  reading?: { matterId: string; quote: string }
  named?: 'report' | 'retract'
}

// 本人完整点名并只说自己的进度，不能因此停联或恢复提醒。否认提交只可更正紧邻的已交自报。
function namedProgress(book: Book, entry: Pending): ReplyScope | undefined {
  const { turn, progressAtArrival: subject, adjacentReport } = entry
  if (
    !subject ||
    entry.reminderPlan?.question ||
    entry.preparations?.length ||
    /[?？]/.test(turn.text)
  )
    return
  const check = roleSubject(book, entry)
  const { title, id } = subject.item
  if (
    check === true ||
    check.duty !== '提交提醒' ||
    check.matterId !== id ||
    !turn.text.includes(title)
  )
    return
  const progress = turn.text
  if (
    confirmsProgress(progress, title, 'finished') ||
    confirmsProgress(progress, title, 'submitted')
  )
    return { progress, named: 'report' }
  const prior = book.receipts.at(-1)
  if (
    !adjacentReport ||
    !prior ||
    prior.turn.id !== adjacentReport ||
    prior.turn.owner !== turn.owner ||
    prior.turn.conversation !== turn.conversation ||
    !turn.conversation?.trim() ||
    prior.at > entry.at ||
    prior.matterId !== id ||
    prior.outcome.kind !== 'report' ||
    !subject.reports.some((p) => p.turn === adjacentReport && p.status === 'submitted')
  )
    return
  const statement = clauseBody(progress).replace(/^(?:刚才)?(?:我)?说错了[，,]\s*/, '')
  if (
    statement.startsWith(title) &&
    /^我?(?:还没(?:有)?|没(?:有)?|尚未|未)(?:提|上)?交$/.test(statement.slice(title.length).trim())
  )
    return { progress, named: 'retract' }
  return
}

// 这里的证据只能排除无关事项。涉及提醒或邀请时仍须独立核对原句，不能走进度的简化流程。
export type PendingImpact = {
  progress: string | null
  subject: string
  quote: string
  invitation?: string
}

function invitationImpact(book: Book, entry: Pending): PendingImpact | undefined {
  const saved = entry.reminderPlan?.shared?.subject
  if (saved?.kind !== 'invitation' || !isDeepStrictEqual(saved, sharedSubject(book, entry))) return
  const { title, invitation } = saved
  const text = entry.turn.text
  const duration = durationOf(text, [title])
  if (duration?.range !== 'today' || !duration.leading || title.length < 2 || /[?？]/.test(text))
    return
  const [before, after, extra] = clauseBody(text).split(title)
  if (after === undefined || extra !== undefined) return
  const clause = (before + '〇' + after).replace(duration.token, '')
  if (!/^(?:〇先?别提|先?别提〇)了?$/.test(clause)) return
  if (
    book.school?.tasks.some((task) => task.title.includes(title) || title.includes(task.title)) ||
    book.facts.matters.some((m) => m.id !== invitation.matterId && m.title.includes(title))
  )
    return
  return { subject: invitation.matterId, invitation: invitation.id, quote: text, progress: null }
}

// 同时核对课名和作业名。只据此暂缓该项，不能替本人作出停止或维持的决定。
function courseImpact(book: Book, entry: Pending, quote: string) {
  if (!entry.targets || /[?？]/.test(quote)) return
  const clause = clauseBody(quote.trim())
  const matches = book.school?.tasks.filter((task) => {
    if (!task.course || task.title.length < 2) return false
    return ['的', ' · '].some((separator) => {
      const name = task.course + separator + task.title
      return (
        clause.startsWith(name) && simpleControl.exec(clause.slice(name.length))?.[1] === '提醒'
      )
    })
  })
  if (matches?.length !== 1) return
  const task = matches[0]!
  const id = matterId(task)
  if (
    id === entry.quoted?.matterId ||
    !entry.targets.some((t) => t.matterId === id && t.title === task.course + ' · ' + task.title) ||
    namesIn(book).some((n) => n.id !== id && n.lines.some((line) => line.includes(task.title)))
  )
    return
  return id
}

export function replyScope(book: Book, entry: Pending): ReplyScope | PendingImpact | undefined {
  const { turn, quoted, progressAtArrival: subject } = entry
  if (turn.owner !== book.facts.owner || entry.signal || turn.replyToTiming) return
  if (!quoted) return invitationImpact(book, entry) ?? namedProgress(book, entry)
  if (
    !turn.replyToCheckIn ||
    quoted.choice ||
    !subject ||
    subject.item.id !== quoted.matterId ||
    (turn.focus && turn.focus !== quoted.matterId) ||
    !turn.conversation?.trim() ||
    !book.receipts.some(
      (r) =>
        r.turn.id === turn.replyToCheckIn &&
        r.turn.owner === turn.owner &&
        r.at <= entry.at &&
        r.turn.conversation === turn.conversation &&
        r.outcome.kind === 'add' &&
        r.outcome.question.id === turn.replyToCheckIn &&
        r.outcome.question.matterId === quoted.matterId &&
        r.matterId === quoted.matterId,
    ) ||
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
  // 独立交代须是首句、末句或完整原话。剩余原话必须全部是对所引询问的回答。
  const raw = turn.text
  function reading(quote: string) {
    if (!entry.preparations?.length) return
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
    const subject = courseImpact(book, entry, quote)
    if (subject) return { progress: report, subject, quote }
  }
  return
}

export function currentReplyScope(book: Book, entry: Pending) {
  if (entry.replyScope && entry.impact) return
  const saved = entry.replyScope ?? entry.impact
  return saved && isDeepStrictEqual(saved, replyScope(book, entry)) ? saved : undefined
}

// 做完不等于交了。只要不涉及更正以往的提交自报，写完与否不改变提交提醒和改期警示。
// 空数组表示不影响任何既有提醒，缺少证据时仍需逐项复核。
export function pendingSubmissionScope(book: Book, entry: Pending): string[] | undefined {
  if (stillReadingOnly(book, entry)) return []
  if (entry.questionOnly && isDeepStrictEqual(entry.questionOnly, questionOnly(book, entry)))
    return []
  const scope = currentReplyScope(book, entry)
  if (!scope) return
  const held = 'subject' in scope && !scope.invitation ? [scope.subject] : []
  if (!scope.progress) return held
  const id = entry.progressAtArrival!.item.id
  if (
    confirmsProgress(
      scope.progress,
      entry.quoted ? '' : entry.progressAtArrival!.item.title,
      'finished',
    ) &&
    !entry.progressAtArrival!.reports.some((p) => p.status === 'submitted') &&
    !book.facts.progress?.some((p) => p.matterId === id && p.status === 'submitted')
  )
    return held
  return [...held, id]
}

// 每句都要在收件时和执行时指向同一项。缺少依据的旧记录保持等待。
export function pendingReadings(book: Book) {
  const held = new Set<string>()
  for (const entry of book.inbox) {
    const scope = currentReplyScope(book, entry)
    if (scope) {
      if (scope.progress) held.add(entry.progressAtArrival!.item.id)
      if ('subject' in scope) held.add(scope.subject)
      else if (scope.reading) held.add(scope.reading.matterId)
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
