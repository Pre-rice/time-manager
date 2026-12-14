import { createHash } from 'node:crypto'
import { z } from 'zod'
import { assess, type Calendar, type Matter } from './availability'
import { assigned, noticeAction, quote, responsibility, type Watch, type Ask } from './agreements'

// 版本由事实提供方递增，包括授权、偏好及日历的改变。模型无权写入。
export type Snapshot = Calendar & {
  owner: string
  version: number
  cadence: number
  lead: number
  quietUntil?: number
  wishes: string[]
  watches?: Watch[]
  followUps: { id: string; matterId: string; at: number; warnBeforeLostStart?: boolean }[]
  grants: { id: string; matterId: string; sources: string[]; until: number; reads: number }[]
}

const proposal = z.discriminatedUnion('kind', [
  noticeAction,
  z.strictObject({ kind: z.literal('quiet'), reason: z.string().trim().min(1) }),
  z.strictObject({
    kind: z.literal('contact'),
    startBy: z.number().int().optional(),
    matters: z.array(z.string()).min(1),
    text: z.string().trim().min(1),
  }),
  z.strictObject({
    kind: z.literal('read'),
    purpose: z.literal('identity').optional(),
    grant: z.string(),
    source: z.string(),
  }),
])
type Proposal = z.infer<typeof proposal>
export type Action = Exclude<Proposal, { kind: 'quiet' }>
type Part = Exclude<Action, { kind: 'read' }>
type Contact = {
  at: number
  text: string
  notice?: {
    source: string
    id: string
    revision: number
    personal: boolean
    evidence: 'source' | 'model' | 'unassessed'
  }
  subjects: { id: string; due: number | null; followUp?: string }[]
}
type Reading = {
  at: number
  grant: string
  matterId: string
  source: string
  material: string | null
  purpose?: 'identity'
}

export type State = {
  owner: string
  version: number
  next: number
  reason: string
  contacts: Contact[]
  readings: Reading[]
  findings?: { key: string; audience?: string; duty: z.infer<typeof noticeAction>['duty'] }[]
  deferred?: { version: number; matters: string[] }
  pending: {
    action: Action
    rest?: Part[]
    expires: number
    resume?: boolean
    scheduled?: true
  } | null
}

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

function check(state: State, facts: Snapshot, now: number) {
  if (state.owner !== facts.owner || facts.version < state.version)
    throw new Error('账号不符或快照已过时')
  if (
    !Number.isSafeInteger(facts.version) ||
    facts.version < 0 ||
    !Number.isSafeInteger(facts.cadence) ||
    facts.cadence < 1 ||
    !Number.isSafeInteger(facts.lead) ||
    facts.lead < 0
  )
    throw new Error('版本或时间设置无效')
  const seen = new Set<string>()
  for (const { matterId, notice, timeZone, roster, rule } of facts.watches ?? []) {
    const relay = rule.relay
    if (
      relay &&
      (rule.mode !== 'updates' ||
        !relay.id.trim() ||
        !relay.source.trim() ||
        !Number.isSafeInteger(relay.at) ||
        !Number.isSafeInteger(relay.until) ||
        relay.at >= relay.until)
    )
      throw new Error('转达约定无效')
    if (
      seen.has(matterId) ||
      !timeZone?.trim() ||
      notice.requiredGroups?.some((id) => !id.trim()) ||
      (roster && (!Number.isSafeInteger(roster.until) || roster.groups.some((id) => !id.trim()))) ||
      !Number.isSafeInteger(notice.publishedAt) ||
      notice.publishedAt > now ||
      !notice.source.trim() ||
      !notice.id.trim() ||
      !Number.isSafeInteger(notice.revision) ||
      notice.revision < 0 ||
      !notice.text.trim()
    )
      throw new Error('重复的事项约定或无效通知')
    seen.add(matterId)
  }
}

function followUp(facts: Snapshot, id: string) {
  return facts.followUps.find((f) => f.matterId === id)
}

function active(item: Matter, now: number) {
  return !item.done && (item.due === null || item.due > now)
}

// 只决定何时复查。给推理和模拟送达预留五分钟，唤醒不代表必须联系。
export const margin = 5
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

