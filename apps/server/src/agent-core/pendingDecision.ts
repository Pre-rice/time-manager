import { isDeepStrictEqual } from 'node:util'
import { confirmsProgress, report } from './checkIn'
import { progressSubject, type Book } from './durable'
import { currentReplyScope } from './pendingReadings'
import { candidates } from './references'
import { activeReminders, sameContact, type Target } from './submissionContact'
import { proposeTiming, timingContext, type TimingChange } from './timing'

type Pending = Book['inbox'][number]
export type Decision = {
  kind: 'confirmStatement'
  matterId: string
  label: string
  outcome: ReturnType<typeof report> | TimingChange
  stop?: Target & { quote: string }
}

// 只给本人展示能逐项核实的整句选项。范围证据不能授权执行，也不能越过排队中的前文。
export function pendingDecision(book: Book, entry: Pending, now: number): Decision | undefined {
  if (
    book.inbox[0] !== entry ||
    now < entry.at ||
    entry.preparations?.length ||
    entry.alerts?.some((a) => a.clarify || a.decision === '停止' || a.decision === '今天暂停')
  )
    return
  const scope = currentReplyScope(book, entry)
  if (!scope) return
  const { facts } = book
  if ('subject' in scope && scope.invitation) {
    const matterId = scope.subject
    if (!candidates(book, now).some((i) => i.id === scope.invitation && i.matterId === matterId))
      return
    const context = timingContext(facts, [], matterId, entry.at)
    if (!context || context.invitation.id !== scope.invitation) return
    const outcome = proposeTiming(
      { kind: 'timing', event: 'pause', range: 'today' },
      context,
      entry.turn,
      entry.at,
    )
    if (outcome.kind !== 'timing' || !outcome.rule?.until || outcome.rule.until <= now) return
    return {
      kind: 'confirmStatement',
      matterId,
      label: '今天不再提「' + context.goal.title + '」，之后沿用原约定',
      outcome,
    }
  }

  const saved = entry.progressAtArrival
  if (
    !saved ||
    !scope.progress ||
    ('reading' in scope && scope.reading) ||
    !isDeepStrictEqual(saved, progressSubject(facts, entry.turn, entry.quoted))
  )
    return
  const { id: matterId, title } = saved.item
  const status = confirmsProgress(scope.progress, entry.quoted ? '' : title, 'finished')
    ? 'finished'
    : confirmsProgress(scope.progress, entry.quoted ? '' : title, 'submitted')
      ? 'submitted'
      : undefined
  if (
    !status ||
    saved.item.done ||
    (status === 'finished' && saved.reports.some((p) => p.status === 'submitted'))
  )
    return
  const decision: Decision = {
    kind: 'confirmStatement',
    matterId,
    label:
      '记下「' + title + '」' + (status === 'finished' ? '已做完，不标为已提交' : '本人说已提交'),
    outcome: report(title, status),
  }
  if ('subject' in scope) {
    const target = entry.targets?.find((t) => t.matterId === scope.subject)
    if (!target || !activeReminders(book, now, true)?.some((t) => sameContact(t, target))) return
    if (
      entry.superseded?.some((t) => sameContact(t, target)) ||
      entry.alerts?.some((a) => sameContact(a, target) && a.confirmedAt !== undefined)
    ) {
      decision.label += '，保留你后来选定的「' + target.title + '」提醒设置'
    } else {
      if (!activeReminders(book, now)?.some((t) => sameContact(t, target))) return
      decision.stop = { ...target, quote: scope.quote }
      decision.label += '，停止「' + target.title + '」的提交提醒和改期警示'
    }
  }
  return decision
}
