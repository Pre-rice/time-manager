import { z } from 'zod'
import type { ReturnBasis } from './projectReturn'
import { createBusinessTimeZone } from '@tm/shared'
import { conflicts, riskKeys, type Conflict } from './conflicts'
import {
  invitationKey,
  invitationCondition,
  noticeKey,
  previousNotice,
  restriction,
  type Limit,
  invitationAction,
  invitationText,
  opportunity,
  type Invitation,
  type Discussion,
  type Wait,
} from './commitments'
import {
  assess,
  freeTime,
  remainingWork,
  type Calendar,
  type Matter,
  type Period,
} from './availability'
import { assigned, noticeAction, quote, type Watch } from './agreements'
import {
  describeSubmission,
  describeAlert,
  submissionContactAt,
  submissionMismatch,
  type AlertEvidence,
  type Mismatch,
} from './submission'
import { checkInText, verifiedTopic, type CheckIn } from './checkIn'
import type { PendingTiming } from './references'
import { currentTiming, type Timing } from './timing'
import { checkInitiative, initiativeRules, type Initiative } from './initiative'
import type { Target } from './submissionContact'
import {
  planSignal,
  signalText,
  type SignalAction,
  type SignalRule,
  type Signal,
} from './attribution'

// 版本由事实提供方递增，包括授权、偏好及日历的改变。模型无权写入。
export type Snapshot = Calendar & {
  signalRule?: SignalRule
  signals?: Signal[]
  owner: string
  version: number
  cadence: number
  lead: number
  // 仅限本人已明确约定按剩余空档提醒。仅有提前量或偏好文字不足以启用。
  startWarning?: { original: string; timeZone: string; onConflict?: boolean }
  quietUntil?: number
  awaiting?: string[]
  awaitingSubmissions?: string[]
  reminderQuestions?: {
    matterId: string
    turn: string
    title: string
    revision: number | string
    until?: number
    concern?: '可能已交' | '整体静默'
  }[]
  stoppedSubmissions?: ({ matterId: string; until?: number } & (
    { turn: string; morning?: never } | { turn?: never; chosenAt: number; morning?: string }
  ))[]
  wishes: string[]
  initiative?: Initiative[]
  invitations?: Invitation[]
  timings?: Timing[]
  pendingTimings?: PendingTiming[]
  discussion?: Discussion
  limits?: Limit[]
  // 本人已同意将未转达的普通通知并入这一次简报。窗口由调用方按本人的约定给出。
  roundup?: Period
  watches?: Watch[]
  followUps: { id: string; matterId: string; at: number; warnBeforeLostStart?: boolean }[]
  checkIns?: CheckIn[]
  grants: {
    preparationOnly?: true
    id: string
    matterId: string
    sources: string[]
    until: number
    reads: number
  }[]
}

