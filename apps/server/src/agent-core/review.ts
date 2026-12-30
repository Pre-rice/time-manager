import { createBusinessTimeZone } from '@tm/shared'
import { createHash } from 'node:crypto'
import { planSignal } from './attribution'
import { z } from 'zod'
import { assess, remainingWork } from './availability'
import { conflicts } from './conflicts'
import { currentTiming } from './timing'
import { initiativeRules } from './initiative'
import { submissionContactAt } from './submission'
import {
  invitationKey,
  invitationCondition,
  invitationText,
  noticeKey,
  previousNotice,
  outstanding,
  opportunity,
  restriction,
  type Exchange,
  type Wait,
} from './commitments'
import { assigned, quote, responsibility, type Watch, type Ask } from './agreements'
import {
  active,
  blocked,
  check,
  contactLimit,
  followUp,
  margin,
  personal,
  planningCapacity,
  proposal,
  recentContactPositions,
  relayLimit,
  startNotice,
  type Action,
  type Contact,
  type Part,
  type Reading,
  type Snapshot,
  type State,
} from './actions'

export { settle, margin, type Snapshot, type State, type Action } from './actions'

// 提议方只获得可选择的内容。名单、授权标识和实际动作保留在回顾内部。
export type Offer = {
  invitation?: {
    freeMinutes: number
    until: number
    nextSlot: number | undefined
    minutesToLatestStart: number | undefined
    evidence: string | undefined
  }
  matterId: string
  description: string
  agreement: string
  by?: number
  wait?: Wait
}
const selection = z.strictObject({
  kind: z.literal('offer'),
  index: z.number().int().nonnegative(),
})

const message = z.strictObject({
  kind: z.literal('message'),
  parts: z.array(z.unknown()),
  reason: z.string().trim().min(1),
})

export type Context = {
  exchange?: Exchange
  offers: Offer[]
  watched: string[]
  now: number
  reason: string
  facts: Snapshot
  capacity: ReturnType<typeof assess>
  contacts: Contact[]
  readings: Reading[]
}
export type OverviewDecision = (
  context: Context,
) => Promise<Extract<Part, { kind: 'contact' | 'progress' }>[] | undefined>
export type ScheduledReview = {
  currentReminder?(id: string, position: number): boolean
  repliedTo?: string
  overview?: OverviewDecision
  claimInvitations?(next: State): Promise<boolean>
}
export type Decide = (input: Context) => Promise<unknown>

export function initial(owner: string, now: number): State {
  return {
    owner,
    version: -1,
    next: now,
    reason: '首次回顾',
    contacts: [],
    readings: [],
    pending: null,
  }
}

