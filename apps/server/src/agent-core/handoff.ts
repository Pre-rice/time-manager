import { isDeepStrictEqual } from 'node:util'
import { createBusinessTimeZone } from '@tm/shared'
import { alertAt } from './actions'
import { unresolvedSignals } from './attribution'
import {
  read,
  applyControls,
  waitingFor,
  schedule,
  type Book,
  type Edition,
  type Receipt,
  type Store,
} from './durable'
import { recoveryFor, completeTurn, requestLimit } from './responsibilities'
import { pendingScope, offersStopReading } from './turnReading'
import {
  contactTargets,
  activeReminders,
  submissionHolds,
  sameContact,
  commitContacts,
  stopped,
  type ContactReview,
  type Target,
} from './submissionContact'

type Pending = Book['inbox'][number]
type ReminderForm = {
  owner: string
  revision: number
  id: string
  text: string
  targets: Target[]
}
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
  const zone = createBusinessTimeZone(book.prefs.timeZone)
  const local = (minute: number) => zone.format(new Date(minute * 60000)).slice(0, 16)
  const active = new Set(activeReminders(book, now)?.map((t) => t.matterId))
  const pausedReadings = book.inbox.length
    ? (book.preparations ?? []).filter((j) => j.step.kind !== 'end').map((j) => title(j.matterId))
    : []
  const pending = waitingFor(book).map(({ ids, entry: e }, index) => {
    const { id, text, owner } = e.turn
    if (owner !== facts.owner) throw Error('收件账号不符')
    const base = { id, text, owner, revision }
    const recovery = recoveryFor(book, index)
    const choices: Choice[] = []
    let remindersOnly: ReminderForm | undefined
    const questions = (facts.checkIns ?? [])
      .filter((q) => q.awaiting && !q.needsTime && (!ids.size || ids.has(q.matterId)))
      .map(({ matterId, start, end }) => ({
        matterId,
        title: title(matterId),
        start,
        end,
        expired: end <= now,
      }))
    const holds = submissionHolds(book, { ids, entry: e })
    const { held } = holds
    const current = contactTargets(book, e.turn, now)
    const unchanged = holds.unchanged.filter((t) => active.has(t.matterId))
    const submissions = facts.matters
      .filter(
        (m) =>
          held.has(m.id) &&
          (active.has(m.id) ||
            (!m.done &&
              m.due !== null &&
              m.due <= now &&
              e.targets?.some((t) => t.matterId === m.id))),
      )
      .map((m) => ({
        matterId: m.id,
        title: m.title,
        due: m.due,
        deadline: m.submission!.lock === m.due && m.due !== m.submission!.due ? '入口关闭' : '应交',
        expired: m.due !== null && m.due <= now,
        alertAt: alertAt(state, facts, m),
      }))
    let issue: string | undefined
    const limited = recovery.kind === 'scheduled' && recovery.limited && recovery.at > now
    if ((recovery.kind === 'blocked' || limited) && now >= e.at) {
      const stop = !index && reading(book, e)
      if (stop) choices.push({ ...base, ...stop })
      // 整句由本人重新指定，不靠模型替人勾选。不得顺带放行查阅、其他询问或撤回已核实的停联。
      if (
        !index &&
        current?.length &&
        isDeepStrictEqual(e.targets, current) &&
        !questions.length &&
        !e.preparations?.length &&
        !book.preparations?.some((j) => j.step.kind !== 'end') &&
        !stopped(e.alerts).length
      )
        remindersOnly = { ...base, targets: current }
      for (const target of current ?? []) {
        if (
          !e.targets?.some((t) => sameContact(t, target)) ||
          (!held.has(target.matterId) && !unchanged.some((t) => sameContact(t, target)))
        )
          continue
        const prior = e.alerts?.find((t) => sameContact(t, target))
        if (!prior || prior.decision === '等待')
          choices.push({ ...base, kind: 'keepReminder', target })
      }
      // 只更新本人原消息的处理状态，不把风险说明当作主动联系、成功回执或送达。
      issue = [
        recovery.contactsOnly ? '这句话还在等前文，提交提醒尚未核对完。' : '这句话还没处理完。',
        limited
          ? '恢复请求已达上限，最早在 ' + local(recovery.at) + ' 继续。'
          : e.outage && (e.requests ?? 0) < requestLimit
            ? '判断服务暂时不可用，恢复后我会再试。'
            : recovery.contactsOnly
              ? '单独核对已停止。'
              : '自动重试已停止。',
        ...questions.map(
          (q) =>
            '「' +
            q.title +
            '」' +
            (q.expired ? '已错过询问时段。' : '的询问暂停，原时段到 ' + local(q.end) + '。'),
        ),
        ...submissions.map((s) =>
          s.expired && s.due !== null
            ? '「' +
              s.title +
              '」已过记录中的' +
              s.deadline +
              '时间 ' +
              local(s.due) +
              '，不会补发过期提醒。'
            : '「' +
              s.title +
              '」的提交提醒和改期警示暂缓' +
              (s.alertAt !== undefined && s.alertAt <= now ? '，已有提醒到点' : '') +
              (s.due !== null ? '，当前' + s.deadline + '时间为 ' + local(s.due) : '') +
              '。',
        ),
        ...unchanged.map(
          (t) => '「' + t.title + '」按原话“' + t.quote + '”保留原提醒，仍须核对其他约定。',
        ),
        pausedReadings.length && '相关资料查阅已暂停。',
        stop && '可以直接确认停止查阅「' + stop.title + '」。',
        choices.some((c) => c.kind === 'keepReminder') && '可以先单独保留一项提醒。',
        remindersOnly && '如果这句话只涉及提交提醒，可以逐项确认保留或停止。',
      ]
        .filter(Boolean)
        .join('\n')
    }
    return {
      id,
      text,
      at: e.at,
      recovery,
      issue,
      requestsLeft: requestLimit - (e.requests ?? 0),
      questions,
      submissions,
      unchanged,
      remindersOnly,
      choices,
    }
  })
  const completed = (book.ahead ?? []).map(({ receipt: r }) => ({
    id: r.turn.id,
    text: r.turn.text,
    reply: r.reply,
  }))
  const questions = (facts.reminderQuestions ?? []).map((q) => ({
    ...q,
    text: book.receipts.find((r) => r.turn.id === q.turn)?.turn.text,
    due: facts.matters.find((m) => m.id === q.matterId)?.due,
  }))
  const signals = unresolvedSignals(book, revision, now)
  const preparations = (book.preparations ?? []).flatMap((job) => {
    if (job.step.kind !== 'end') return []
    return [
      {
        title: title(job.matterId),
        edition: job.edition,
        reason: job.step.reason,
        decisions: job.decisions,
        reads: state.readings.filter((r) => r.grant === job.grant && r.purpose === 'preparation')
          .length,
      },
    ]
  })
  return { pending, completed, pausedReadings, questions, signals, preparations }
}

