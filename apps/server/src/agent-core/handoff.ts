import { isDeepStrictEqual } from 'node:util'
import { createBusinessTimeZone } from '@tm/shared'
import { morningWaiting } from './morning'
import { alertAt } from './actions'
import { submissionRecord, submissionStop } from './submission'
import { unresolvedSignals } from './attribution'
import {
  read,
  applyControls,
  applyConfirmed,
  waitingFor,
  schedule,
  type Book,
  type Edition,
  type Receipt,
  type Store,
} from './durable'
import { recoveryFor, completeTurn, requestLimit, restoredAt, receiptFor } from './responsibilities'
import { pausedTitles, pauseNotice, readingStop } from './pendingReadings'
import { pendingDecision, type Decision } from './pendingDecision'
import { preparationProgress, preparationStop } from './preparation'
import { restrict } from './mandate'
import { submissionRows } from './submissionReview'
import {
  activeReminders,
  missingContacts,
  submissionHolds,
  sameContact,
  commitContacts,
  stopped,
  type ContactReview,
  type ReminderChoice,
  type Target,
} from './submissionContact'

type Pending = Book['inbox'][number]
type ReminderForm = {
  owner: string
  revision: number
  id: string
  text: string
  targets: Target[]
  superseded?: Pending['superseded']
}
type ReminderConfirmation = {
  owner: string
  revision: number
  target: Target
  messages: { id: string; at: number; text: string }[]
}
type Choice = { owner: string; revision: number; id: string; text: string } & (
  | { kind: 'stopReading'; title: string; matterId: string; grant: string; confirmation: string }
  | { kind: 'keepReminder'; target: Target }
  | Decision
)