function nextReview(
  state: State,
  { now, facts, capacity }: Context,
  plan: Context['capacity']['plan'],
) {
  let wake = { next: now + facts.cadence, reason: '定期回顾' }
  function consider(next: number, reason: string) {
    if (next > now && next <= wake.next) wake = { next, reason }
  }
  for (const limit of facts.limits ?? [])
    if (limit.until !== null) consider(limit.until, '单次暂停结束')
  for (const s of facts.stoppedSubmissions ?? [])
    if (s.until !== undefined) consider(s.until, '提交提醒暂停结束')
  if (facts.roundup) consider(facts.roundup.start, '约定简报')
  for (const q of facts.checkIns ?? [])
    if (!q.awaiting && !q.needsTime) consider(q.start, '约定询问')
  for (const i of facts.invitations ?? []) {
    if (
      i.completed ||
      i.when !== 'free' ||
      restriction(facts, invitationKey(i), now) ||
      state.contacts.some(
        (c) => c.invitation === i.id && c.subjects.some((s) => s.id === i.matterId),
      ) ||
      !facts.matters.some((m) => m.id === i.matterId && active(m, now))
    )
      continue
    for (const p of facts.pendingTimings ?? [])
      for (const o of p.options)
        if (o.id === i.id && o.goal === i.matterId && o.until < i.until)
          consider(o.until, '待澄清的时机条件到期')
    const timing = currentTiming(facts, i, now)
    if (timing?.until !== undefined && timing.until < i.until)
      consider(timing.until, '今天的例外结束')
    if (!timing?.firstQuote) {
      if (i.progressReview) continue
      const preference = initiativeRules(facts, i.matterId, now)[0]
      if (preference?.until != null && preference.until < i.until)
        consider(preference.until, '主动邀请偏好到期')
      if (preference?.mode === 'quiet') continue
    }
    const condition = invitationCondition(facts, i, now)
    if (!condition.ready) {
      if ('next' in condition && condition.next !== undefined && condition.next < i.until)
        consider(condition.next, '邀请约定的截止时间')
      continue
    }
    const slot = opportunity(facts, now, capacity, i, true)
    if (slot) consider(slot.start, '出现可以接续的空档')
  }
  if (facts.quietUntil !== undefined) consider(facts.quietUntil, '安静时段结束')
  for (const watch of facts.watches ?? []) {
    const relay = watch.rule.relay
    if (
      relay &&
      !relayLimit(watch, now) &&
      !watch.clarification &&
      facts.matters.some((m) => m.id === watch.matterId && active(m, now)) &&
      (previousNotice(state, watch)?.revision ?? -1) < watch.notice.revision
    )
      consider(relay.at, '约定转达')
    if (watch.pause) consider(watch.pause.until, '单项静默结束')
    if (watch.roster) consider(watch.roster.until, '分工依据到期')
  }
  for (const grant of facts.grants) consider(grant.until, '授权到期')
  for (const s of facts.signals ?? []) {
    const next = planSignal(state, facts, s, now)
    if (next) {
      consider(next.at, '待核对的提交线索')
      consider(next.until - facts.signalRule!.lead, '临近线索中的时限')
    }
  }
  for (const item of facts.matters) {
    if (!active(item, now)) continue
    const remind = item.submission?.alert?.remindAt
    if (remind !== undefined) consider(remind, '约定提交提醒')
    const later = followUp(facts, item.id)
    if (later) consider(later.at, '约定跟进')
    if (item.due !== null) consider(item.due, '事项到期')
  }
  if (plan.kind === 'feasible') {
    consider(plan.latestStart - facts.lead - margin, '达到提前量')
    consider(plan.latestStart + 1, '可行起点已过')
  }
  return wake
}