export const proposal = z.discriminatedUnion('kind', [
  noticeAction,
  invitationAction,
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
// 明确约好的询问和排不下的证据由回顾产生，模型不能在提议中自行拼装。
export type Action =
  | Exclude<Proposal, { kind: 'quiet' }>
  | { kind: 'checkIn'; id: string; matterId: string }
  | { kind: 'submission'; matterId: string; key: string }
  | { kind: 'share'; matterId: string; grant: string; confirmation?: string; text: string }
  | { kind: 'progress'; matters: string[]; text: string; mismatch?: Mismatch }
  | Conflict
  | SignalAction
export type Part = Exclude<Action, { kind: 'read' }>
type InvitationBasis = {
  kind: 'invitation'
  resumption?: ReturnBasis
  channel: 'conversation' | 'first' | 'optional'
  freeUntil?: number
  step: string
  minutes: number
  start: number
  acceptedAt?: number
  timing?: Pick<Timing, 'turn' | 'range' | 'firstQuote'>
  condition?: string
  rule?: Initiative
}
export type Contact = {
  at: number
  text: string
  morning?: { day: string; rule: number; expires: number }
  // 同一次后台返回共用编号。历史存档缺少编号时不能按时间推断。
  batch?: string
  deliveryBasis?: string
  basis?: { kind: 'submission'; target: Target } | InvitationBasis
  invitation?: string
  checkIn?: string
  checkInTopic?: CheckIn['topic']
  checkInEnd?: number
  alert?: string
  reminded?: boolean
  alertEvidence?: AlertEvidence
  rescheduled?: true
  share?: { grant: string; confirmation?: string }
  signal?: { key: string; conversation: string; phase: SignalAction['phase'] }
  startBy?: number
  progress?: true
  mismatch?: string
  risks?: string[]
  notice?: {
    source: string
    id: string
    revision: number
    personal: boolean
    evidence: 'source' | 'model' | 'unassessed'
  }
  subjects: { id: string; due: number | null; followUp?: string }[]
}
export type Reading = {
  at: number
  grant: string
  matterId: string
  source: string
  material: string | null
  purpose?: 'identity' | 'preparation'
}

export type State = {
  owner: string
  version: number
  next: number
  reason: string
  contacts: Contact[]
  readings: Reading[]
  findings?: { key: string; audience?: string; duty: z.infer<typeof noticeAction>['duty'] }[]
  waiting?: Wait[]
  invitationAttempts?: { at: number; end: number; options: { basis: string; calendar: string }[] }[]
  lastInvitationAttempt?: string
  pending: {
    action: Action
    rest?: Part[]
    expires: number
    resume?: boolean
    scheduled?: 'invite' | 'start' | 'relay' | 'roundup' | 'checkIn' | 'submission' | 'signal'
    roundup?: string[]
    exchange?: string
  } | null
}

export function check(state: State, facts: Snapshot, now: number) {
  if (state.owner !== facts.owner || facts.version < state.version)
    throw new Error('账号不符或快照已过时')
  checkInitiative(facts.initiative, now)
  if (
    !Number.isSafeInteger(facts.version) ||
    facts.version < 0 ||
    !Number.isSafeInteger(facts.cadence) ||
    facts.cadence < 1 ||
    !Number.isSafeInteger(facts.lead) ||
    facts.lead < 0
  )
    throw new Error('版本或时间设置无效')
  if (
    facts.startWarning &&
    (!facts.startWarning.original.trim() || !facts.startWarning.timeZone.trim())
  )
    throw new Error('排期提醒缺少依据或时区')
  const window = facts.roundup
  if (
    window &&
    (!Number.isSafeInteger(window.start) ||
      !Number.isSafeInteger(window.end) ||
      window.start >= window.end)
  )
    throw new Error('简报时间无效')
  const seen = new Set<string>()
  const questions = new Set<string>()
  const targets = new Set<string>()
  for (const q of facts.checkIns ?? []) {
    if (
      !q.id.trim() ||
      !q.original.trim() ||
      !verifiedTopic(q) ||
      !q.matterId.trim() ||
      questions.has(q.id) ||
      targets.has(q.matterId) ||
      !Number.isSafeInteger(q.start) ||
      !Number.isSafeInteger(q.end) ||
      q.start >= q.end
    )
      throw new Error('无效或重复的询问约定')
    questions.add(q.id)
    targets.add(q.matterId)
  }
  for (const i of facts.invitations ?? []) {
    if (
      !i.id.trim() ||
      !i.matterId.trim() ||
      !i.original.trim() ||
      !i.step.trim() ||
      (i.progressReview !== undefined &&
        (!i.acceptance || i.completed || i.when !== 'free' || !i.progressReview.trim())) ||
      (i.completed &&
        (!i.acceptance ||
          !Number.isSafeInteger(i.completed.at) ||
          i.completed.at < i.acceptance.at ||
          i.completed.at >= i.until ||
          !Number.isSafeInteger(i.completed.through) ||
          i.completed.through < 0)) ||
      !i.timeZone.trim() ||
      (i.after &&
        (!i.after.matterId.trim() ||
          i.after.matterId === i.matterId ||
          !['deadline', 'completion'].includes(i.after.event))) ||
      (i.when !== 'conversation' && i.when !== 'free') ||
      !Number.isSafeInteger(i.minutes) ||
      i.minutes <= 0 ||
      !Number.isSafeInteger(i.until) ||
      seen.has(i.matterId) ||
      !facts.matters.some((m) => m.id === i.matterId && m.due === null)
    )
      throw new Error('无效或重复的目标邀请')
    seen.add(i.matterId)
  }
  for (const { matterId, notice, timeZone, roster, rule } of facts.watches ?? []) {
    if (rule.informational && (rule.mode !== 'updates' || rule.relay))
      throw new Error('普通通知的联系范围与约定冲突')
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

export function followUp(facts: Snapshot, id: string) {
  return facts.followUps.find((f) => f.matterId === id)
}

export function active(item: Matter, now: number) {
  return !item.done && (item.due === null || item.due > now)
}

// 只决定何时复查。给推理和模拟送达预留五分钟，唤醒不代表必须联系。
export const margin = 5
// 「排不开就提前告诉我」是独立许可。没有这条约定时不因试排自行提前。
export function losesStart(
  item: Matter,
  facts: Snapshot,
  now: number,
  plan: ReturnType<typeof assess>['plan'],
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

// 试排依据和给本人的解释来自同一份计算，模型建议与明确约好的提醒共用。
export function startNotice(
  facts: Snapshot,
  now: number,
  plan: ReturnType<typeof assess>['plan'],
  time: (minute: number) => string,
  separate?: ReadonlySet<string>,
) {
  if (plan.kind !== 'feasible') return
  const blocks = facts.matters.flatMap((m) =>
    active(m, now) ? (remainingWork(facts, m)?.map((b) => ({ ...b, matter: m })) ?? []) : [],
  )
  const involved = blocks.filter((b) => plan.binding.includes(b.id))
  const first = blocks.filter((b) => plan.firstOptions.includes(b.id))
  const titles = [...new Set(involved.map((b) => b.matter.title))].join('、')
  const names = [...new Set(first.map((b) => b.matter.title + '（' + b.minutes + ' 分钟）'))]
  const when = time(plan.latestStart)
  const earlier = involved.flatMap(({ matter }) => {
    const f = facts.followUps.find((f) => f.matterId === matter.id && f.at > now)
    return f &&
      ((matter.due !== null && matter.due <= f.at) || losesStart(matter, facts, now, plan))
      ? [f.at]
      : []
  })
  const moved = earlier.length
    ? `原本约好 ${time(Math.min(...earlier))} 再聊，但按目前的空档等到那时就来不及了。`
    : ''
  const detail =
    names.length > 1
      ? `到时先做${names.join('或')}都行。你想先做哪个？`
      : `到时可以先做${names[0]}。要一起看看怎么安排吗？`

  const matters = [...new Set([...involved, ...first].map((b) => b.matter.id))]
  const evidence = facts.matters
    .filter((m) => matters.includes(m.id) && !separate?.has(m.id))
    .map((m) => describeSubmission(m, time))
    .filter(Boolean)
  const partial = involved.some(({ matter }) =>
    remainingWork(facts, matter)!.some((b) => !plan.example.some((p) => p.blockId === b.id)),
  )
  const text =
    moved +
    (partial ? '以下只看还能安排的工作段。' : '') +
    (involved.length === 1 && first.length === 1 && first[0] === involved[0]
      ? `「${titles}」${first[0]!.stage === 'submission' ? '的提交步骤' : partial ? '的这一段' : ''}预计还需要连续 ${first[0]!.minutes} 分钟。按目前的空档，最晚要在 ${when} 开始。`
      : `按你估计的用时和目前的空档，想按时做完${titles}${partial ? '的这些工作段' : ''}，最晚得在 ${when} 开始第一段。${detail}`)
  return {
    kind: 'contact' as const,
    matters,
    startBy: plan.latestStart,
    text: [text, ...evidence].join('\n'),
  }
}

// 仅记录已通过核验的对象。执行时重新核验一次，渲染与去重不重复试排。
function subjects(facts: Snapshot, ids: string[]) {
  return facts.matters
    .filter((item) => ids.includes(item.id))
    .map(({ id, due }) => {
      const later = followUp(facts, id)
      return { id, due, ...(later && { followUp: later.id }) }
    })
}

function canDiscussDeadline(facts: Snapshot, id: string, now: number) {
  return (submissionContactAt(facts, id) ?? Infinity) <= now
}

// 只为主动谈论的工作计算时限。停联不释放已占用的日历，也不改变邀请前对全部工作的试排。
export function planningCapacity(facts: Snapshot, now: number, full?: ReturnType<typeof assess>) {
  const matters = facts.matters.filter((m) => canDiscussDeadline(facts, m.id, now))
  if (full && matters.length === facts.matters.length) return full
  return assess({ ...facts, matters }, now)
}

function eligible(facts: Snapshot, ids: string[], now: number, startBy?: number, conflict = false) {
  const plan = startBy === undefined ? undefined : planningCapacity(facts, now).plan
  if (
    plan &&
    (plan.kind !== 'feasible' ||
      plan.latestStart !== startBy ||
      !plan.binding.every((id) =>
        facts.matters.some((m) => ids.includes(m.id) && m.remaining?.some((b) => b.id === id)),
      ))
  )
    return false
  if (new Set(ids).size !== ids.length) return false
  return ids.every((id) => {
    const item = facts.matters.find((m) => m.id === id)
    if (!item || !active(item, now)) return false
    const later = followUp(facts, id)
    if (later && later.at > now && (item.due === null || later.at < item.due))
      return conflict
        ? later.warnBeforeLostStart === true
        : !!plan && losesStart(item, facts, now, plan)
    return true
  })
}

export function personal(action: Extract<Action, { kind: 'notice' }>) {
  return action.duty === 'personal' || action.duty === 'everyone'
}

export function relayLimit({ rule, notice }: Watch, now: number) {
  const relay = rule.relay
  if (!relay) return null
  if (relay.source !== notice.source || relay.id !== notice.id) return '不属于约定转达的通知'
  if (now >= relay.until) return '已过转达时段'
  return null
}

export function contactLimit(
  facts: Snapshot,
  ids: string[],
  now: number,
  startBy?: number,
  conflict = false,
) {
  if (facts.quietUntil !== undefined && now < facts.quietUntil) return '本人要求安静'
  if (facts.awaiting?.some((id) => ids.includes(id))) return '本人消息尚待处理'
  if (!eligible(facts, ids, now, startBy, conflict)) return '对象无效、已结束或约定稍后'
  for (const w of facts.watches ?? []) {
    if (!ids.includes(w.matterId)) continue
    const limit = relayLimit(w, now)
    if (limit) return limit
    if (restriction(facts, noticeKey(w, now), now)) return '本人暂停或收回了本次转达'
    if (w.clarification) return '约定待澄清'
    if (w.rule.mode === 'off') return '此事项已停止主动联系'
    if (w.pause && now < w.pause.until) return '此事项暂不打扰'
  }
  return null
}

// 回顾与原本要发的提交警示共用同一份证据。一次本人自报只提示一次矛盾。
export function unseenMismatch(state: State, facts: Snapshot, item: Matter) {
  const record = submissionMismatch(facts, item)
  if (record && !state.contacts.some((c) => c.mismatch === record.turn)) return record
  return
}

// 选时保留最近四项明细。仍在时限内的催交按作业单独找，不能由同一时段的改期数量决定去留。
export function recentContactPositions(contacts: Contact[], now: number) {
  const start = Math.max(0, contacts.length - 4)
  const recent = Array.from({ length: contacts.length - start }, (_, i) => start + i + 1)
  const earlier: number[] = []
  const seen = new Set<string>()
  for (let i = contacts.length - 1; i >= 0; i--) {
    const c = contacts[i]!
    if (!c.alert || c.subjects.length !== 1) continue
    const { id, due } = c.subjects[0]!
    if (seen.has(id)) continue
    seen.add(id)
    if (i < start && c.batch && c.reminded && c.at <= now && due !== null && due > now)
      earlier.push(i + 1)
  }
  return { recent, earlier }
}

export function optionalInvitation(c: Contact) {
  return c.basis?.kind === 'invitation' && c.basis.channel === 'optional'
}

export function lastProactiveInvitation(state: State) {
  return state.contacts.findLast(
    (c) =>
      c.invitation &&
      c.basis?.kind === 'invitation' &&
      (c.basis.channel === 'first' || c.basis.channel === 'optional'),
  )
}

// 同一段空档只主动提一个项目。日历可能裁掉已经过去的部分，此时沿用联系时的结束时间。
function alreadyInvited(state: State, facts: Snapshot, now: number) {
  const last = lastProactiveInvitation(state)
  if (!last || last.basis?.kind !== 'invitation') return false
  const slot = freeTime(facts, last.at)[0]
  if (slot?.start === last.at) return now < slot.end
  return (
    now < (last.basis.freeUntil ?? last.at) &&
    !facts.bookings.some((b) => b.start < now && b.end > last.at)
  )
}

export function blocked(
  state: State,
  facts: Snapshot,
  action: Action,
  now: number,
  channel: 'conversation' | 'roundup' | 'background' = 'background',
) {
  if (action.kind !== 'read') {
    const ids = 'matters' in action ? action.matters : [action.matterId]
    const limit = contactLimit(
      (action.kind === 'submission' || action.kind === 'signal') && facts.awaitingSubmissions
        ? { ...facts, awaiting: facts.awaitingSubmissions }
        : facts,
      ids,
      now,
      action.kind === 'contact' ? action.startBy : undefined,
      action.kind === 'conflict',
    )
    if (limit) return limit
    if (action.kind === 'signal') {
      const signal = facts.signals?.find((s) => s.key === action.key)
      const current = signal && planSignal(state, facts, signal, now)
      if (
        !current ||
        current.at > now ||
        current.part.phase !== action.phase ||
        current.part.matters.length !== ids.length ||
        current.part.matters.some((id, i) => id !== ids[i])
      )
        return '消息关联或联系时段已变化'
      return null
    }
    if (action.kind === 'submission') {
      const item = facts.matters.find((m) => m.id === action.matterId)
      if (item?.submission?.alert?.key !== action.key) return '提交依据或联系约定已变化'
      if ((alertAt(state, facts, item) ?? Infinity) > now) return '不在约定提醒时段或已提醒'
      return null
    }
    if (action.kind === 'checkIn') {
      const q = facts.checkIns?.find((q) => q.id === action.id && q.matterId === action.matterId)
      if (!q || now < q.start || now >= q.end) return '询问已取消或不在约定时段'
      if (q.needsTime) return '已撤回旧时间，等待新时段'
      if (q.awaiting) return '本人消息尚待处理'
      if (state.contacts.some((c) => c.checkIn === q.id)) return '已经问过'
      return null
    }
    if (action.kind === 'invite') {
      const inConversation = channel === 'conversation'
      const i = facts.invitations?.find((i) => i.id === action.id && i.matterId === action.matterId)
      if (restriction(facts, invitationKey(action), now)) return '本人暂停或收回了本次邀请'
      if (!i || i.until <= now || (!inConversation && i.when !== 'free'))
        return '缺少仍有效的邀请约定'
      const first = currentTiming(facts, i, now)?.firstQuote
      if (!inConversation && !first && i.progressReview) return '这一步可能已经做完'
      if (!inConversation && !first && initiativeRules(facts, i.matterId, now)[0]?.mode === 'quiet')
        return '本人不希望在空档主动提起项目'
      if (
        state.contacts.some(
          (c) => c.invitation === i.id && c.subjects.some((s) => s.id === i.matterId),
        )
      )
        return '已经提过这一步'
      // 补报和重新回顾可能分属两次唤醒。刚联系过就留待下次，明确约好的首个空档除外。
      if (!inConversation && state.contacts.at(-1)?.at === now && !first)
        return '刚刚联系过，暂不追加邀请'
      if (!inConversation && !first && alreadyInvited(state, facts, now))
        return '这段空档已经主动邀请过'
      if (
        (!inConversation && action.start !== now) ||
        opportunity(facts, now, assess(facts, now), i)?.start !== action.start
      )
        return '这段时间不再适合'
      return null
    }
    if (action.kind === 'notice') {
      const watch = facts.watches?.find((w) => w.matterId === action.matterId)
      if (!watch || watch.notice.revision !== action.revision) return '通知版本无效'
      const prior = previousNotice(state, watch)
      const scope = watch.rule.informational
      if (scope && channel !== 'conversation' && assigned(watch, now) !== 'personal') {
        if (channel !== 'roundup' || scope !== 'conversationOrRoundup')
          return '这条通知只在本人对话或获准的简报中转达'
      }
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
    // 只有准备流程核实过的原文才能生成转达。按委托去重，不能用一次排期联系抵账。
    if (action.kind === 'share') {
      if (
        !facts.grants.some(
          (g) =>
            g.id === action.grant &&
            g.matterId === action.matterId &&
            g.preparationOnly &&
            g.until > now,
        )
      )
        return '资料准备授权已失效'
      if (
        state.contacts.some(
          (c) =>
            c.share?.grant === action.grant &&
            c.share.confirmation === action.confirmation &&
            c.subjects.some((s) => s.id === action.matterId),
        )
      )
        return '已转达这次查阅结果'
      return null
    }
    if (facts.invitations?.some((i) => ids.includes(i.matterId))) return '请核对具体邀请'
    // 一般建议、进度追问和排期警示都可能再次带出提交时限。单独约好的询问和转达另行核对。
    if (ids.some((id) => !canDiscussDeadline(facts, id, now))) return '提交提醒已停止或暂缓'
    if (action.kind === 'progress') {
      if (action.mismatch) {
        const item = ids.length === 1 && facts.matters.find((m) => m.id === ids[0])
        const current = item && unseenMismatch(state, facts, item)
        if (
          !current ||
          current.turn !== action.mismatch.turn ||
          current.latest !== action.mismatch.latest ||
          current.checked !== action.mismatch.checked ||
          current.reported !== action.mismatch.reported ||
          current.checked > now
        )
          return '提交记录已变化'
        return null
      }
      if (
        subjects(facts, ids).every((t) =>
          state.contacts.some(
            (c) =>
              c.progress && !c.mismatch && c.subjects.some((s) => s.id === t.id && s.due === t.due),
          ),
        )
      )
        return '已经核对过进度'
      return null
    }
    if (action.kind === 'conflict') {
      if (facts.startWarning?.onConflict !== true) return '没有约定排不下时联系'
      if (
        state.contacts.some(
          (c) =>
            (c.startBy === undefined || c.startBy < now) &&
            action.keys.every((key) => c.risks?.includes(key)),
        )
      )
        return '已经提醒过这组风险'
      return null
    }
    if (
      action.startBy !== undefined &&
      facts.startWarning &&
      now < action.startBy - facts.lead - margin
    )
      return '还没到约定的提醒时机'
    const targets = subjects(facts, ids)
    if (
      targets.every((t) =>
        state.contacts.some(
          (c) =>
            !c.notice &&
            !c.alert &&
            !c.share &&
            !c.signal &&
            !c.checkIn &&
            (action.startBy === undefined || c.startBy === action.startBy) &&
            c.subjects.some((s) => s.id === t.id && s.due === t.due && s.followUp === t.followUp),
        ),
      )
    )
      return '同一截止和跟进约定已经联系'
  } else {
    const grant = facts.grants.find((g) => g.id === action.grant)
    if (
      !grant ||
      grant.preparationOnly ||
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

function lastAlert(state: State, item: Matter) {
  return state.contacts.findLast((c) => c.alert && c.subjects.some((s) => s.id === item.id))
}

function reminderAt(facts: Snapshot, item: Matter) {
  const s = item.submission
  if (!s || s.unavailable || s.submitted || s.checked === null || s.alert?.remindAt === undefined)
    return
  if (facts.progress?.some((p) => p.matterId === item.id && p.status === 'submitted')) return
  return s.alert.remindAt
}

export function alertAt(state: State, facts: Snapshot, item: Matter) {
  const allowedAt = submissionContactAt(facts, item.id)
  if (allowedAt === undefined) return
  const alert = item.submission?.alert
  if (!alert) return
  const prior = lastAlert(state, item)
  if ((alert.advice || alert.previous) && prior?.alert !== alert.key) return allowedAt
  const at = reminderAt(facts, item)
  // 改期和核对可能落在催交时段，但并未催交。旧联系缺少该字段，沿用原判断以免重发。
  if (
    at === undefined ||
    (prior?.alert === alert.key && prior.at >= at && prior.reminded !== false)
  )
    return
  return Math.max(at, allowedAt, item.submission!.checked!)
}

function renderPart(
  state: State,
  facts: Snapshot,
  action: Part,
  now: number,
  capacity?: ReturnType<typeof assess>,
): Contact {
  if (action.kind === 'signal') {
    const s = facts.signals!.find((s) => s.key === action.key)!
    return {
      at: now,
      subjects: subjects(facts, action.matters),
      signal: { key: s.key, phase: action.phase, conversation: facts.signalRule!.conversation },
      text: signalText(facts, s, action),
    }
  }
  if (action.kind === 'submission') {
    const item = facts.matters.find((m) => m.id === action.matterId)!
    const fresh = lastAlert(state, item)?.alert !== action.key
    const { checked, alert } = item.submission!
    const remind =
      checked !== null && checked <= now && (reminderAt(facts, item) ?? Infinity) <= now
    const record = unseenMismatch(state, facts, item)
    const mismatch = record && record.checked <= now ? record : undefined
    const evidence =
      checked !== null && (remind || mismatch)
        ? {
            checked,
            reopened: alert!.reopened ?? null,
            ...(mismatch && { report: mismatch.latest }),
          }
        : undefined
    return {
      at: now,
      alert: action.key,
      reminded: remind,
      ...(evidence && { alertEvidence: evidence }),
      ...(fresh && alert?.previous && { rescheduled: true }),
      subjects: subjects(facts, [item.id]),
      ...(mismatch && { mismatch: mismatch.turn }),
      text: describeAlert(item, { fresh, remind, evidence }, mismatch),
    }
  }
  if (action.kind === 'checkIn') {
    const q = facts.checkIns!.find((q) => q.id === action.id)!
    const title = facts.matters.find((m) => m.id === q.matterId)!.title
    return {
      at: now,
      checkIn: q.id,
      checkInTopic: q.topic,
      checkInEnd: q.end,
      subjects: subjects(facts, [q.matterId]),
      text: checkInText(q, title),
    }
  }
  if (action.kind === 'invite') {
    const i = facts.invitations!.find((i) => i.matterId === action.matterId && i.id === action.id)!
    const timing = currentTiming(facts, i, now)
    const channel = state.pending!.exchange
      ? 'conversation'
      : timing?.firstQuote
        ? 'first'
        : 'optional'
    const rule = channel === 'optional' && initiativeRules(facts, i.matterId, now)[0]
    const condition = invitationCondition(facts, i, now).evidence
    return {
      at: now,
      invitation: i.id,
      basis: {
        kind: 'invitation',
        channel,
        ...(channel !== 'conversation' && { freeUntil: freeTime(facts, now)[0]!.end }),
        step: i.step,
        minutes: i.minutes,
        start: action.start,
        ...(i.acceptance && { acceptedAt: i.acceptance.at }),
        ...(condition && { condition }),
        ...(timing && {
          timing: {
            turn: timing.turn,
            range: timing.range,
            ...(timing.firstQuote && { firstQuote: timing.firstQuote }),
          },
        }),
        ...(rule && { rule: { ...rule } }),
      },
      subjects: subjects(facts, [i.matterId]),
      text: invitationText(i, action.start, facts.matters.find((m) => m.id === i.matterId)!.title),
    }
  }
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
      subjects: subjects(facts, [action.matterId]),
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
  if (action.kind === 'share') {
    const { grant, confirmation, matterId, text } = action
    return {
      at: now,
      text,
      subjects: subjects(facts, [matterId]),
      share: { grant, ...(confirmation && { confirmation }) },
    }
  }
  if (action.kind === 'conflict')
    return {
      at: now,
      text: action.text,
      risks: action.keys,
      subjects: subjects(facts, action.matters),
    }
  if (action.kind === 'progress')
    return {
      at: now,
      text: action.text,
      progress: true,
      ...(action.mismatch && { mismatch: action.mismatch.turn }),
      subjects: subjects(facts, action.matters),
    }
  const plan = capacity?.plan
  return {
    at: now,
    text: action.text,
    ...(action.startBy !== undefined && { startBy: action.startBy }),
    ...(action.startBy !== undefined &&
      capacity &&
      plan?.kind === 'feasible' && {
        risks: riskKeys(capacity.jobs.filter((j) => plan.binding.includes(j.id))),
      }),
    subjects: subjects(facts, action.matters),
  }
}

// 隔离实验中所有副作用只写入快照。模拟站内记录不证明用户收到，公开资料由样例提供。
export function settle(
  state: State,
  facts: Snapshot,
  now: number,
  sources: ReadonlyMap<string, string>,
  exchangeId?: string,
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
  if (state.pending.exchange && state.pending.exchange !== exchangeId)
    return { state: updated, result: '原对话已结束，不能转成主动联系' }
  const { rest } = state.pending
  const batch = [action, ...(rest ?? [])]
  if (!state.pending.exchange && batch.filter((p) => p.kind === 'invite').length > 1)
    return { state: updated, result: '同一空档不能批量发起邀请' }
  const capacity = batch.some(
    (p) => p.kind === 'conflict' || (p.kind === 'contact' && p.startBy !== undefined),
  )
    ? planningCapacity(facts, now)
    : undefined
  let proofs: Conflict[] | undefined
  // 排期可能下一分钟就失效。分项交接时，仍有效的提交提醒必须能独立说明时限。
  const separate = new Set(batch.flatMap((p) => (p.kind === 'submission' ? [p.matterId] : [])))
  // 有 rest（包括空数组）表示已一次选完本轮内容。单选策略仍需回到剩余选项。
  const verified: Part[] = []
  for (const part of batch) {
    const channel = state.pending.exchange
      ? 'conversation'
      : part.kind === 'notice' && state.pending.roundup?.includes(part.matterId)
        ? 'roundup'
        : 'background'
    const reason = blocked(state, facts, part, now, channel)
    if (reason) {
      updated.next = now
      updated.reason = '执行前复核未通过'
      return { state: updated, result: reason }
    }
    if (
      part.kind === 'conflict' ||
      (part.kind === 'contact' &&
        part.startBy !== undefined &&
        facts.startWarning &&
        part.matters.some((id) => separate.has(id)))
    ) {
      // 执行时空档可能已经缩短。按最新试排重写选择，不照发旧文本。
      const zone = createBusinessTimeZone(facts.startWarning!.timeZone)
      const time = (t: number) => zone.format(new Date(t * 60000)).slice(0, 16)
      let current: Part | undefined
      if (part.kind === 'conflict') {
        proofs ??= conflicts(facts, capacity!, time, separate)
        current = proofs.find(
          (p) =>
            p.keys.length === part.keys.length && p.keys.every((key, n) => key === part.keys[n]),
        )
      } else {
        current = startNotice(facts, now, capacity!.plan, time, separate)
        if (current?.matters.some((id) => !part.matters.includes(id))) current = undefined
      }
      if (!current || blocked(state, facts, current, now, channel)) {
        updated.next = now
        updated.reason = part.kind === 'conflict' ? '重新核对排期冲突' : '重新核对排期提醒'
        return { state: updated, result: updated.reason }
      }
      verified.push(current)
    } else if (part.kind !== 'read') verified.push(part)
  }
  if (action.kind !== 'read') {
    const parts = verified.map((part) => renderPart(state, facts, part, now, capacity))
    updated.contacts = [...state.contacts, ...parts]
    if (!state.pending.exchange && ((!rest && action.kind === 'notice') || state.pending.resume)) {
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
