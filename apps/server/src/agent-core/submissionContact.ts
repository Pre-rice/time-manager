import { z } from 'zod'
import type { Ask } from './agreements'
import type { Book, Turn } from './durable'
import { active, type State } from './actions'
import { boundary, clauseAt, matchingTerms, remainingStatement } from './openMandates'
import { namesIn, possibleChange, readMessage, simpleControl, type Reading } from './turnReading'
import { pendingSubmissionScope } from './pendingReadings'
import {
  clauseBody,
  actionEvidence,
  corroborated,
  restates,
  hasContext,
  reviewStatements,
} from './intentReview'
import { canDeferContact, matterId, reminderRevision, submissionStop } from './submission'
import { createBusinessTimeZone } from '@tm/shared'

export type Target = { matterId: string; title: string; revision: number | string }
export type ReminderChoice = { matterId: string; decision: '继续' | '今天暂停' | '停止' }
export type ContactReview = Target & {
  concern?: { kind: '可能已交' | '整体静默'; quote: string; until: number; only: boolean }
  confirmedAt?: number
  decision: '照旧' | '停止' | '等待' | '今天暂停'
  until?: number
  restatement?: true
  staleReply?: true
  clarify?: true
  awaitsControl?: true
  quote: string
}

// 只核对本人已约定的提交提醒。来源换日期不换约定，授权换版则不能再用旧判断。
export function activeReminders(book: Book, at: number, includeStopped = false) {
  if (!book.school) return
  const targets = book.facts.matters.flatMap((m) => {
    if (!m.submission || !active(m, at)) return []
    const rule = book.school!.courses.find((c) => c.courseId === m.submission!.courseId)
    const revision = reminderRevision(book.facts, rule)
    if (
      revision === undefined ||
      (!includeStopped &&
        book.facts.stoppedSubmissions?.some((s) => s.matterId === m.id && s.until === undefined))
    )
      return []
    return [{ matterId: m.id, title: m.title, revision }]
  })
  return targets.length ? targets : undefined
}

export function sameContact(a: Target, b: Target) {
  return a.matterId === b.matterId && a.revision === b.revision && a.title === b.title
}

export function latestAlerts(state: State) {
  const latest = new Map<string, number>()
  state.contacts.forEach((c, i) => {
    if (c.alert) for (const s of c.subjects) latest.set(s.id, i + 1)
  })
  return latest
}

// 延迟交接与本人回看共用同一份核对。改期不换约定，但旧时限的交接不能抵扣新时限。
export function alertHistory(book: Book, now: number) {
  const latest = latestAlerts(book.state)
  const targets = new Map(activeReminders(book, now)?.map((t) => [t.matterId, t]))
  const list = book.schoolList?.complete
  const rows = new Map(list?.entries.map((e) => [matterId(e), e]))
  const items = new Map(book.facts.matters.map((m) => [m.id, m]))
  // 同期或更晚的清单可拦下旧提醒。最早时限相同不代表应交和关门时间都相同。
  function conflicts(id: string) {
    const row = rows.get(id)
    const item = items.get(id)
    const s = item?.submission
    return (
      row &&
      s &&
      (s.checked === null || s.checked <= list!.ended) &&
      (row.submitted !== false ||
        row.title !== item.title ||
        row.due !== s.due ||
        row.lock !== s.lock)
    )
  }
  function match(id: string, position: number) {
    if (latest.get(id) !== position) return
    const c = book.state.contacts[position - 1]!
    const target = targets.get(id)
    const item = items.get(id)
    const s = item?.submission
    if (
      !target ||
      c.subjects.length !== 1 ||
      c.basis?.kind !== 'submission' ||
      c.basis.target.matterId !== id ||
      c.basis.target.title !== target.title ||
      !item ||
      !s?.alert ||
      s.submitted ||
      s.unavailable ||
      s.checked === null ||
      item.due === null ||
      s.alert.key !== c.alert ||
      s.alert.timeZone !== book.prefs.timeZone ||
      conflicts(id)
    )
      return
    const current = position > (book.alertResets?.[id] ?? 0) && sameContact(target, c.basis.target)
    return { item, current, contact: c, position }
  }
  return { latest, conflicts, match, replies: alertReplies(book, now) }
}

