import type { Book } from './durable'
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
export function readingStop(book: Book, entry: Pending) {
  const { turn } = entry
  if (turn.owner !== book.facts.owner || entry.quoted || entry.signal || turn.replyToTiming) return
  const ids = pendingScope(book, turn.text, undefined, true)
  if (ids.size !== 1) return
  const jobs = book.preparations?.filter((j) => ids.has(j.matterId) && j.step.kind !== 'end') ?? []
  const job = jobs[0]
  if (
    !job?.confirmation ||
    jobs.length !== 1 ||
    (turn.focus && turn.focus !== job.matterId) ||
    !samePreparation(entry, job)
  )
    return
  const { grant, matterId, confirmation } = job
  const title = book.facts.matters.find((m) => m.id === matterId)?.title
  if (!title || !offersStopReading(turn.text, title)) return
  return { kind: 'stopReading' as const, title, grant, matterId, confirmation }
}

// 能给本人一个候选选项，还不足以自动继续其他工作。另一份委托的原话也可能用这个称呼。
export function readingOnly(book: Book, entry: Pending) {
  if (
    entry.reminderPlan?.question ||
    entry.alerts?.length ||
    /[？?“”‘’「」"『』]/.test(entry.turn.text)
  )
    return
  const stop = readingStop(book, entry)
  if (
    !stop ||
    stop.title.length < 2 ||
    !/查阅?了?[。，,！!；;\s]*$/.test(entry.turn.text) ||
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

export function stillReadingOnly(book: Book, entry: Pending) {
  return entry.readingOnly && readingOnly(book, entry) === entry.readingOnly
    ? entry.readingOnly
    : undefined
}

// 每句都要在收件时和执行时指向同一项。缺少依据的旧记录保持等待。
export function pendingReadings(book: Book) {
  const held = new Set<string>()
  for (const entry of book.inbox) {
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