export async function inboxStatus(store: Store, owner: string, now: number) {
  return describe(await read(store, owner, now), now)
}

// 本人确认只重新核对这版已收到的原文。仍经共同调度领取，不查新，也不延长旧线索的暂缓。
export async function retrySignal(
  store: Store,
  owner: string,
  confirmation: { owner: string; revision: number; batch: string },
  now: number,
) {
  if (confirmation.owner !== owner || !Number.isSafeInteger(now)) return false
  const { book, revision } = await read(store, owner, now)
  const signal = book.facts.signals?.find((s) => s.key === confirmation.batch)
  if (
    !signal ||
    confirmation.revision !== revision ||
    !unresolvedSignals(book, revision, now).some(
      (s) => s.retry && isDeepStrictEqual(s.retry, confirmation),
    )
  )
    return false
  delete signal.finding
  signal.requestedAgain = true
  book.facts.version++
  return store.save(owner, revision, book)
}

function finish(
  book: Book,
  entry: Pending,
  now: number,
  reply: string,
  extra: Pick<Receipt, 'matterId' | 'alerts' | 'controls'>,
) {
  completeTurn(book, 0, {
    turn: entry.turn,
    at: entry.at,
    version: entry.version,
    ...(entry.requests !== undefined && { requests: entry.requests }),
    ...(entry.recovery && { recovery: entry.recovery }),
    ...extra,
    reply,
    outcome: { kind: 'none', reply: '' },
    contactCount: book.state.contacts.length,
    confirmedAt: now,
  })
}

// 本人明确确认原话只处理所列提交提醒。逐项给出决定，遗漏、重复、换版一律不生效。
export async function confirmReminders(
  store: Store,
  owner: string,
  form: ReminderForm,
  decisions: { matterId: string; decision: '照旧' | '停止' }[],
  now: number,
) {
  const edition = await read(store, owner, now)
  const current = describe(edition, now).pending[0]?.remindersOnly
  if (!current || !isDeepStrictEqual(current, form) || decisions.length !== current.targets.length)
    return false
  const { book, revision } = edition
  const entry = book.inbox[0]!
  const alerts: ContactReview[] = []
  for (const target of current.targets) {
    const decision = decisions.find((d) => d.matterId === target.matterId)?.decision
    if (decision !== '照旧' && decision !== '停止') return false
    const prior = entry.alerts?.find((a) => sameContact(a, target))
    if (prior?.confirmedAt !== undefined && prior.decision !== decision) return false
    alerts.push({ ...target, decision, quote: current.text, confirmedAt: now })
  }
  const reply = commitContacts(book, entry.turn, now, alerts).join('\n')
  finish(book, entry, now, reply, { alerts })
  schedule(book, now, true)
  return store.save(owner, revision, book)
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
    finish(book, entry, now, reply, { matterId, controls })
  }
  schedule(book, now, true)
  return store.save(owner, revision, book)
}