// 同一依据只判断一次。原话或角色资料不重复保存在判断记录中。
async function inspectNotices(state: State, context: Context, ask?: Ask) {
  const { facts, now, readings } = context
  const findings: NonNullable<State['findings']> = []
  const checks = []
  const actions: Action[] = []
  function offer(action: Action, watch: Watch, description: string, by?: number) {
    actions.push(action)
    context.offers.push({
      matterId: watch.matterId,
      agreement: watch.rule.original,
      description,
      ...(by !== undefined && { by }),
    })
  }
  for (const watch of facts.watches ?? []) {
    const { matterId, notice, lookup } = watch
    const limit = contactLimit(facts, [matterId], now)
    if (limit) {
      checks.push({ matterId, result: limit })
      continue
    }
    const assignment = assigned(watch, now)
    if (
      !context.exchange &&
      state.waiting?.some(
        (w) => w.key === noticeKey(watch, now) && w.reason === '等到约定转达时间',
      ) &&
      watch.rule.relay &&
      now < watch.rule.relay.at &&
      (assignment === 'others' || assignment === 'none')
    ) {
      checks.push({ matterId, result: '等到约定转达时间' })
      continue
    }
    if (!assignment && !ask) {
      checks.push({ matterId, result: '尚未启用通知语义判断' })
      continue
    }
    const reading =
      lookup &&
      readings.find(
        (r) =>
          r.purpose === 'identity' &&
          r.grant === lookup.grant &&
          r.source === lookup.source &&
          r.matterId === matterId,
      )
    const identity = watch.identity ?? reading?.material ?? undefined
    const key = createHash('sha256')
      .update(JSON.stringify([matterId, notice, watch.membership, identity]))
      .digest('hex')
    const cached = state.findings?.find((f) => f.key === key)
    const finding = assignment
      ? ({ duty: assignment, audience: undefined } as const)
      : (cached ?? (await responsibility(watch, identity, ask!)))
    if (!finding) {
      checks.push({ matterId, result: '未取得有效的责任判断' })
      continue
    }
    const { duty, audience } = finding
    if (!assignment) findings.push({ key, duty, ...(audience && { audience }) })
    if (
      !assignment &&
      !context.exchange &&
      duty === 'unknown' &&
      watch.rule.mode === 'personal' &&
      !identity &&
      lookup &&
      !reading &&
      facts.grants.some((g) => g.id === lookup.grant && g.matterId === matterId)
    ) {
      const read = {
        kind: 'read',
        purpose: 'identity',
        grant: lookup.grant,
        source: lookup.source,
      } as const
      if (!blocked(state, facts, read, now)) {
        checks.push({ matterId, duty, audience, result: '先核对身份' })
        offer(read, watch, '在本人授权内核对该事项分工')
        continue
      }
    }
    const action = { kind: 'notice', matterId, revision: notice.revision, duty } as const
    const reason = blocked(
      state,
      facts,
      action,
      now,
      context.exchange ? 'conversation' : 'background',
    )
    checks.push({
      matterId,
      duty,
      audience,
      evidence: assignment ? 'source' : 'model',
      result: reason ?? '拟联系',
    })
    if (!reason) {
      const change =
        previousNotice(state, watch)?.personal && (duty === 'others' || duty === 'none')
      const status = change
        ? '更正之前的提醒'
        : personal(action)
          ? '本人有任务'
          : duty === 'unknown'
            ? '是否涉及本人尚不清楚'
            : '仅供知悉'
      const due = facts.matters.find((m) => m.id === matterId)?.due
      offer(
        action,
        watch,
        `转达通知（${assignment ? '来源记录' : '文字推测'}，${status}）${quote(watch, now)}`,
        personal(action) && due != null ? due : undefined,
      )
    }
  }
  return { actions, checks, findings }
}

function availableInvitations(state: State, context: Context) {
  const { facts, now, capacity, exchange } = context
  const candidates = []
  for (const i of facts.invitations ?? []) {
    const timing = currentTiming(facts, i, now)
    if ((!exchange && i.when !== 'free') || timing?.firstQuote) continue
    const slot = opportunity(facts, now, capacity, i)
    if (!slot) continue
    const action = { kind: 'invite', matterId: i.matterId, id: i.id, start: slot.start } as const
    if (blocked(state, facts, action, now, exchange ? 'conversation' : 'background')) continue
    const title = facts.matters.find((m) => m.id === i.matterId)!.title
    const nextSlot = opportunity(facts, now, capacity, i, true)?.start
    const evidence = invitationCondition(facts, i, now).evidence
    const offer = {
      matterId: i.matterId,
      invitation: {
        freeMinutes: slot.freeMinutes,
        until: i.until,
        nextSlot,
        minutesToLatestStart: slot.minutesToLatestStart,
        evidence,
      },
      // 已核实的条件只传结果。把当初协商的问句再交给模型，会让它重新裁决已生效的约定。
      agreement: i.when === 'free' ? '已同意有合适空档时主动提一次' : '仅在本人来聊时提一次',
      description: invitationText(i, slot.start, title),
    }
    candidates.push({
      action,
      offer,
      terms: [
        i.id,
        i.matterId,
        title,
        i.step,
        i.minutes,
        i.until,
        i.timeZone,
        timing?.turn,
        evidence,
      ],
      // 剩余时间自然递减，比较空档结束和最晚起点。
      times: [
        slot.start + slot.freeMinutes,
        nextSlot,
        slot.minutesToLatestStart === undefined ? null : slot.end + slot.minutesToLatestStart,
      ],
    })
  }
  return candidates
}

