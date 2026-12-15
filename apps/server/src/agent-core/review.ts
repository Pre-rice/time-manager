import { createHash } from 'node:crypto'
import { z } from 'zod'
import { assess } from './availability'
import {
  invitationKey,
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
  proposal,
  relayLimit,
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

function nextReview(state: State, { now, facts, capacity }: Context) {
  let wake = { next: now + facts.cadence, reason: '定期回顾' }
  function consider(next: number, reason: string) {
    if (next > now && next <= wake.next) wake = { next, reason }
  }
  for (const limit of facts.limits ?? [])
    if (limit.until !== null) consider(limit.until, '单次暂停结束')
  if (facts.roundup) consider(facts.roundup.start, '约定简报')
  for (const q of facts.checkIns ?? []) consider(q.start, '约定询问')
  for (const i of facts.invitations ?? []) {
    if (
      i.when !== 'free' ||
      restriction(facts, invitationKey(i), now) ||
      state.contacts.some(
        (c) => c.invitation === i.id && c.subjects.some((s) => s.id === i.matterId),
      ) ||
      !facts.matters.some((m) => m.id === i.matterId && active(m, now))
    )
      continue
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
  for (const item of facts.matters) {
    if (!active(item, now)) continue
    const later = followUp(facts, item.id)
    if (later) consider(later.at, '约定跟进')
    if (item.due !== null) consider(item.due, '事项到期')
  }
  const plan = capacity.plan
  if (plan.kind === 'feasible') {
    consider(plan.latestStart - facts.lead - margin, '达到提前量')
    consider(plan.latestStart + 1, '可行起点已过')
  }
  return wake
}

// 到点仍欠本人的原文转达不依赖模型。只采用来源能证明的分工，缺失时保留疑点。
// 按补发窗口结束的先后处理。每次执行后都重新核对其余事项。
function dueRelay(state: State, facts: Snapshot, now: number) {
  let first: Extract<Action, { kind: 'notice' }> | undefined
  let end = Infinity
  for (const watch of facts.watches ?? []) {
    const relay = watch.rule.relay
    if (
      !relay ||
      relay.at > now ||
      relay.until >= end ||
      (previousNotice(state, watch)?.revision ?? -1) >= watch.notice.revision
    )
      continue
    const action = {
      kind: 'notice',
      matterId: watch.matterId,
      revision: watch.notice.revision,
      duty: assigned(watch, now) ?? 'unknown',
    } as const
    if (blocked(state, facts, action, now)) continue
    first = action
    end = relay.until
  }
  return first && { action: first, until: end }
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

// 简报窗口内只收取用户已经要求转达的普通原文。未知责任、临时安静和单独定时约定另行处理。
function roundup(state: State, facts: Snapshot, now: number) {
  const window = facts.roundup
  if (!window || now < window.start || now >= window.end) return
  const parts: Part[] = []
  for (const w of facts.watches ?? []) {
    if (w.rule.mode !== 'updates' || w.rule.relay) continue
    const duty = assigned(w, now)
    if (duty !== 'others' && duty !== 'none') continue
    const action = {
      kind: 'notice',
      matterId: w.matterId,
      revision: w.notice.revision,
      duty,
    } as const
    if (!blocked(state, facts, action, now, 'roundup')) parts.push(action)
  }
  const [action, ...rest] = parts
  if (action) return { action, rest, until: window.end }
  return undefined
}

function includeInvitations(state: State, context: Context, actions: Action[]) {
  const { facts, now, capacity, exchange } = context
  for (const i of facts.invitations ?? []) {
    if (!exchange && i.when !== 'free') continue
    const slot = opportunity(facts, now, capacity, i)
    if (!slot) continue
    const action = { kind: 'invite', matterId: i.matterId, id: i.id, start: slot.start } as const
    if (blocked(state, facts, action, now, exchange ? 'conversation' : 'background')) continue
    const title = facts.matters.find((m) => m.id === i.matterId)!.title
    actions.push(action)
    context.offers.push({
      matterId: i.matterId,
      agreement: i.original,
      description: invitationText(i, slot.start, title),
    })
  }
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
    const offer = offers.find(
      (o) => o.kind !== 'read' && o.kind !== 'contact' && o.matterId === matterId,
    )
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

// 定时询问与普通回顾复用同一套时段、限制和执行复核，不需要开放任何读取工具。
export function dueCheckIn(state: State, facts: Snapshot, now: number) {
  const due = (facts.checkIns ?? []).toSorted((a, b) => a.end - b.end)
  const parts: Part[] = []
  let expires = Infinity
  for (const q of due) {
    const action = { kind: 'checkIn', id: q.id, matterId: q.matterId } as const
    if (blocked(state, facts, action, now)) continue
    parts.push(action)
    expires = Math.min(expires, q.end)
  }
  // 合并同一轮到点的询问，每个问题仍独立复核、记账和接受引用。
  const [action, ...rest] = parts
  if (action) return { action, rest, scheduled: 'checkIn' as const, resume: true, expires }
  return undefined
}

export async function review(
  state: State,
  current: Snapshot,
  now: number,
  decide: Decide,
  ask?: Ask,
  exchange?: Exchange,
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
  const updated: State = { ...state, version: facts.version, ...nextReview(state, context) }
  if (exchange) {
    // 插入对话不消费、不顺延原本的后台检查。若事实改变，另行唤醒。
    updated.next = state.version !== facts.version ? now : state.next
    updated.reason = state.version !== facts.version ? '事实变化' : state.reason
  }
  const relay = !exchange && (dueRelay(state, facts, now) ?? roundup(state, facts, now))
  if (!exchange && !relay) {
    const pending = dueCheckIn(state, facts, now)
    if (pending) {
      updated.pending = { ...pending, expires: Math.min(updated.next, pending.expires) }
      return {
        context,
        output: pending.action,
        checks: undefined,
        state: updated,
        result: '约定询问待执行',
      }
    }
  }
  if (relay) {
    updated.pending = {
      action: relay.action,
      ...('rest' in relay && { rest: relay.rest, resume: true }),
      expires: Math.min(updated.next, relay.until),
      scheduled: 'rest' in relay ? 'roundup' : 'relay',
    }
    return {
      context,
      output: relay.action,
      checks: undefined,
      state: updated,
      result: '约定转达待执行',
    }
  }
  const inspection = await inspectNotices(state, context, ask)
  updated.findings = inspection.findings
  includeInvitations(state, context, inspection.actions)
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
  // 名单只用于核对本人分工，不作为其他提议的通用资料。
  const ordinary = async () => {
    const input = structuredClone(context)
    input.readings = input.readings.filter((r) => !r.purpose)
    input.facts.grants = input.facts.grants.filter(
      (g) => !facts.watches?.some((w) => w.lookup?.grant === g.id),
    )
    delete input.facts.watches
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