// 「排不开就提前告诉我」是独立许可。没有这条约定时不因试排自行提前。
export function losesStart(
  item: Matter,
  facts: Snapshot,
  now: number,
  plan: Context['capacity']['plan'],
) {
  const later = followUp(facts, item.id)
  return !!(
    later?.warnBeforeLostStart &&
    later.at > now &&
    plan.kind === 'feasible' &&
    item.remaining?.some((b) => plan.binding.includes(b.id)) &&
    plan.latestStart < later.at &&
    plan.latestStart - facts.lead - margin <= now
  )
}

function subjects(facts: Snapshot, ids: string[], now: number, startBy?: number) {
  const plan = startBy === undefined ? undefined : assess(facts, now).plan
  if (
    plan &&
    (plan.kind !== 'feasible' ||
      plan.latestStart !== startBy ||
      !plan.binding.every((id) =>
        facts.matters.some((m) => ids.includes(m.id) && m.remaining?.some((b) => b.id === id)),
      ))
  )
    return []
  return facts.matters.flatMap((item) => {
    const { id, due } = item
    if (!active(item, now) || !ids.includes(id)) return []
    const later = followUp(facts, id)
    if (later && later.at > now && (due === null || later.at < due)) {
      if (!plan || !losesStart(item, facts, now, plan)) return []
    }
    return [{ id, due, ...(later && { followUp: later.id }) }]
  })
}

function personal(action: Extract<Action, { kind: 'notice' }>) {
  return action.duty === 'personal' || action.duty === 'everyone'
}

function previousNotice(state: State, watch: Watch) {
  return state.contacts.findLast(
    (c) =>
      c.notice?.source === watch.notice.source &&
      c.notice.id === watch.notice.id &&
      c.subjects.some((s) => s.id === watch.matterId),
  )?.notice
}

function relayLimit({ rule, notice }: Watch, now: number) {
  const relay = rule.relay
  if (!relay) return null
  if (relay.source !== notice.source || relay.id !== notice.id) return '不属于约定转达的通知'
  if (now >= relay.until) return '已过转达时段'
  return null
}

function contactLimit(facts: Snapshot, ids: string[], now: number, startBy?: number) {
  if (facts.quietUntil !== undefined && now < facts.quietUntil) return '本人要求安静'
  if (subjects(facts, ids, now, startBy).length !== ids.length) return '对象无效、已结束或约定稍后'
  for (const w of facts.watches ?? []) {
    if (!ids.includes(w.matterId)) continue
    const limit = relayLimit(w, now)
    if (limit) return limit
    if (w.clarification) return '约定待澄清'
    if (w.rule.mode === 'off') return '此事项已停止主动联系'
    if (w.pause && now < w.pause.until) return '此事项暂不打扰'
  }
  return null
}