// 判断是否需要重新考虑和提供给模型的进度，使用同一份依据。
export function invitationHistory(
  { facts, contacts, now }: Context,
  currentReminder?: ScheduledReview['currentReminder'],
) {
  const { recent: positions, earlier } = recentContactPositions(contacts, now)
  const overdue = facts.matters.flatMap((m) => {
    if (
      m.done ||
      m.due === null ||
      m.due > now ||
      !positions.some((p) => {
        const c = contacts[p - 1]!
        return (
          (c.startBy !== undefined || c.risks?.length) &&
          c.subjects.some((s) => s.id === m.id && s.due === m.due)
        )
      })
    )
      return []
    const report = facts.progress?.find((p) => p.matterId === m.id && p.at <= now)
    const changed = remainingWork(facts, m)?.some((b) => b.stage !== 'submission')
    return [
      {
        title: m.title,
        due: m.due,
        submission: !!m.submission,
        at: report?.at,
        status: report?.status,
        changed,
      },
    ]
  })
  // 只补充刚催过且仍是同一版时限的作业。本人自报不替代平台记录。
  const items = new Map(facts.matters.map((m) => [m.id, m]))
  function reminder(c: Contact, position: number) {
    const subject = c.subjects[0]
    if (!c.alert || !c.reminded || !subject || c.subjects.length !== 1) return
    if (currentReminder && !currentReminder(subject.id, position)) return
    const item = items.get(subject.id)
    if (
      !item ||
      item.done ||
      item.due === null ||
      item.due <= now ||
      item.due !== subject.due ||
      item.submission?.alert?.key !== c.alert ||
      item.submission.unavailable ||
      item.submission.submitted ||
      (submissionContactAt(facts, item.id) ?? Infinity) > now
    )
      return
    const report = facts.progress?.find((p) => p.matterId === item.id && p.at <= now)
    return { due: item.due, status: report?.status }
  }
  const entry = (position: number) => {
    const contact = contacts[position - 1]!
    return { position, contact, reminder: reminder(contact, position), omitted: [] as number[] }
  }
  // 各取最近一批里时限最早的一项。其余位置单独汇总，不能用来推断这一项的接收情况。
  const examples = new Map<string, ReturnType<typeof entry>>()
  for (const position of earlier) {
    const row = entry(position)
    if (!row.reminder) continue
    const key = row.reminder.status ?? 'unknown'
    const previous = examples.get(key)
    if (!previous) examples.set(key, row)
    else if (
      previous.contact.batch === row.contact.batch &&
      row.reminder.due < previous.reminder!.due
    ) {
      row.omitted = previous.omitted
      row.omitted.push(previous.position)
      examples.set(key, row)
    } else previous.omitted.push(position)
  }
  const extra = [...examples.values()].sort((a, b) => a.position - b.position)
  return { entries: [...extra, ...positions.map(entry)], overdue }
}