function describe({ book, revision, contactEvidence }: Edition, now: number) {
  const { facts, state } = book
  const title = (id: string) => facts.matters.find((m) => m.id === id)?.title
  const zone = createBusinessTimeZone(book.prefs.timeZone)
  const local = (minute: number) => zone.format(new Date(minute * 60000)).slice(0, 16)
  const reminders = activeReminders(book, now) ?? []
  const active = new Set(reminders.map((t) => t.matterId))
  // 时限和来源属于事项。只从同一版事实计算一次，再逐句核对哪些原话仍挡住它。
  const record = (m: (typeof facts.matters)[number]) => ({
    matterId: m.id,
    title: m.title,
    due: m.due,
    ...submissionRecord(m, local),
    expired: m.due !== null && m.due <= now,
  })
  const submissionsAtRisk = facts.matters
    .filter((m) => m.submission && !m.done && book.inbox.length)
    .map((m) => ({
      ...record(m),
      alertAt: alertAt(state, facts, m),
    }))
  const holdsById = new Map<string, number[]>()
  const questionNotice = (q: { title: string | undefined; expired: boolean; end: number }) =>
    '「' +
    (q.title ?? '原事项') +
    '」' +
    (q.expired ? '已错过询问时段。' : '的询问暂停，原时段到 ' + local(q.end) + '。')
  const pausedReadings = pausedTitles(book)
  const pending = waitingFor(book).map(({ ids, entry: e }, index) => {
    const { id, text, owner } = e.turn
    if (owner !== facts.owner) throw Error('收件账号不符')
    const base = { id, text, owner, revision }
    const recovery = recoveryFor(book, index)
    const choices: Choice[] = []
    let remindersOnly: ReminderForm | undefined
    const questions = (facts.checkIns ?? [])
      .filter((q) => q.awaiting && !q.needsTime && (!ids.size || ids.has(q.matterId)))
      .map(({ id, matterId, start, end }) => ({
        id,
        matterId,
        title: title(matterId),
        start,
        end,
        expired: end <= now,
      }))
    const holds = submissionHolds(book, { ids, entry: e }, now)
    const { held } = holds
    const unchanged = holds.unchanged.filter((t) => active.has(t.matterId))
    const submissions = submissionsAtRisk.filter(
      (s) =>
        held.has(s.matterId) &&
        (active.has(s.matterId) ||
          (s.expired && e.targets?.some((t) => t.matterId === s.matterId))),
    )
    for (const s of submissions) {
      const indices = holdsById.get(s.matterId)
      if (indices) indices.push(index)
      else holdsById.set(s.matterId, [index])
    }
    let issue: (() => string) | undefined
    let reason: string | undefined
    const limited = recovery.kind === 'scheduled' && recovery.limited && recovery.at > now
    const suspended =
      e.outage?.retryAfter !== undefined &&
      e.outage.retryAfter > now &&
      restoredAt(book, e.outage) === undefined
        ? e.outage.retryAfter
        : undefined
    const blocked = (recovery.kind === 'blocked' || limited) && now >= e.at
    const decision = (blocked || e.outage) && pendingDecision(book, e, now)
    if (decision) choices.push({ ...base, ...decision })
    // 有进度或邀请待办时，不能用只改提醒的表单结清整句话。
    // 本人明确整句只涉及提醒时，可直接办完。已经重新指定的项只展示，不能用旧话改回去。
    if (
      !index &&
      !e.impact &&
      !e.replyScope &&
      (blocked || (e.reminderPlan && now >= e.at)) &&
      e.targets?.length &&
      !questions.length &&
      !e.preparations?.length &&
      !book.preparations?.some((j) => j.step.kind !== 'end')
    ) {
      const replaced = (t: Target) => e.superseded?.some((o) => sameContact(t, o))
      const targets = e.targets.filter((t) => !replaced(t))
      const remaining = reminders.filter((t) => !replaced(t))
      const all = e.superseded && activeReminders(book, now, true)
      if (
        targets.length === remaining.length &&
        remaining.every((t) => targets.some((o) => sameContact(t, o))) &&
        !e.superseded?.some((t) => !all?.some((o) => sameContact(t, o))) &&
        !stopped(e.alerts).some((t) => !replaced(t))
      )
        remindersOnly = { ...base, targets, ...(e.superseded && { superseded: e.superseded }) }
    }
    if (blocked) {
      const stop = !index && !stopped(e.alerts).length && readingStop(book, e)
      if (stop) choices.push({ ...base, ...stop })
      for (const target of reminders) {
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
      reason = limited
        ? '恢复请求已达上限，最早在 ' + local(recovery.at) + ' 继续。'
        : e.outage && (e.requests ?? 0) < requestLimit
          ? '判断服务暂时不可用，恢复后我会再试。'
          : recovery.contactsOnly
            ? '单独核对已停止。'
            : '自动重试已停止。'
      issue = () =>
        [
          recovery.contactsOnly ? '这句话还在等前文，提交提醒尚未核对完。' : '这句话还没处理完。',
          reason,
          ...questions.map(questionNotice),
          ...submissions.map((s) =>
            s.expired && s.due !== null
              ? '「' +
                s.title +
                '」已过记录中的' +
                s.deadline +
                '时间 ' +
                local(s.due) +
                '，不会补发过期提醒。' +
                s.detail
              : '「' +
                s.title +
                '」的提交提醒和改期警示暂缓' +
                (s.alertAt !== undefined && s.alertAt <= now ? '，已有提醒到点' : '') +
                '。' +
                s.detail,
          ),
          ...unchanged.map(
            (t) => '「' + t.title + '」按原话“' + t.quote + '”保留原提醒，仍须核对其他约定。',
          ),
          ...pausedReadings.map(pauseNotice),
          decision && '可以直接确认整句处理方式。' + decision.label + '。',
          stop && '可以直接确认停止查阅「' + stop.title + '」。',
          choices.some((c) => c.kind === 'keepReminder') && '可以先单独保留一项提醒。',
          remindersOnly &&
            (remindersOnly.targets.length
              ? '如果这句话只涉及提交提醒，可以逐项确认保留或停止。'
              : '提醒已按你后来的选择处理。可以确认这句话没有其他交代。'),
        ]
          .filter(Boolean)
          .join('\n')
    }
    return {
      id,
      text,
      at: e.at,
      recovery,
      suspended,
      reason,
      get issue() {
        return issue?.()
      },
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
  const questions = (facts.reminderQuestions ?? []).map((q) => {
    const item = facts.matters.find((m) => m.id === q.matterId)
    return {
      ...q,
      text: book.receipts.find((r) => r.turn.id === q.turn)?.turn.text,
      due: item?.due,
      ...(item?.submission && submissionRecord(item, local)),
    }
  })
  const signals = unresolvedSignals(book, revision, now)
  // 一项提醒可能同时被多句话挡住。按事项展示完整范围，包括排队中还没有单独报错的原话。
  const settings = reminderSettings({ book, revision }, now)
  const blocked = pending.some((p) => p.reason)
  const blockedReminders = submissionsAtRisk.flatMap((submission) => {
    const { matterId } = submission
    const target = reminders.find((t) => t.matterId === matterId)
    const holds = holdsById.get(matterId)
    if (!holds) return []
    const messages = holds.map((i) => {
      const { id, at, text } = pending[i]!
      return { id, at, text }
    })
    // 只合并已经逐句核过、仍在等待的判断。未读、明确停止、需要澄清和约定换版都不能越过。
    const stop = submissionStop(facts, matterId)
    const allowed =
      blocked &&
      target &&
      holds.length > 1 &&
      !facts.reminderQuestions?.some((q) => q.matterId === matterId) &&
      (!stop || (stop.until ?? Infinity) <= now) &&
      holds.every((i) => {
        const p = pending[i]!
        const entry = book.inbox[i]!
        const prior = entry.alerts?.find((a) => sameContact(a, target))
        return (
          (p.reason || p.recovery.kind === 'ordered') &&
          p.at <= now &&
          !missingContacts(entry)?.length &&
          entry.targets?.some((t) => sameContact(t, target)) &&
          prior?.decision === '等待' &&
          !prior.clarify
        )
      })
    const keep = allowed && target ? { owner: facts.owner, revision, target, messages } : undefined
    const single =
      holds.length === 1
        ? pending[holds[0]!]!.choices.find(
            (c) => c.kind === 'keepReminder' && c.target.matterId === matterId,
          )
        : undefined
    return [{ ...submission, messages, keep, single }]
  })
  return {
    pending,
    completed,
    pausedReadings,
    questions,
    signals,
    get preparations() {
      return preparationProgress(book, now)
    },
    // 本人主动回看。按现有来源核对作业与提醒，不重放原话。
    get submissions() {
      return submissionRows(book, now, local, contactEvidence)
    },
    blockedReminders,
    reminders: settings,
    get summary() {
      const items = blockedReminders
        .map((s) => ({
          matterId: s.matterId,
          title: s.title,
          due: s.due,
          deadline: s.deadline,
          stale: s.evidence.unavailable || s.evidence.checked === null,
          changed: !!s.evidence.previous && !s.evidence.unavailable && s.evidence.checked !== null,
          expired: s.expired,
          dueNow: !s.expired && s.alertAt !== undefined && s.alertAt <= now,
          messages: s.messages.length,
          canChange: !!settings?.items.some((t) => t.matterId === s.matterId),
          canKeep: !!(s.keep || s.single),
        }))
        .sort(
          (a, b) =>
            Number(a.expired) - Number(b.expired) || (a.due ?? Infinity) - (b.due ?? Infinity),
        )
      const count = pending.length
      const waiting = new Map(pending.flatMap((p) => p.questions.map((q) => [q.id, q] as const)))
      const text = [
        count && count + ' 条消息待处理。',
        ...new Set(
          pending.map((p) =>
            p.suspended !== undefined && p.requestsLeft > 0
              ? '判断服务暂时不可用，' + local(p.suspended) + ' 前暂停请求。'
              : p.reason,
          ),
        ),
        settings?.morning?.awaiting.length && '晨报暂缓。核对原话后，可以单独决定是否继续。',
        items.length && '以下提交提醒和改期警示暂缓。',
        ...items.map(
          (s) =>
            '「' +
            s.title +
            '」' +
            (s.stale ? '未能查新，' : s.changed ? '时间有变，' : '') +
            (s.due === null ? '时限待核实' : local(s.due) + ' ' + s.deadline) +
            (s.expired ? '，已过期，不补发。' : s.dueNow ? '，提醒已到点。' : '。'),
        ),
        items.some((s) => s.canChange || s.canKeep) && '核对原话后，可以单独调整提醒。',
        ...[...waiting.values()].map(questionNotice),
        ...pausedReadings.map(pauseNotice),
      ]
        .filter(Boolean)
        .join('\n')
      return { count, items, text }
    },
  }
}

// 在途原话完整展示给本人。只允许重定每条收件当时都能核实、至今未换版的约定。
// 旧入口仍沿用逐句接手。
function reminderSettings({ book, revision }: Edition, now: number) {
  const { facts, inbox } = book
  if (inbox.some((e) => e.at > now || e.turn.owner !== facts.owner)) return
  const targets = inbox.some((e) => !e.reminderPlan)
    ? []
    : (activeReminders(book, now, true)?.filter((t) =>
        inbox.every((e) => e.targets?.some((o) => sameContact(o, t))),
      ) ?? [])
  const m = book.morning
  const unresolved = []
  for (const id of m?.unresolved ?? []) {
    const receipt = receiptFor(book, id)
    if (!receipt || receipt.turn.owner !== facts.owner || receipt.at > now) return
    unresolved.push({ id, text: receipt.turn.text, at: receipt.at })
  }
  const morning =
    m &&
    (inbox.length || m.unresolved?.length) &&
    book.prefs.allowed &&
    m.owner === facts.owner &&
    m.timeZone === book.prefs.timeZone &&
    now < m.until
      ? {
          rule: m.rule,
          original: m.original,
          calendar: m.calendar,
          ...(m.daysAhead !== undefined && { daysAhead: m.daysAhead }),
          paused: (m.pausedUntil ?? now) > now,
          awaiting: morningWaiting(book, m),
          unresolved,
        }
      : undefined
  if (!targets.length && !morning) return
  const messages = inbox.map(({ turn, at }) => ({ id: turn.id, text: turn.text, at }))
  const relevant = waitingFor(book).map((w) => ({
    entry: w.entry,
    held: submissionHolds(book, w, now).held,
  }))
  const zone = createBusinessTimeZone(book.prefs.timeZone)
  const dayEnd =
    zone.businessDayRange(zone.businessDate(new Date(now * 60000))).end.getTime() / 60000
  const items = targets.map((target) => {
    const pending = facts.reminderQuestions?.find((q) => sameContact(q, target))
    const stopped = submissionStop(facts, target.matterId)
    const status = pending
      ? '待澄清'
      : !stopped || (stopped.until ?? Infinity) <= now
        ? '按约定'
        : !stopped.until
          ? '已停止'
          : stopped.morning
            ? '暂缓至 ' +
              zone.format(new Date(stopped.until * 60000)).slice(0, 16) +
              '，时限提前时重新核对'
            : '今天暂停'
    const awaiting = relevant
      .filter(({ held }) => held.has(target.matterId))
      .map(({ entry }) => entry.turn.id)
    return { ...target, status, awaiting }
  })
  return { owner: facts.owner, revision, dayEnd, items, messages, ...(morning && { morning }) }
}

// 只接受可信的本人操作。仅更新选中的约定，保留原话和当时实际给出的回执。
export async function changeReminders(
  store: Store,
  owner: string,
  form: NonNullable<ReturnType<typeof reminderSettings>>,
  choices: ReminderChoice[],
  now: number,
  morning?: '继续' | '今天暂停',
) {
  const edition = await read(store, owner, now)
  const current = reminderSettings(edition, now)
  if (!current || !isDeepStrictEqual(form, current) || (!choices.length && !morning)) return false
  if (morning !== undefined && (!current.morning || !['继续', '今天暂停'].includes(morning)))
    return false
  const selected = new Set(choices.map((c) => c.matterId))
  if (
    selected.size !== choices.length ||
    choices.some(
      (c) =>
        !current.items.some((t) => t.matterId === c.matterId) ||
        !['继续', '今天暂停', '停止'].includes(c.decision),
    )
  )
    return false
  const { book, revision } = edition
  if (morning && book.morning) {
    delete book.morning.unresolved
    for (const entry of book.inbox) entry.morningRule = book.morning.rule
    if (morning === '今天暂停') book.morning.pausedUntil = current.dayEnd
    else delete book.morning.pausedUntil
    if (!choices.length) return store.save(owner, revision, book)
  }
  const { facts } = book
  facts.reminderQuestions = (facts.reminderQuestions ?? []).filter((q) => !selected.has(q.matterId))
  facts.stoppedSubmissions = (facts.stoppedSubmissions ?? []).filter(
    (s) => !selected.has(s.matterId),
  )
  book.alertResets ??= {}
  for (const { matterId, decision } of choices) {
    book.alertResets[matterId] = book.state.contacts.length
    if (decision !== '继续')
      facts.stoppedSubmissions.push({
        matterId,
        chosenAt: now,
        ...(decision === '今天暂停' && { until: current.dayEnd }),
      })
  }
  for (const entry of book.inbox) {
    entry.superseded = [
      ...(entry.superseded ?? []).filter((t) => !selected.has(t.matterId)),
      ...choices.map(({ matterId, decision }) => {
        const { title, revision } = entry.targets!.find((t) => t.matterId === matterId)!
        return { matterId, title, revision, decision, at: now }
      }),
    ]
  }
  facts.version++
  schedule(book, now, true)
  return store.save(owner, revision, book)
}

export async function inboxStatus(store: Store, owner: string, now: number) {
  return describe(await read(store, owner, now, 'submissions'), now)
}

// 只撤回本人看过的那次委托。准备已经结束，也能停用它留下的资料。
// 查阅可能在本人按下停止前刚好结束，不能因此把这次操作变成空操作。
export async function stopPreparation(
  store: Store,
  owner: string,
  selected: NonNullable<ReturnType<typeof preparationStop>>,
  now: number,
) {
  if (selected?.owner !== owner || !Number.isSafeInteger(now)) return false
  const form = structuredClone(selected)
  for (let attempt = 0; attempt < 3; attempt++) {
    const { book, revision } = await read(store, owner, now)
    const matches = book.preparations?.filter((p) =>
      isDeepStrictEqual(preparationStop(book, p), form),
    )
    if (matches?.length !== 1 || book.state.pending) return false
    restrict(matches[0]!, '停止准备')
    book.facts.version++
    schedule(book, now, true)
    if (await store.save(owner, revision, book)) return true
  }
  return false
}

export { confirmSubmissionProgress, reviewSubmissions } from './submissionReview'

// 概览不带原话、来源细节和操作凭据。本人展开后再从最新版本获取完整选项。
export async function inboxSummary(store: Store, owner: string, now: number) {
  return (await inboxStatus(store, owner, now)).summary
}

function keepReminder(entry: Pending, target: Target, now: number) {
  entry.alerts = [
    ...(entry.alerts ?? []).filter((c) => !sameContact(c, target)),
    { ...target, decision: '照旧', confirmedAt: now, quote: entry.turn.text },
  ]
}

// 本人确认列出的原话都不改变这一项提醒。不结清任何一句对话。
export async function confirmReminderAcrossMessages(
  store: Store,
  owner: string,
  form: ReminderConfirmation,
  now: number,
) {
  const edition = await read(store, owner, now)
  const selected = describe(edition, now).blockedReminders.find((r) =>
    isDeepStrictEqual(r.keep, form),
  )?.keep
  if (!selected) return false
  const { book, revision } = edition
  const ids = new Set(selected.messages.map((m) => m.id))
  for (const entry of book.inbox)
    if (ids.has(entry.turn.id)) keepReminder(entry, selected.target, now)
  schedule(book, now, true)
  return store.save(owner, revision, book)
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
  outcome: Receipt['outcome'] = { kind: 'none', reply: '' },
) {
  completeTurn(book, 0, {
    turn: entry.turn,
    at: entry.at,
    version: entry.version,
    ...(entry.requests !== undefined && { requests: entry.requests }),
    ...(entry.recovery && { recovery: entry.recovery }),
    ...(entry.superseded && { superseded: entry.superseded }),
    ...extra,
    reply,
    outcome,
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
  const reply = [
    ...(entry.superseded?.length ? ['已保留你后来选定的提醒设置。'] : []),
    ...commitContacts(book, entry.turn, now, alerts),
  ].join('\n')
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
    keepReminder(entry, selected.target, now)
  } else if (selected.kind === 'confirmStatement') {
    const { matterId, outcome, stop } = selected
    const alerts =
      entry.alerts?.filter(
        (a) => a.confirmedAt !== undefined && !entry.superseded?.some((t) => sameContact(t, a)),
      ) ?? []
    const changes: ContactReview[] = stop ? [{ ...stop, decision: '停止', confirmedAt: now }] : []
    const reply = [
      applyConfirmed(book, entry, now, outcome, matterId),
      ...commitContacts(book, entry.turn, now, changes),
      (alerts.length || entry.superseded?.length) && '已保留你后来选定的提醒设置。',
    ]
      .filter(Boolean)
      .join('\n')
    finish(book, entry, now, reply, { matterId, alerts: [...alerts, ...changes] }, outcome)
  } else {
    const { matterId, grant, confirmation, title } = selected
    const controls = [
      { matterId, grant, confirmation, title, action: '停止准备' as const, quote: entry.turn.text },
    ]
    const reply = applyControls(book, entry, controls, now)
    finish(book, entry, now, reply, { matterId, controls })
  }
  schedule(book, now, true)
  return store.save(owner, revision, book)
}