// 本人明确引用了哪一条，与答复是否处理完、是否改约、是否提交无关。
export function alertReplies(book: Book, now: number) {
  const replies = new Set<number>()
  function record({ turn, at }: Book['inbox'][number]) {
    const position = turn.replyToAlert
    if (!position || !Number.isSafeInteger(position) || turn.owner !== book.facts.owner) return
    const c = book.state.contacts[position - 1]
    if (
      c?.alert &&
      c.subjects.length === 1 &&
      c.subjects[0]!.id === turn.focus &&
      at >= c.at &&
      at <= now
    )
      replies.add(position)
  }
  book.inbox.forEach(record)
  book.receipts.forEach(record)
  book.ahead?.forEach(({ receipt }) => record(receipt))
  return replies
}

// 引用证明回复的是哪份作业。只有当时的许可也一致，才可以据此改约。
export function checkAlertReply(book: Book, turn: Turn, c: ContactReview): ContactReview {
  if (
    !turn.replyToAlert ||
    turn.focus !== c.matterId ||
    c.confirmedAt !== undefined ||
    !changesReminder(c)
  )
    return c
  const basis = book.state.contacts[turn.replyToAlert - 1]?.basis
  const reset = book.alertResets?.[c.matterId] ?? 0
  if (turn.replyToAlert > reset && basis?.kind === 'submission' && sameContact(basis.target, c))
    return c
  const { matterId, title, revision, quote } = c
  return { matterId, title, revision, quote, decision: '等待', clarify: true, staleReply: true }
}

export function missingContacts(entry: Book['inbox'][number]) {
  // 整句仅涉及自报或查阅，不额外请求两次提醒判断。对话仍须按序处理。
  if (entry.readingOnly || entry.replyScope) return
  return entry.targets?.filter((t) => !entry.alerts?.some((c) => sameContact(c, t)))
}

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
      !entry.superseded?.some((s) => sameContact(s, t)) &&
      current.some((c) => sameContact(c, t)) &&
      kept?.some((k) => sameContact(t, k) && t.quote === k.quote),
  )
}

type Waiting = { entry: Book['inbox'][number]; ids: Set<string> }

// 说明给本人的范围与执行时的范围共用一次核对。多条在途消息中只要有一条暂缓就不能联系。
export function submissionHolds(book: Book, { entry, ids }: Waiting, now: number) {
  const current = activeReminders(book, entry.at)
  // 本人直接重定后，永久停止的条目已不在活跃名单里，仍须核对是否同一版。
  const replaced = entry.superseded && activeReminders(book, entry.at, true)
  const unchanged = stillUnchanged(book, entry, current)
  const scope = pendingSubmissionScope(book, entry)
  const held = new Set<string>()
  for (const m of book.facts.matters) {
    if (!m.submission) continue
    if (entry.selectedOption || entry.legacyContext) {
      if (!ids.size || ids.has(m.id)) held.add(m.id)
      continue
    }
    if (unchanged.some((c) => c.matterId === m.id)) continue
    if (
      scope &&
      !scope.includes(m.id) &&
      !entry.alerts?.some((a) => a.matterId === m.id && a.decision !== '照旧') &&
      entry.targets?.some((t) => t.matterId === m.id && current?.some((c) => sameContact(t, c)))
    )
      continue
    // 本人看过这批原话后重新指定了提醒。停联、暂停和提交进度仍由履约时的事实决定。
    if (
      entry.superseded?.some((t) => t.matterId === m.id && replaced?.some((c) => sameContact(c, t)))
    )
      continue
    const verified = entry.alerts?.find(
      (c) =>
        c.matterId === m.id &&
        (c.decision === '照旧' ||
          (c.concern?.only &&
            !c.clarify &&
            (c.concern.until <= now || !canDeferContact(m, c.concern.until)))),
    )
    if (!verified || !current?.some((t) => sameContact(t, verified))) held.add(m.id)
  }
  return { held, unchanged }
}