function digest(fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

// 试验上限只覆盖后台可选邀请。一次请求可能比较多个目标，按账号扣一次，分别记下展示的依据。
const invitationsPerDay = 12
function reserveInvitations(
  updated: State,
  context: Context,
  candidates: ReturnType<typeof availableInvitations>,
  { repliedTo, currentReminder }: ScheduledReview,
) {
  const { facts, capacity, now } = context
  const { entries, overdue } = invitationHistory(context, currentReminder)
  const reminders = entries.map((e) => e.reminder)
  const jobs = capacity.jobs.map((j) => [j.matterId, j.id, j.minutes, j.due])
  const latest = capacity.plan.kind === 'feasible' ? capacity.plan.latestStart : null
  const contacts = entries.map(({ contact: c, omitted }) => [
    c.at,
    c.startBy,
    c.risks,
    c.subjects.map((s) => [s.id, s.due]),
    ...(omitted.length ? [omitted.length] : []),
  ])
  // 上次主动邀请第一次有了直接回复，可以重新考虑。重复回复、接收回执和已读不触发追问。
  // 本人没自报时，平台确认提交也会使原催交失效。同一状态重复自报不重问。
  const hasReminder = reminders.some(Boolean)
  const shared = digest([
    facts.wishes,
    jobs,
    contacts,
    overdue,
    ...(repliedTo ? [repliedTo] : []),
    ...(hasReminder ? [reminders] : []),
  ])
  const attempts = updated.invitationAttempts ?? []
  if (updated.lastInvitationAttempt) {
    // 旧记录只有整批摘要，首次换用逐项记录时再移除。
    const all = candidates.map(({ terms, times }) => [...terms, ...times])
    if (
      !repliedTo &&
      !hasReminder &&
      digest([all, facts.wishes, jobs, latest, contacts, overdue]) === updated.lastInvitationAttempt
    )
      return '相同空档已尝试判断'
    delete updated.lastInvitationAttempt
  }
  // 日历可能只返回从此刻起的空闲时间。原空档尚未结束且中间没有日程，仍算同一次机会。
  const previous = attempts
    .filter((a) => a.end > now && !facts.bookings.some((b) => b.start < now && b.end > a.at))
    .flatMap((a) => a.options)
  const options: { basis: string; calendar: string }[] = []
  const selected = candidates.filter(({ terms, times }) => {
    const basis = digest([shared, terms])
    const calendar = digest([latest, times])
    const seen = previous.filter((o) => o.basis === basis)
    if (seen.some((o) => o.calendar === calendar) || seen.length >= 2) return false
    options.push({ basis, calendar })
    return true
  })
  if (!options.length) return '本段空档无需再次判断'
  const oldest = attempts.at(-invitationsPerDay)
  if (oldest && oldest.at + 1440 > now) {
    const next = oldest.at + 1440
    if (next < updated.next) {
      updated.next = next
      updated.reason = '可选邀请额度恢复'
    }
    return '可选邀请额度已用完'
  }
  const end = now + selected[0]!.offer.invitation.freeMinutes
  updated.invitationAttempts = [...attempts, { at: now, end, options }].slice(-invitationsPerDay)
  return selected
}

// 只对实际交给模型且经有效选择留到以后的事项记账。停用、完成和换版从有效事实重新推导。
function rememberWaits(
  updated: State,
  facts: Snapshot,
  now: number,
  offers: Action[],
  seen: Set<string>,
) {
  const waiting = []
  for (const { key, matterId, wait } of outstanding(updated, facts, now)) {
    if (seen.has(matterId)) {
      if (wait) waiting.push(wait)
      continue
    }
    const offer = offers.find((o) => 'matterId' in o && o.matterId === matterId)
    if (!offer) {
      if (wait) waiting.push(wait)
      continue
    }
    const watch = facts.watches?.find((w) => w.matterId === matterId)
    const duty = watch && assigned(watch, now)
    const timed =
      watch?.rule.relay &&
      now < watch.rule.relay.at &&
      (duty === 'others' || duty === 'none') &&
      !previousNotice(updated, watch)?.personal
    waiting.push({
      key,
      since: wait?.since ?? now,
      last: now,
      reason: timed ? '等到约定转达时间' : '本轮未提及',
    } as const)
  }
  updated.waiting = waiting
}

// 一次决定整条联系。阅读需要独立授权和回查，不与联系打包。
function prepareMessage(
  state: State,
  facts: Snapshot,
  now: number,
  updated: State,
  offers: Action[],
  parts: unknown[],
  exchange?: Exchange,
) {
  const items: Part[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    const selected = selection.safeParse(part)
    const parsed = proposal.safeParse(selected.success ? offers[selected.data.index] : part)
    if (
      !parsed.success ||
      parsed.data.kind === 'quiet' ||
      parsed.data.kind === 'read' ||
      (!selected.success &&
        (exchange || parsed.data.kind === 'notice' || parsed.data.kind === 'invite'))
    )
      return '无效的消息段落'
    const action = parsed.data
    const reason = blocked(state, facts, action, now, exchange ? 'conversation' : 'background')
    if (reason) return reason
    for (const id of action.kind === 'contact' ? action.matters : [action.matterId]) {
      if (seen.has(id)) return '同一事项不能重复联系'
      seen.add(id)
    }
    items.push(action)
  }
  rememberWaits(updated, facts, now, offers, seen)
  const [action, ...rest] = items
  if (!action) return '主动静默'
  updated.pending = {
    action,
    rest,
    expires: exchange ? now + 1 : updated.next,
    ...(exchange && { exchange: exchange.id }),
  }
  return '等待执行'
}

// 所有已到点、可直接兑现的约定共用一次执行。合并不推迟任何一项，也不等待额外推理。
function scheduled(state: State, { facts, now, capacity }: Context, next: number) {
  const due: {
    part: Part
    until: number
    source: 'start' | 'relay' | 'checkIn' | 'roundup' | 'submission' | 'signal'
  }[] = []
  const rule = facts.startWarning
  const plan = capacity.plan
  if (rule?.onConflict) {
    const zone = createBusinessTimeZone(rule.timeZone)
    for (const part of conflicts(facts, capacity, (t) =>
      zone.format(new Date(t * 60000)).slice(0, 16),
    )) {
      if (!blocked(state, facts, part, now)) {
        const until = Math.min(
          ...part.matters.map((id) => facts.matters.find((m) => m.id === id)!.due!),
        )
        due.push({ part, until, source: 'start' })
      }
    }
  }
  if (rule && plan.kind === 'feasible' && now >= plan.latestStart - facts.lead - margin) {
    const zone = createBusinessTimeZone(rule.timeZone)
    const part = startNotice(facts, now, plan, (t) => zone.format(new Date(t * 60000)).slice(0, 16))
    if (part && !blocked(state, facts, part, now))
      due.push({ part, until: plan.latestStart + 1, source: 'start' })
  }
  for (const m of facts.matters) {
    const alert = m.submission?.alert
    if (!alert) continue
    const part = { kind: 'submission', matterId: m.id, key: alert.key } as const
    if (!blocked(state, facts, part, now))
      due.push({ part, until: m.due ?? Infinity, source: 'submission' })
  }
  for (const q of facts.checkIns ?? []) {
    const part = { kind: 'checkIn', id: q.id, matterId: q.matterId } as const
    if (!blocked(state, facts, part, now)) due.push({ part, until: q.end, source: 'checkIn' })
  }
  for (const watch of facts.watches ?? []) {
    const { rule, notice, matterId } = watch
    if (rule.mode !== 'updates') continue
    const duty = assigned(watch, now) ?? 'unknown'
    const part = { kind: 'notice', matterId, revision: notice.revision, duty } as const
    if (rule.relay) {
      if (
        rule.relay.at <= now &&
        (previousNotice(state, watch)?.revision ?? -1) < notice.revision &&
        !blocked(state, facts, part, now)
      )
        due.push({ part, until: rule.relay.until, source: 'relay' })
    } else if (
      facts.roundup &&
      facts.roundup.start <= now &&
      now < facts.roundup.end &&
      (duty === 'others' || duty === 'none') &&
      !blocked(state, facts, part, now, 'roundup')
    )
      due.push({ part, until: facts.roundup.end, source: 'roundup' })
  }
  for (const s of facts.signals ?? []) {
    const plan = planSignal(state, facts, s, now)
    if (plan && plan.at <= now && !blocked(state, facts, plan.part, now))
      due.push({ part: plan.part, until: plan.until, source: 'signal' })
  }
  const [first, ...rest] = due.sort((a, b) => a.until - b.until)
  if (!first) {
    // 收件范围不明的邀请已从候选移除。执行前仍要核对目标和前置事项是否在等待。
    // 本人指定了首个空档时，按已保存的约定执行。紧急事项和其他到点联系优先。
    for (const i of facts.invitations ?? []) {
      if (i.when !== 'free' || !currentTiming(facts, i, now)?.firstQuote) continue
      const action = { kind: 'invite', id: i.id, matterId: i.matterId, start: now } as const
      if (!blocked(state, facts, action, now))
        return { action, rest: [], scheduled: 'invite' as const, expires: now + 1 }
    }
    return
  }
  return {
    action: first.part,
    rest: rest.map((r) => r.part),
    scheduled: first.source,
    roundup: due.flatMap(({ source, part }) =>
      source === 'roundup' && part.kind === 'notice' ? [part.matterId] : [],
    ),
    expires: Math.min(next, first.until),
  }
}

export async function review(
  state: State,
  current: Snapshot,
  now: number,
  decide: Decide,
  ask?: Ask,
  exchange?: Exchange,
  scope: 'all' | 'agreements' | ScheduledReview = 'all',
) {
  check(state, current, now)
  if (state.pending) throw new Error('先核对上一次待执行的动作')
  if (exchange && (exchange.owner !== state.owner || !exchange.text.trim() || !exchange.id.trim()))
    throw new Error('无效的本人对话')
  if (!exchange && current.version === state.version && now < state.next) return null
  const facts = structuredClone(current)
  const context: Context = {
    ...(exchange && { exchange: structuredClone(exchange) }),
    offers: [],
    watched: facts.watches?.map((w) => w.matterId) ?? [],
    now,
    reason: exchange
      ? '本人对话'
      : state.version >= 0 && state.version !== facts.version
        ? '事实变化'
        : state.reason,
    facts,
    capacity: assess(facts, now),
    contacts: state.contacts,
    readings: state.readings.filter(
      (f) =>
        facts.matters.some((m) => m.id === f.matterId && active(m, now)) &&
        facts.grants.some(
          (g) =>
            g.id === f.grant &&
            g.matterId === f.matterId &&
            g.until > now &&
            g.sources.includes(f.source),
        ),
    ),
  }
  const planning = { ...context, capacity: planningCapacity(facts, now, context.capacity) }
  const updated: State = {
    ...state,
    version: facts.version,
    ...nextReview(state, context, planning.capacity.plan),
  }
  if (exchange) {
    // 插入对话不消费、不顺延原本的后台检查。若事实改变，另行唤醒。
    updated.next = state.version !== facts.version ? now : state.next
    updated.reason = state.version !== facts.version ? '事实变化' : state.reason
  }
  const agreed = !exchange && scheduled(state, planning, updated.next)
  if (agreed) {
    // 只兑现已约事项时，本轮已一次收齐。普通回顾还需要继续看尚未判断的事情。
    updated.pending = { ...agreed, resume: scope === 'all' }
    return {
      context,
      output: agreed.action,
      checks: undefined,
      state: updated,
      result:
        agreed.scheduled === 'invite'
          ? '首个可用空档待邀请'
          : agreed.scheduled === 'checkIn'
            ? '约定询问待执行'
            : agreed.scheduled === 'start'
              ? '排期提醒待执行'
              : agreed.scheduled === 'submission'
                ? '提交风险待提醒'
                : '约定转达待执行',
    }
  }
  // 单独评估限期工作，不把未展示的邀请误记为模型选择了暂缓。
  if (typeof scope === 'object' && scope.overview) {
    const parts = await scope.overview(planning)
    if (parts) {
      const [action, ...rest] = parts
      if (action) updated.pending = { action, rest, expires: updated.next }
      return {
        context,
        output: parts,
        checks: undefined,
        state: updated,
        result: action ? '等待执行' : '主动静默',
      }
    }
  }
  const inspection =
    scope === 'all'
      ? await inspectNotices(state, context, ask)
      : { actions: [] as Action[], checks: [], findings: undefined }
  if (inspection.findings) updated.findings = inspection.findings
  let candidates = availableInvitations(state, context)
  if (typeof scope === 'object' && scope.claimInvitations && candidates.length) {
    const result = reserveInvitations(updated, context, candidates, scope)
    if (typeof result === 'string')
      return { context, output: undefined, checks: undefined, state: updated, result }
    candidates = result
    if (!(await scope.claimInvitations(updated))) return null
  }
  // 先筛选再编号，跳过的目标不能算模型选择了暂缓。
  for (const { action, offer } of candidates) {
    inspection.actions.push(action)
    context.offers.push(offer)
  }
  for (const [index, offer] of context.offers.entries()) {
    const action = inspection.actions[index]
    const key =
      action?.kind === 'invite'
        ? invitationKey(action)
        : action?.kind === 'notice'
          ? noticeKey(
              facts.watches!.find((w) => w.matterId === action.matterId)!,
              now,
            )
          : undefined
    const wait = state.waiting?.find((w) => w.key === key)
    if (wait) offer.wait = wait
  }
  // 名单与准备材料只供约定的用途，不作为其他提议的通用资料。
  const ordinary = async () => {
    // 一般提议沿用可联系事项的排期。仅判断邀请时仍须保住全部工作所需的时间。
    const input = structuredClone(scope === 'all' ? planning : context)
    input.readings = input.readings.filter((r) => !r.purpose)
    input.facts.grants = input.facts.grants.filter(
      (g) => !g.preparationOnly && !facts.watches?.some((w) => w.lookup?.grant === g.id),
    )
    delete input.facts.watches
    delete input.facts.signals
    delete input.facts.signalRule
    delete input.facts.initiative
    delete input.facts.discussion
    for (const contact of input.contacts) {
      if (
        contact.morning ||
        contact.share ||
        (contact.basis?.kind === 'invitation' && contact.basis.resumption)
      )
        contact.text = ''
      delete contact.basis
      delete contact.deliveryBasis
    }
    return decide(input)
  }
  const decision = await ordinary()
  const batch = message.safeParse(decision)
  if (batch.success) {
    const result = prepareMessage(
      state,
      facts,
      now,
      updated,
      inspection.actions,
      batch.data.parts,
      exchange,
    )
    return { context, output: decision, checks: inspection.checks, state: updated, result }
  }
  if (exchange)
    return {
      context,
      output: decision,
      checks: inspection.checks,
      state: updated,
      result: '对话只接受核准的补充内容',
    }
  const selected = selection.safeParse(decision)
  const output = selected.success ? inspection.actions[selected.data.index] : decision
  const parsed = proposal.safeParse(output)
  const trace = { context, output, checks: inspection.checks }
  if (
    !parsed.success ||
    (!selected.success &&
      (parsed.data.kind === 'notice' ||
        parsed.data.kind === 'invite' ||
        (parsed.data.kind === 'read' && parsed.data.purpose)))
  )
    return { ...trace, state: updated, result: '拒绝未知或格式错误的提议' }
  const action = parsed.data
  if (action.kind === 'quiet') return { ...trace, state: updated, result: '主动静默' }
  const reason = blocked(state, facts, action, now)
  if (reason) return { ...trace, state: updated, result: reason }
  updated.pending = {
    action,
    expires: updated.next,
    ...(action.kind === 'contact' && context.offers.length > 0 && { resume: true }),
  }
  return { ...trace, state: updated, result: '等待执行' }
}
