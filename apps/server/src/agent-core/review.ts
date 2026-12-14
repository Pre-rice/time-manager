import { createHash } from 'node:crypto'
import { z } from 'zod'
import { assess } from './availability'
import { assigned, quote, responsibility, type Watch, type Ask } from './agreements'
import {
  active,
  blocked,
  check,
  contactLimit,
  followUp,
  margin,
  personal,
  previousNotice,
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
      state.deferred?.version === facts.version &&
      state.deferred.matters.includes(matterId) &&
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
    const reason = blocked(state, facts, action, now)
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

// 一次决定整条联系。阅读需要独立授权和回查，不与联系打包。
function prepareMessage(
  state: State,
  facts: Snapshot,
  now: number,
  updated: State,
  offers: Action[],
  parts: unknown[],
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
      (parsed.data.kind === 'notice' && !selected.success)
    )
      return '无效的消息段落'
    const action = parsed.data
    const reason = blocked(state, facts, action, now)
    if (reason) return reason
    for (const id of action.kind === 'notice' ? [action.matterId] : action.matters) {
      if (seen.has(id)) return '同一事项不能重复联系'
      seen.add(id)
    }
    items.push(action)
  }
  // 仅推迟有明确转达时间、来源证实无需本人行动的未选项。换版或更正要立即重看。
  const deferred = new Set(state.deferred?.version === facts.version ? state.deferred.matters : [])
  for (const offer of offers) {
    if (offer.kind !== 'notice' || seen.has(offer.matterId)) continue
    const watch = facts.watches!.find((w) => w.matterId === offer.matterId)!
    const duty = assigned(watch, now)
    if (
      watch.rule.relay &&
      now < watch.rule.relay.at &&
      (duty === 'others' || duty === 'none') &&
      !previousNotice(state, watch)?.personal
    )
      deferred.add(offer.matterId)
  }
  updated.deferred = { version: facts.version, matters: [...deferred] }
  const [action, ...rest] = items
  if (!action) return '主动静默'
  updated.pending = { action, rest, expires: updated.next }
  return '等待执行'
}

export async function review(
  state: State,
  current: Snapshot,
  now: number,
  decide: Decide,
  ask?: Ask,
) {
  check(state, current, now)
  if (state.pending) throw new Error('先核对上一次待执行的动作')
  if (current.version === state.version && now < state.next) return null
  const facts = structuredClone(current)
  const context: Context = {
    offers: [],
    watched: facts.watches?.map((w) => w.matterId) ?? [],
    now,
    reason: state.version >= 0 && state.version !== facts.version ? '事实变化' : state.reason,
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
  const relay = dueRelay(state, facts, now)
  if (relay) {
    updated.pending = {
      action: relay.action,
      expires: Math.min(updated.next, relay.until),
      scheduled: true,
    }
    return {
      context,
      output: relay.action,
      checks: undefined,
      state: updated,
      result: '约定转达待执行',
    }
  }
  const inspection = facts.watches?.length ? await inspectNotices(state, context, ask) : null
  if (inspection) updated.findings = inspection.findings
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
      inspection?.actions ?? [],
      batch.data.parts,
    )
    return { context, output: decision, checks: inspection?.checks, state: updated, result }
  }
  const selected = selection.safeParse(decision)
  const output = selected.success ? inspection?.actions[selected.data.index] : decision
  const parsed = proposal.safeParse(output)
  const trace = { context, output, checks: inspection?.checks }
  if (
    !parsed.success ||
    (!selected.success &&
      (parsed.data.kind === 'notice' || (parsed.data.kind === 'read' && parsed.data.purpose)))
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