export function blocked(state: State, facts: Snapshot, action: Action, now: number) {
  if (action.kind !== 'read') {
    const ids = action.kind === 'contact' ? action.matters : [action.matterId]
    const limit = contactLimit(
      facts,
      ids,
      now,
      action.kind === 'contact' ? action.startBy : undefined,
    )
    if (limit) return limit
    if (action.kind === 'notice') {
      const watch = facts.watches?.find((w) => w.matterId === action.matterId)
      if (!watch || watch.notice.revision !== action.revision) return '通知版本无效'
      const prior = previousNotice(state, watch)
      if (prior && prior.revision > action.revision) return '通知版本过时'
      // 已经告诉本人要行动，后来换人或取消，旧提醒也需要纠正。失去依据不代表取消。
      const correction = prior?.personal && (action.duty === 'others' || action.duty === 'none')
      if (watch.rule.mode === 'personal' && !personal(action) && !correction)
        return '缺少本人必须行动的依据'
      if (
        prior?.revision === action.revision &&
        !correction &&
        (prior.personal || !personal(action))
      )
        return '相同通知和责任已经联系'
      return null
    }
    if (facts.watches?.some((w) => ids.includes(w.matterId))) return '此事项需先判断本人责任'
    const targets = subjects(facts, ids, now, action.startBy)
    if (
      targets.every((t) =>
        state.contacts.some(
          (c) =>
            !c.notice &&
            c.subjects.some((s) => s.id === t.id && s.due === t.due && s.followUp === t.followUp),
        ),
      )
    )
      return '同一截止和跟进约定已经联系'
  } else {
    const grant = facts.grants.find((g) => g.id === action.grant)
    if (
      !grant ||
      grant.until <= now ||
      !grant.sources.includes(action.source) ||
      !facts.matters.some((m) => m.id === grant.matterId && active(m, now))
    )
      return '缺少有效的查证授权'
    const watch = facts.watches?.find((w) => w.lookup?.grant === grant.id)
    if (action.purpose === 'identity') {
      if (
        !watch ||
        watch.matterId !== grant.matterId ||
        watch.lookup?.source !== action.source ||
        watch.rule.mode !== 'personal' ||
        contactLimit(facts, [watch.matterId], now)
      )
        return '查证身份的约定无效'
    } else if (watch) return '身份查证授权不能用于一般查阅'
    const used = state.readings.filter((f) => f.grant === grant.id)
    if (!Number.isSafeInteger(grant.reads) || used.length >= grant.reads) return '读取预算耗尽'
    if (used.some((f) => f.source === action.source)) return '已查过这个来源'
  }
  return null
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

function renderPart(state: State, facts: Snapshot, action: Part, now: number): Contact {
  if (action.kind === 'notice') {
    const watch = facts.watches!.find((w) => w.matterId === action.matterId)!
    const { source, id, revision } = watch.notice
    const prior = previousNotice(state, watch)
    const verified = assigned(watch, now) === action.duty
    let lead = ''
    if (personal(action)) lead = verified ? '这次有你的任务。' : '这条要求可能和你有关。'
    else if (action.duty === 'unknown') lead = '还不确定这条要求是否涉及你。'
    else if (prior?.personal)
      lead = verified
        ? '更正一下，上次提醒你的任务现在不用你做了。'
        : '更正一下，上次提醒你的要求可能已不适用，请核对最新分工。'
    return {
      at: now,
      subjects: subjects(facts, [action.matterId], now),
      notice: {
        source,
        id,
        revision,
        personal: personal(action),
        evidence: verified ? 'source' : state.pending?.scheduled ? 'unassessed' : 'model',
      },
      text: lead + quote(watch, now),
    }
  }
  return {
    at: now,
    text: action.text,
    subjects: subjects(facts, action.matters, now, action.startBy),
  }
}

// 隔离实验中所有副作用只写入快照。模拟站内记录不证明用户收到，公开资料由样例提供。
export function settle(
  state: State,
  facts: Snapshot,
  now: number,
  sources: ReadonlyMap<string, string>,
) {
  check(state, facts, now)
  if (!state.pending) return { state, result: '无待执行动作' }
  const { action, expires } = state.pending
  const updated = { ...state, pending: null, version: facts.version }
  if (state.version !== facts.version || now >= expires) {
    updated.next = now
    updated.reason = '旧提议失效'
    return { state: updated, result: '依据已变，重新判断' }
  }
  const { rest } = state.pending
  for (const part of [action, ...(rest ?? [])]) {
    const reason = blocked(state, facts, part, now)
    if (reason) {
      updated.next = now
      updated.reason = '执行前复核未通过'
      return { state: updated, result: reason }
    }
  }
  if (action.kind !== 'read') {
    const parts = [action, ...(rest ?? [])].map((part) => renderPart(state, facts, part, now))
    updated.contacts = [...state.contacts, ...parts]
    if (!rest && (action.kind === 'notice' || state.pending.resume)) {
      updated.next = now
      updated.reason = '继续回顾其余事项'
    }
    return {
      state: updated,
      result: '模拟站内记录',
      message: parts.map((p) => p.text).join('\n\n'),
    }
  }
  // 尝试本身消耗授权预算。失败也留下证据，不能靠反复失败无限重试。
  const material = sources.get(action.source)?.trim() || null
  const grant = facts.grants.find((g) => g.id === action.grant)!
  const reading = {
    at: now,
    grant: grant.id,
    matterId: grant.matterId,
    source: action.source,
    material,
    ...(action.purpose && { purpose: action.purpose }),
  }
  updated.readings = [...state.readings, reading]
  updated.next = now
  updated.reason = '读取结果返回'
  return { state: updated, result: material ? '模拟查证完成，带回材料' : '模拟读取失败，缺少材料' }
}