export function pendingSubmissions(book: Book, waiting: Waiting[], now: number) {
  return [...new Set(waiting.flatMap((w) => [...submissionHolds(book, w, now).held]))]
}

export function changesReminder(c: ContactReview) {
  return (
    c.clarify ||
    c.restatement ||
    c.confirmedAt !== undefined ||
    c.decision === '停止' ||
    c.decision === '今天暂停'
  )
}

export const reminderPrompt =
  '哪些要继续提醒？可以直接选编号，也可以说今天暂停或以后停止。没选的先等你决定。'

// 普通对话处理完不代表每项提醒都已说清。暂缓单独保存，只有本人明确维持或停止才能结清。
export function commitContacts(
  book: Book,
  turn: Turn,
  now: number,
  checks: ContactReview[] = [],
  numbered = false,
) {
  const changes = checks.filter(changesReminder)
  if (!changes.length) return []
  const current = activeReminders(book, now)
  const asking: string[] = []
  const replies = changes
    .map((c) => {
      if (!current?.some((t) => sameContact(t, c)))
        return '「' + c.title + '」的提醒约定已变化，未修改。'
      if (c.until !== undefined && c.until <= now)
        return '「' + c.title + '」的暂停时段已过，未改动之后的提醒。'
      const { facts } = book
      const prior = facts.reminderQuestions?.find((q) => sameContact(q, c))
      // 单次复核的疑点不能把更早的待确认改成到点自动解除。
      if (
        prior &&
        c.clarify &&
        c.until !== undefined &&
        !(
          prior.until !== undefined &&
          prior.concern === '可能已交' &&
          c.concern?.kind === '整体静默'
        )
      )
        return '「' + c.title + '」仍待你确认。'
      if (prior) {
        facts.reminderQuestions = facts.reminderQuestions!.filter((q) => q !== prior)
        facts.version++
      }
      if (c.clarify) {
        const { matterId, title, revision } = c
        facts.reminderQuestions = [
          ...(facts.reminderQuestions ?? []),
          {
            matterId,
            title,
            revision,
            turn: turn.id,
            ...(c.until !== undefined && c.concern && { until: c.until, concern: c.concern.kind }),
          },
        ]
        facts.version++
        const doubt = c.concern?.kind === '可能已交' ? '还没确认是否已交' : '可能希望暂时安静'
        const when =
          c.until !== undefined ? '（' + doubt + '，最晚暂缓到今天结束，时限提前会重新核对）' : ''
        asking.push('「' + title + '」' + when)
        return c.staleReply ? '无法核实你回复的那条提醒是否适用当前约定。' : ''
      }
      if (c.decision === '照旧') {
        const stop = submissionStop(facts, c.matterId)
        if (prior && stop?.until !== undefined && stop.until > now)
          return (
            '「' +
            c.title +
            (stop.morning ? '」保留你在晨报里选择的暂缓条件。' : '」仍按原约定今天暂停，明天继续。')
          )
        if (prior) return '「' + c.title + '」恢复原提醒。'
        return c.confirmedAt !== undefined ? '「' + c.title + '」的提醒约定不变。' : ''
      }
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
    .filter(Boolean)
  if (asking.length)
    replies.push(
      numbered
        ? [
            '以下作业的提交提醒和改期警示已暂缓。',
            ...asking.map((name, i) => i + 1 + '. ' + name),
            reminderPrompt,
          ].join('\n')
        : asking.join('、') + '的提交提醒和改期警示先暂停。想保留哪项提醒，或是停到什么时候？',
    )
  return replies
}

// 没有标点时，仅接受模型逐项摘出的完整原话恰好首尾相连。每段都须从独有的完整题名开始，
// 后面只有一个可核对的提醒动作。绝不把两段之间或前后的文字丢掉。
function joinedControls(book: Book, text: string, targets: Target[], alerts: Alerts) {
  if (alerts.length < 2) return false
  const parts = [...alerts].sort((a, b) => text.indexOf(a.quote) - text.indexOf(b.quote))
  if (parts.map((p) => p.quote).join('') !== text.trim()) return false
  return parts.every(({ id, quote, name, decision }) => {
    const target = targets[id - 1]!
    const task = book.school?.tasks.find((t) => matterId(t) === target.matterId)
    if (!name || name.length < 2 || name !== task?.title || !quote.startsWith(name)) return false
    const action = quote.slice(name.length)
    if (decision === '照旧') return restates.test(action)
    const verb = simpleControl.exec(action)?.[1]
    return decision === '停止' && (verb === '提醒' || verb === '通知')
  })
}

export function reminderRemainder(text: string, checks?: ContactReview[]) {
  const rest = remainingStatement(text, stopped(checks))
  if (rest !== undefined || !checks?.length) return rest
  if (
    checks.every((c) => c.restatement || c.decision === '停止') &&
    checks
      .map((c) => c.quote)
      .sort((a, b) => text.indexOf(a) - text.indexOf(b))
      .join('') === text.trim()
  )
    return ''
  return undefined
}

const assessment = z.object({
  dialogue: z.unknown().optional(),
  otherTopic: z.unknown().optional(),
  alerts: z.array(
    z.strictObject({
      id: z.number().int().positive(),
      decision: z.enum(['照旧', '停止', '无关', '等待', '今天暂停']),
      quote: z.string().trim().min(1),
      name: z.string().trim().nullish(),
    }),
  ),
})

type Alerts = z.infer<typeof assessment>['alerts']
const contact = /提醒|通知|警示|提示|联系|打扰|催|找我|叫我|告诉我|发消息/

// 等待只是当前不能放行。判断是否需要继续暂停时，不能把引语算作本人要求，
// 也不能仅因出现「提醒」二字就暂停所有未点名的作业。原话仍完整交给对话判断。
function withdrawalEvidence(text: string) {
  const outside = text.replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"/gu, ' ')
  return {
    contact: contact.test(outside),
    change: outside.split(contact).some((part) => possibleChange.test(part)),
    // 排除项也可能是唯一点名的对象。集合措辞只扩大等待范围，不用来决定停哪项。
    group: /其[他它]|其余|剩下|以外|之外|除外|都|全部/.test(outside),
    cancel: /停|取消/.test(outside),
  }
}

// 单独留下撤回项重读之前，先独立核实整句只作用于一个可区分的题名。
// 不能只看本次补核的候选，也不能用一次“无关”排除其余约定。
function singleWithdrawal(book: Book, text: string, names: ReturnType<typeof namesIn>) {
  const body = clauseBody(text)
  if (boundary.test(body) || /[？?]/.test(text)) return
  const tasks = book.school?.tasks.filter((t) => t.title.length >= 2 && body.includes(t.title))
  if (tasks?.length !== 1) return
  const task = tasks[0]!
  const id = matterId(task)
  if (names.some((n) => n.id !== id && n.lines.some((l) => l.includes(task.title)))) return
  const effect = actionEvidence(body, task.title, task.course + ' · ' + task.title)
  return effect?.decision === '停止' || effect?.decision === '今天暂停' ? id : undefined
}

// 未被提醒动作解释的部分，仍可能影响其余约定。“等待”在收件结清时也会解除。
// 核实另一件事时只允许按序接话，不提前放行、不增改约定。
async function remainingScope(
  targets: Target[],
  text: string,
  pending: ContactReview[],
  reading: Reading,
  alerts: Alerts,
  otherTopic: string | undefined,
  ask: Ask,
) {
  const rest = remainingStatement(text, pending)
  if (rest === undefined) return
  const risk = withdrawalEvidence(rest)
  const titles = targets.map((t) => t.title)
  const named = reading.context.terms.some(
    (term) => rest.includes(term) && titles.some((title) => title.includes(term)),
  )
  const collective = (risk.cancel && (risk.group || named)) || (risk.group && named && risk.change)
  if (!collective && !risk.contact) return '无争议'
  if (named || pending.length) return
  if (reading.context.mentionsJob) return risk.group ? undefined : '核对查阅'
  if (reading.context.terms.length || boundary.test(clauseBody(text))) return
  // “航班都取消了”与“明早提醒我带伞”各有自己的对象。前者须已读出话题，
  // 后者须单独读出具体的新交代。两次判断都不清楚时不能靠办完普通对话解除等待。
  const news =
    reading.dialogue === '闲谈' &&
    otherTopic &&
    !possibleChange.test(otherTopic) &&
    !withdrawalEvidence(otherTopic).group &&
    /\p{L}.*\p{L}/u.test(text.slice(otherTopic.length))
  const request =
    !risk.group &&
    !risk.change &&
    alerts.length === targets.length &&
    alerts.every((a) => a.decision === '等待' && !a.name && a.quote === text)
  if (!news && !request) return
  const parts = (await reviewStatements(titles, [{ text }], ask))?.[0]
  const part = parts?.[0]
  if (parts?.length !== 1 || !part || part.ids.length) return
  if (news && part.voice === '陈述') return '另有话题'
  const { subject } = part
  if (
    request &&
    part.effect === '另有交代' &&
    subject &&
    !contact.test(subject) &&
    !titles.some((title) => title.includes(subject))
  )
    return '另有交代'
  return
}

// 模型有时按分句重复列出同一项。只有原话本身证明先重申、又改口时才转交澄清。
// 即使其他编号看起来正确，也不执行这批判断里的任何一项。
function repeatedChange(book: Book, text: string, targets: Target[], alerts: Alerts) {
  if (
    new Set(alerts.map((a) => a.quote)).size !== alerts.length ||
    remainingStatement(text, alerts) !== ''
  )
    return false
  const seen = new Set<number>()
  let changed = false
  for (const { id, quote, name } of [...alerts].sort(
    (a, b) => text.indexOf(a.quote) - text.indexOf(b.quote),
  )) {
    const task = book.school?.tasks.find((t) => matterId(t) === targets[id - 1]!.matterId)
    if (
      !task ||
      task.title.length < 2 ||
      (name && (name !== task.title || !quote.startsWith(name)))
    )
      return false
    if (!name && (!seen.has(id) || book.school?.tasks.some((t) => quote.includes(t.title))))
      return false
    const action = quote.slice(name?.length ?? 0).replace(/[，,。！？!?；;]+$/, '')
    if (seen.has(id) && possibleChange.test(action) && !restates.test(action)) changed = true
    else if (name && restates.test(action)) seen.add(id)
  }
  return changed
}

// 先核对有没有未解释的改口。明确分句后还有不带对象的改口时，旧引文不能单独成立。
// 整句仍交给普通对话，不能据此正式停联、替本人决定恢复时间或忽略其他交代。
function unresolvedWithdrawal(
  book: Book,
  turn: Turn,
  targets: Target[],
  alerts: Alerts,
  repeated: boolean,
) {
  const { text } = turn
  if (!alerts.length || /[“”‘’「」"『』]/.test(text) || alerts.some((a) => !text.includes(a.quote)))
    return
  const pause = () =>
    targets.map((t) => ({ ...t, quote: text, decision: '等待' as const, clarify: true as const }))
  if (repeated) return repeatedChange(book, text, targets, alerts) ? pause() : undefined
  const clauses = text
    .split(boundary)
    .map((s) => s.trim())
    .filter(Boolean)
  const tasks = book.school?.tasks ?? []
  const names = namesIn(book)
  const at = clauses.findIndex((s) =>
    tasks.some((t) => {
      if (!targets.some((c) => c.matterId === matterId(t)) || !s.startsWith(t.title)) return false
      const action = s.slice(t.title.length)
      return restates.test(action) || (simpleControl.test(action) && contact.test(action))
    }),
  )
  if (
    at >= 0 &&
    clauses
      .slice(at + 1)
      .some(
        (s) =>
          possibleChange.test(s) &&
          !tasks.some((t) => s.includes(t.title)) &&
          !matchingTerms(s, names).some((n) => n.terms.length),
      )
  )
    return pause()

  // 单独点名后省略了提醒动作。只有整句和独有的完整题名都能核实，才只问这一项。
  const changes = alerts.filter((a) => a.decision !== '无关')
  const change = changes[0]
  if (
    changes.length !== 1 ||
    !change ||
    (change.decision !== '停止' && change.decision !== '等待') ||
    !change.name ||
    change.name.length < 2 ||
    !text.startsWith(change.name) ||
    withdrawalEvidence(text).group ||
    !possibleChange.test(text.slice(change.name.length)) ||
    alerts.some((a) => remainingStatement(text, [a]) !== '') ||
    contact.test(text)
  )
    return
  const target = targets[change.id - 1]!
  const task = tasks.find((t) => matterId(t) === target.matterId)
  const last = book.receipts.at(-1)
  if (
    (change.decision === '等待' &&
      (!turn.conversation ||
        book.inbox[0]?.turn.id !== turn.id ||
        last?.turn.conversation !== turn.conversation ||
        !last.alerts?.some((c) => sameContact(c, target) && c.restatement))) ||
    task?.title !== change.name ||
    names.some((n) => n.id !== target.matterId && n.lines.some((l) => l.includes(task.title)))
  )
    return
  return targets.map((t) => ({
    ...t,
    quote: text,
    decision: '等待' as const,
    ...(t === target && { clarify: true as const }),
  }))
}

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
  if (!result || result.alerts.some((a) => a.id > targets.length)) return
  const draft = { context: reading.context, dialogue: result.dialogue }
  const repeated = new Set(result.alerts.map((a) => a.id)).size !== result.alerts.length
  const unresolved = unresolvedWithdrawal(book, turn, targets, result.alerts, repeated)
  if (unresolved) return { checks: unresolved, draft }
  if (repeated) return
  const checks: ContactReview[] = []
  const proposals: ContactReview[] = []
  let needsReview = false
  const joined = joinedControls(book, turn.text, targets, result.alerts)
  const evidence = withdrawalEvidence(turn.text)
  const singleStop = evidence.contact && singleWithdrawal(book, turn.text, names)
  // 模型可能只返回本句谈到的那一项。只有引文覆盖整句、对象明确时，
  // 其余未提到的提醒才可暂记等待。遗漏另一项改口时不能靠这份判断放行。
  const single = result.alerts.length === 1 ? result.alerts[0] : undefined
  // 引文逐字点名本项却声称无关，只能退回等待。不能用它提前放行任一项。
  if (
    single?.decision === '无关' &&
    single.name === targets[single.id - 1]!.title &&
    !contact.test(turn.text) &&
    remainingStatement(turn.text, [single]) === ''
  )
    single.decision = '等待'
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
    const clauseText = clauseBody(quote)
    const mentioned = name && name.length >= 2 && clauseText.includes(name) && name !== clauseText
    const other =
      mentioned &&
      names.some((n) => n.id !== target.matterId && n.lines.some((line) => line.includes(name)))
    const direct = !/[，,。！？!?；;\n“”‘’「」"『』]/.test(clauseText)
    const clause = remainingStatement(turn.text, [{ quote }])
    const unique =
      mentioned &&
      direct &&
      (clauseAt(turn.text.trim(), quote) || joined) &&
      target.title.includes(name) &&
      !other
    const keep = decision === '照旧' && unique
    const restatement = keep && restates.test(clauseText.replace(name, ''))
    // 明确点名的是另一项已约询问，且没有提醒动作，不能让错配的作业编号吞掉这句改口。
    const retract = decision === '停止' || decision === '今天暂停'
    const withdrawal = retract && name && contact.test(clauseText.replace(name, ''))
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
    const temporary =
      withdrawal &&
      decision === '停止' &&
      (/今天|今日|明天|暂|先|这次|这周|今晚|一会|稍后|过几天/.test(clauseText) ||
        /明天再说/.test(turn.text))
    const stop = withdrawal && decision === '停止' && !temporary
    // 等待也包括进度、转述和未涉及的作业。仅把仍有停联风险的判断转成待确认项。
    const clarify =
      !today &&
      !stop &&
      ((retract && (withdrawal || evidence.contact)) ||
        (decision === '等待' &&
          evidence.contact &&
          (unique || mentionedInText || (!reading.context.terms.length && evidence.change))))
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
    const check: ContactReview = {
      ...target,
      quote,
      ...(until && { until }),
      ...(restatement && { restatement: true as const }),
      ...(clarify && { clarify: true as const }),
      decision: until ? '今天暂停' : stop ? '停止' : keep || independent ? '照旧' : '等待',
    }
    // 即使模型说“无关”，也不能在办完整句后把点名的撤回一并清掉。
    // 只有整句就是一项可核对的短指令，才可以单独留下这一项重读。
    if (
      !check.clarify &&
      (check.decision === '照旧' || check.decision === '等待') &&
      singleStop === target.matterId
    )
      continue
    if ((keep || stop || today) && name) {
      const effect = actionEvidence(clauseText, name, target.title)
      if (effect?.decision !== decision) return
      proposals.push(check)
      if (effect.review) needsReview = true
    }
    checks.push(check)
  }
  if (!checks.length || reminderRemainder(turn.text, checks) === undefined) return
  // 同一句中，前面的决定不能绕过后面没有解释的改口。只扩大等待范围，不据此执行撤回。
  const explicit = checks.filter(
    (c) => c.restatement || c.decision === '停止' || c.decision === '今天暂停',
  )
  if (explicit.length) {
    const rest = remainingStatement(
      turn.text,
      checks.filter((c) => c.decision !== '等待' || c.clarify),
    )
    if (rest && possibleChange.test(rest)) {
      const hints = matchingTerms(rest, names).filter((n) => n.terms.length)
      for (const c of explicit) {
        if (hints.length && !hints.some((n) => n.id === c.matterId)) continue
        c.decision = '等待'
        c.clarify = true
        delete c.restatement
        delete c.until
      }
    }
  }
  const pending = proposals.filter((c) => c.decision !== '等待')
  // 用整条原话保留话题线索。不能据此提前联系或跳过对话核实。
  const topic = reading.sparse && !result.alerts.length ? result.otherTopic : result.alerts[0]?.name
  const otherTopic =
    typeof topic === 'string' &&
    topic.length >= 2 &&
    turn.text.startsWith(topic) &&
    result.alerts.every((a) => a.decision === '无关' && a.name === topic && a.quote === turn.text)
      ? topic
      : undefined
  if (!singleStop && checks.some((c) => !c.clarify && !pending.includes(c))) {
    const scope = await remainingScope(
      targets,
      turn.text,
      pending,
      draft,
      result.alerts,
      otherTopic,
      ask,
    )
    if (!scope) return
    if (scope === '另有交代') draft.dialogue = '其他'
    if (scope !== '无争议') {
      for (const check of checks) {
        if (check.clarify) return
        check.decision = '等待'
        if (scope === '核对查阅') check.awaitsControl = true
      }
    }
  }
  if (pending.length && /[？?]/.test(turn.text)) return
  if (
    pending.length &&
    (needsReview || (!joined && hasContext(turn.text, checks, names))) &&
    !(await corroborated(turn.text, targets, pending, ask))
  )
    return
  return { checks, otherTopic, draft }
}

export function stopped(checks?: ContactReview[]) {
  return checks?.filter((c) => c.decision === '停止' || c.decision === '今天暂停') ?? []
}
