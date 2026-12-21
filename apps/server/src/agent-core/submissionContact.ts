import { z } from 'zod'
import type { Ask } from './agreements'
import type { Book, Turn } from './durable'
import { active } from './actions'
import { boundary, clauseAt, remainingStatement } from './openMandates'
import { namesIn, readMessage, simpleControl } from './turnReading'
import { matterId } from './submission'
import { createBusinessTimeZone } from '@tm/shared'

export type Target = { matterId: string; title: string; revision: number }
export type ContactReview = Target & {
  confirmedAt?: number
  decision: '照旧' | '停止' | '等待' | '今天暂停'
  until?: number
  restatement?: true
  quote: string
}

// 只核对本人已约定的提交提醒。来源换日期不换约定，授权换版则不能再用旧判断。
export function contactTargets(book: Book, turn: Turn, at: number, includeStopped = false) {
  if (turn.focus || turn.replyToCheckIn || turn.replyToTiming || turn.replyToSignal) return
  return activeReminders(book, at, includeStopped)
}

export function activeReminders(book: Book, at: number, includeStopped = false) {
  if (!book.school) return
  const targets = book.facts.matters.flatMap((m) => {
    if (!m.submission || !active(m, at)) return []
    const rule = book.school!.courses.find((c) => c.courseId === m.submission!.courseId)
    if (
      !rule ||
      (!rule.warn && !rule.reminder) ||
      (!includeStopped &&
        book.facts.stoppedSubmissions?.some((s) => s.matterId === m.id && s.until === undefined))
    )
      return []
    return [{ matterId: m.id, title: m.title, revision: rule.revision }]
  })
  return targets.length ? targets : undefined
}

export function sameContact(a: Target, b: Target) {
  return a.matterId === b.matterId && a.revision === b.revision && a.title === b.title
}

const restates = /^(照旧|照常(?:提醒)?|不变)$/

