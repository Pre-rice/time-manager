import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Book } from './durable'
import type { Invitation } from './commitments'
import { verifyTiming, type Timing } from './timing'
import { boundary } from './openMandates'
import { candidates } from './references'
import { namedMatter } from './role'
import { deniesSubmission, indirectReport } from './checkIn'
import { possibleChange } from './turnReading'
import type { ReminderPart, ReminderPlan } from './reminderDecisions'

type Subject =
  | { kind: 'progress'; title: string; question: string; adjacent?: number; otherNames?: string[] }
  | { kind: 'invitation'; title: string; invitation: Invitation; rules: Timing[] }

export type SharedReading = {
  subject: Subject
  disputedProgress?: true
  proposal?:
    | { kind: 'report'; status: 'finished' | 'submitted' }
    | { kind: 'timing'; event: 'pause'; range: 'today'; rangeQuote: string; goalQuote: string }
    | { kind: 'none' }
}

// 停联和已交的作业仍能被点名。只保留本句出现的其他称呼，不把它们加进提醒名单。
export function otherCourseNames(book: Book, text: string, title: string) {
  const names = new Set<string>()
  for (const task of book.school?.tasks ?? [])
    for (const term of [task.course, task.title])
      if (term && text.includes(term) && !title.includes(term)) names.add(term)
  return [...names].sort()
}

export function namedSubmission(book: Book, text: string) {
  const id = namedMatter(book, text)
  const item = id && book.facts.matters.find((m) => m.id === id)
  return item && item.submission && !otherCourseNames(book, text, item.title).length
    ? item.id
    : undefined
}

// 进度追问可以补足自报的对象，不能靠紧邻关系猜测本人要撤回哪一项提醒。
export function sharedSubject(book: Book, entry: Book['inbox'][number]): Subject | undefined {
  const { turn, at, reminderPlan, quoted, progressAtArrival } = entry
  if (!reminderPlan || entry.signal || turn.replyToTiming || entry.preparations?.length) return
  if (quoted && progressAtArrival) {
    const title = progressAtArrival.item.title
    const otherNames = otherCourseNames(book, turn.text, title)
    const subject = {
      kind: 'progress' as const,
      title,
      question: quoted.text,
      ...(otherNames.length && { otherNames }),
    }
    if (reminderPlan.focus) return subject
    if (turn.replyToCheckIn === undefined) {
      const index = entry.targets?.findIndex((t) => t.matterId === quoted.matterId) ?? -1
      if (index >= 0) return { ...subject, adjacent: index + 1 }
    }
  }
  if (quoted || !turn.focus || reminderPlan.focus !== null) return
  const invitations = candidates(book, at).filter((i) => i.matterId === turn.focus)
  const goal = book.facts.matters.find((m) => m.id === turn.focus && !m.done)
  if (
    !goal ||
    invitations.length !== 1 ||
    book.facts.pendingTimings?.some((p) =>
      p.options.some((o) => o.goal === goal.id && o.until > at),
    )
  )
    return
  return {
    kind: 'invitation',
    title: goal.title,
    invitation: invitations[0]!,
    rules: book.facts.timings?.filter((r) => r.goal === goal.id) ?? [],
  }
}

const current = z.union([
  z.strictObject({ kind: z.literal('另办') }),
  z.strictObject({ kind: z.enum(['做完', '已交', '无动作']), quote: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('今天不提'),
    quote: z.string().min(1),
    rangeQuote: z.string().min(1),
  }),
])
export const combined = z.strictObject({ reminders: z.unknown(), current })
type Action = z.infer<typeof current>

export function sharedPrompt(subject: Subject) {
  const progress = subject.kind === 'progress'
  return {
    context: progress
      ? { 作业: subject.title, 本人回复的询问: subject.question }
      : { 已约好邀请的目标: subject.title },
    instruction: `\n同时阅读完整原话对当前事项的交代。把上述 JSON 放入 reminders 字段，最终只输出 {"reminders":上述对象,"current":对象}。不要漏掉另一项交代或后半句的改口。
${
  progress
    ? '本人明确自报这份作业整项完成或已经提交，用 {"kind":"做完"或"已交","quote":"对应完整分句含标点"}。写完不等于交了。做完并说明还没提交属于同一段自报，连同否定一起摘录。'
    : '本人点名当前目标并要求仅今天暂停邀请，用 {"kind":"今天不提","quote":"对应完整分句含标点","rangeQuote":"表示今天的逐字短语"}。'
}
只有一个这样的分句、其余全是提交提醒交代时才可使用。整句仅是转述、否认或假设，用 {"kind":"无动作","quote":"完整原话"}。其他情况，包括指向不清、另有问题、复合条件或只谈提交提醒，用 {"kind":"另办"}。`,
  }
}

// 两次都读整句，不能用第一遍的分段提示第二遍。只接收与连续余文完全一致的本人交代。
// “另办”沿用原对话流程。若只对做完还是交了有分歧，保留独立核实的提醒变更，进度问本人。
export function matchCurrent(
  plan: ReminderPlan,
  parts: ReminderPart[],
  rest: string,
  first: Action,
  second: Action,
): SharedReading | undefined {
  const subject = plan.shared!.subject
  const report = (a: Action) => a.kind === '做完' || a.kind === '已交'
  const disputed = !isDeepStrictEqual(first, second)
  if (disputed && !(report(first) && report(second) && 'quote' in second && second.quote === rest))
    return
  if (first.kind === '另办') return { subject }
  const others = parts.filter((p) => !('action' in p))
  if (others.length !== 1 || first.quote !== rest) return
  const voice = others[0]!.voice
  if (first.kind === '无动作')
    return parts.length === 1 && ['转述', '否认', '假设'].includes(voice)
      ? { subject, proposal: { kind: 'none' } }
      : undefined
  if (voice !== '其他交代' || indirectReport.test(rest)) return
  const clauses = rest.trimEnd().split(boundary)
  if (clauses.at(-1) === '') clauses.pop()
  // 只允许“做完了，还没交”这一类对同一进度的补充，不能截掉后半句再记成已交。
  if (
    clauses.length > 1 &&
    !(
      subject.kind === 'progress' &&
      first.kind === '做完' &&
      !disputed &&
      clauses.length === 2 &&
      clauses[0]!.trim() &&
      deniesSubmission.test(clauses[1]!)
    )
  )
    return
  // 引用可以补足省略的称呼，不能压过明确点名的另一门课。
  if (
    (subject.kind === 'progress' && subject.otherNames?.some((name) => rest.includes(name))) ||
    plan.names?.some(({ course, task }) =>
      [course, task].some((term) => term && rest.includes(term) && !subject.title.includes(term)),
    )
  )
    return
  if (first.kind === '今天不提') {
    if (subject.kind !== 'invitation' || !rest.includes(subject.title)) return
    const proposal = {
      kind: 'timing',
      event: 'pause',
      range: 'today',
      rangeQuote: first.rangeQuote,
      goalQuote: subject.title,
    } as const
    if (!verifyTiming(proposal, rest, [subject.title])) return
    return { subject, proposal }
  }
  if (subject.kind !== 'progress') return
  // 没有标点不代表只有一个动作。否认提交可以与做完并存，其他可能的改口不能当作进度略去。
  if (rest.split(deniesSubmission).some((s) => possibleChange.test(s))) return
  if (disputed) return { subject, disputedProgress: true }
  return {
    subject,
    proposal: { kind: 'report', status: first.kind === '做完' ? 'finished' : 'submitted' },
  }
}