// 与整句办理分开。所有分句都须完整对应不同的已有约定，仅保留明确重申的那一项。
// 不用模型猜简称，不从只字未提推断无关，不能凭此设置停联、结清收件或产生新的主动联系许可。
export function unchangedReminders(book: Book, text: string, targets: Target[]) {
  if (/[?？“”‘’「」"『』]/.test(text)) return
  const names = namesIn(book)
  const clauses = text
    .split(boundary)
    .map((s) => s.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  const kept = []
  for (const quote of clauses) {
    const candidates = (book.school?.tasks ?? []).flatMap((task) => {
      const id = matterId(task)
      const title = task.course + ' · ' + task.title
      const name = [title, task.title].find((n) => n.length >= 2 && quote.startsWith(n))
      if (!name || !simpleControl.test(quote.slice(name.length))) return []
      return [{ id, name, title }]
    })
    if (candidates.length !== 1) return
    const { id, name, title } = candidates[0]!
    const target = targets.find((t) => t.matterId === id && t.title === title)
    if (
      !target ||
      seen.has(id) ||
      names.some((n) => n.id !== id && n.lines.some((line) => line.includes(name)))
    )
      return
    seen.add(id)
    if (restates.test(quote.slice(name.length))) kept.push({ ...target, quote })
  }
  return kept.length ? kept : undefined
}

// 新增同名对象、换约定、出现了另外的判断都要重新等待。旧存档没有收件时的依据。
function stillUnchanged(book: Book, entry: Book['inbox'][number], current?: Target[]) {
  if (
    !entry.unchanged?.length ||
    !entry.targets ||
    !current ||
    entry.alerts?.some((a) => a.confirmedAt === undefined)
  )
    return []
  const kept = unchangedReminders(book, entry.turn.text, entry.targets)
  return entry.unchanged.filter(
    (t) =>
      !entry.alerts?.some((a) => a.matterId === t.matterId) &&
      current.some((c) => sameContact(c, t)) &&
      kept?.some((k) => sameContact(t, k) && t.quote === k.quote),
  )
}

type Waiting = { entry: Book['inbox'][number]; ids: Set<string> }

// 说明给本人的范围与执行时的范围共用一次核对。多条在途消息中只要有一条暂缓就不能联系。
export function submissionHolds(book: Book, { entry, ids }: Waiting) {
  const scoped = entry.turn.focus || entry.quoted || entry.signal || entry.turn.replyToTiming
  const current = contactTargets(book, entry.turn, entry.at)
  const unchanged = stillUnchanged(book, entry, current)
  const held = new Set<string>()
  for (const m of book.facts.matters) {
    if (!m.submission) continue
    if (scoped) {
      if (!ids.size || ids.has(m.id)) held.add(m.id)
      continue
    }
    if (unchanged.some((c) => c.matterId === m.id)) continue
    const verified = entry.alerts?.find((c) => c.matterId === m.id && c.decision === '照旧')
    if (!verified || !current?.some((t) => sameContact(t, verified))) held.add(m.id)
  }
  return { held, unchanged }
}

export function pendingSubmissions(book: Book, waiting: Waiting[]) {
  return [...new Set(waiting.flatMap((w) => [...submissionHolds(book, w).held]))]
}

export function stopContacts(book: Book, turn: Turn, now: number, withdrawals: ContactReview[]) {
  if (!withdrawals.length) return []
  const current = contactTargets(book, turn, now)
  return withdrawals.map((c) => {
    if (!current?.some((t) => sameContact(t, c)))
      return '「' + c.title + '」的提醒约定已变化，未修改。'
    if (c.until !== undefined && c.until <= now)
      return '「' + c.title + '」的暂停时段已过，未改动之后的提醒。'
    book.facts.stoppedSubmissions = [
      ...(book.facts.stoppedSubmissions ?? []).filter((s) => s.matterId !== c.matterId),
      { matterId: c.matterId, turn: turn.id, ...(c.until && { until: c.until }) },
    ]
    book.facts.version++
    return (
      '「' +
      c.title +
      '」的提交提醒和改期警示' +
      (c.until ? '今天暂停，明天按原约定继续。' : '已停止。')
    )
  })
}

const assessment = z.object({
  dialogue: z.unknown().optional(),
  alerts: z.array(
    z.strictObject({
      id: z.number().int().positive(),
      decision: z.enum(['照旧', '停止', '无关', '等待', '今天暂停']),
      quote: z.string().trim().min(1),
      name: z.string().trim().nullish(),
    }),
  ),
})

export async function reviewContacts(
  book: Book,
  turn: Turn,
  targets: Target[],
  at: number,
  ask: Ask,
) {
  const names = namesIn(book)
  const reading = await readMessage(book, turn, targets, names, ask)
  const result = assessment.safeParse(reading.result).data
  if (
    !result ||
    new Set(result.alerts.map((a) => a.id)).size !== result.alerts.length ||
    result.alerts.some((a) => a.id > targets.length)
  )
    return
  const checks: ContactReview[] = []
  // 模型可能只返回本句谈到的那一项。只有引文覆盖整句、对象明确时，
  // 其余未提到的提醒才可暂记等待。遗漏另一项改口时不能靠这份判断放行。
  const single = result.alerts.length === 1 ? result.alerts[0] : undefined
  const identified =
    single?.decision === '等待' &&
    single.name &&
    single.name.length >= 2 &&
    single.quote.includes(single.name) &&
    targets[single.id - 1]!.title.includes(single.name) &&
    clauseAt(turn.text, single.quote)
  const covered = identified && remainingStatement(turn.text, [single]) === ''
  for (const [i, target] of targets.entries()) {
    const mentionedInText = reading.context.terms.some((term) => target.title.includes(term))
    const entry =
      result.alerts.find((r) => r.id === i + 1) ??
      ((reading.sparse || (covered && !mentionedInText)) && {
        decision: '等待' as const,
        quote: turn.text,
        name: null,
      })
    // 单项维持错引不能放行该项。撤回证据或编号出错时，不能排除撤回指向其他项。
    if (!entry) {
      // 部分引文只能证明一项需要等待。其余未点名的项另行核对，不反复询问同一组。
      if (identified && !mentionedInText) continue
      return
    }
    if (!turn.text.includes(entry.quote)) {
      if (entry.decision === '照旧' || entry.decision === '无关') continue
      return
    }
    const { name, decision } = entry
    // 到期后的维持说明有自己的分句。只扣除今天的要求，保留后文供对话判断。
    const quote =
      decision === '今天暂停'
        ? entry.quote.replace(/[，,。；;]\s*明天起?(?:照旧|照常|恢复)[。！!]?$/, '')
        : entry.quote
    const clauseText = quote.replace(/[，,。！？!?；;]+$/, '').trim()
    const mentioned = name && name.length >= 2 && clauseText.includes(name) && name !== clauseText
    const other =
      mentioned &&
      names.some((n) => n.id !== target.matterId && n.lines.some((line) => line.includes(name)))
    const direct = !/[，,。！？!?；;\n“”‘’「」"『』]/.test(clauseText)
    const clause = remainingStatement(turn.text, [{ quote }])
    const unique =
      mentioned &&
      direct &&
      clauseAt(turn.text.trim(), quote) &&
      target.title.includes(name) &&
      !other
    const keep = decision === '照旧' && unique
    const restatement = keep && restates.test(clauseText.replace(name, ''))
    // 明确点名的是另一项已约询问，且没有提醒动作，不能让错配的作业编号吞掉这句改口。
    const retract = decision === '停止' || decision === '今天暂停'
    const withdrawal =
      retract &&
      name &&
      /提醒|通知|警示|提示|联系|打扰|催|找我|叫我|告诉我|发消息/.test(clauseText.replace(name, ''))
    if (retract && !unique) {
      if (
        !withdrawal &&
        mentioned &&
        direct &&
        clause === '' &&
        reading.context.questions?.includes(name) &&
        !target.title.includes(name)
      ) {
        checks.push({ ...target, quote, decision: '等待' })
        continue
      }
      return
    }

    // 短暂停顿不授予永久停联。只支持有明确日界的今天，不替本人解释其他期限。
    const today =
      withdrawal &&
      decision === '今天暂停' &&
      /今天|今日/.test(clauseText) &&
      !/起|开始|以后|今后|一直/.test(clauseText)
    // 未明确说今天的短暂停顿只阻止提前放行，不推断恢复时刻。
    if (
      withdrawal &&
      decision === '停止' &&
      (/今天|今日|明天|暂|先|这次|这周|今晚|一会|稍后|过几天/.test(clauseText) ||
        /明天再说/.test(turn.text))
    )
      return
    const zone = today && createBusinessTimeZone(book.prefs.timeZone)
    const until = zone
      ? zone.businessDayRange(zone.businessDate(new Date(at * 60000))).end.getTime() / 60000
      : undefined
    // 只凭一处别名不能排除同句里的另一件事。与本作业的标题有连续两字重合时继续等待。
    const independent =
      decision === '无关' &&
      direct &&
      clause === '' &&
      other &&
      !Array.from(target.title).some(
        (_, n) => n && turn.text.includes(target.title.slice(n - 1, n + 1)),
      )
    checks.push({
      ...target,
      quote,
      ...(until && { until }),
      ...(restatement && { restatement: true as const }),
      decision: until
        ? '今天暂停'
        : withdrawal && decision === '停止'
          ? '停止'
          : keep || independent
            ? '照旧'
            : '等待',
    })
  }
  if (!checks.length || remainingStatement(turn.text, stopped(checks)) === undefined) return
  return { checks, draft: { context: reading.context, dialogue: result.dialogue } }
}

export function stopped(checks?: ContactReview[]) {
  return checks?.filter((c) => c.decision === '停止' || c.decision === '今天暂停') ?? []
}
