import { createHash } from 'node:crypto'
import { createBusinessTimeZone } from '@tm/shared'
import { z } from 'zod'
import { assess, remainingWork, type Period } from './availability'
import { currentTiming, type Timing } from './timing'
import type { Snapshot, State } from './actions'
import { assigned, type Watch } from './agreements'

// 一个 id 对应一次明确的邀请，改口重新委托须换 id。提示一次不等于目标有了进展。
export type Invitation = {
  id: string
  matterId: string
  original: string
  step: string
  minutes: number
  until: number
  timeZone: string
  when: 'conversation' | 'free'
  after?: { matterId: string; event: 'deadline' | 'completion' }
  // 只记录本人在同一会话里为这一次邀请确认过的称呼。
  names?: { conversation: string; name: string; turn: string }[]
  acceptance?: { turn: string; text: string; at: number }
  // 只由本人确认。完成这一步既不结清目标，也不等于撤销主动联系许可。
  completed?: { at: number; through: number }
  // 指向待本人确认的原话，只暂缓这一份可选邀请。不能作为完成事实或联系偏好。
  progressReview?: string
}

// 仅由服务端持有。展示的原文和对应条件一起保留，后续回复只能整体接受或另议。
export type Discussion = {
  version: number
  shownAt: number
  terms: Invitation
}

export const invitationAction = z.strictObject({
  kind: z.literal('invite'),
  matterId: z.string(),
  id: z.string(),
  start: z.number().int(),
})

export type Exchange = { owner: string; id: string; text: string }
// 限制只指向这一次尚未兑现的约定。时间为空表示不再接续这一次。
export type Limit = { key: string; until: number | null; original: string }
export function restriction(facts: Snapshot, key: string, now: number) {
  return facts.limits?.find((l) => l.key === key && (l.until === null || l.until > now))
}
export type Wait = {
  key: string
  since: number
  last: number
  reason: '本轮未提及' | '等到约定转达时间'
}

export function previousNotice(state: State, watch: Watch) {
  return state.contacts.findLast(
    (c) =>
      c.notice?.source === watch.notice.source &&
      c.notice.id === watch.notice.id &&
      c.subjects.some((s) => s.id === watch.matterId),
  )?.notice
}

// 名单重排、增加无关分工或证明到期都不能撤销本人的改口。
export function noticeKey(w: Watch, now: number) {
  const { source, id, revision } = w.notice
  return createHash('sha256')
    .update(
      JSON.stringify([
        'notice',
        w.matterId,
        source,
        id,
        revision,
        w.rule.original,
        w.rule.relay?.at,
        assigned(w, now) === 'personal',
      ]),
    )
    .digest('hex')
}

export function invitationKey(i: Pick<Invitation, 'matterId' | 'id'>) {
  return JSON.stringify(['invite', i.matterId, i.id])
}

// 以仍有效的原始约定和逐项记录为准。等待记录只保存延后经过，不授予联系权限。
export function outstanding(state: State, facts: Snapshot, now: number) {
  if (state.owner !== facts.owner || facts.version < state.version)
    throw new Error('账号不符或快照已过时')
  const open: {
    key: string
    matterId: string
    purpose: '转达通知' | '提议下一步'
    original: string
    pausedUntil?: number
    wait?: Wait
  }[] = []
  function add(
    key: string,
    matterId: string,
    purpose: (typeof open)[number]['purpose'],
    original: string,
  ) {
    if (!facts.matters.some((m) => m.id === matterId && !m.done && (m.due === null || m.due > now)))
      return
    const limit = restriction(facts, key, now)
    if (limit?.until === null) return
    const wait = state.waiting?.find((w) => w.key === key)
    open.push({
      key,
      matterId,
      purpose,
      original,
      ...(limit && { pausedUntil: limit.until! }),
      ...(wait && { wait }),
    })
  }
  for (const w of facts.watches ?? []) {
    const { notice, rule } = w
    if (
      rule.mode !== 'updates' ||
      (rule.relay &&
        (rule.relay.id !== notice.id ||
          rule.relay.source !== notice.source ||
          now >= rule.relay.until))
    )
      continue
    const prior = previousNotice(state, w)
    if (prior && prior.revision > notice.revision) continue
    if (prior?.revision === notice.revision) {
      const duty = assigned(w, now)
      if (prior.personal ? duty !== 'others' && duty !== 'none' : duty !== 'personal') continue
    }
    add(noticeKey(w, now), w.matterId, '转达通知', rule.original)
  }
  for (const i of facts.invitations ?? []) {
    if (
      i.completed ||
      i.until <= now ||
      state.contacts.some(
        (c) => c.invitation === i.id && c.subjects.some((s) => s.id === i.matterId),
      )
    )
      continue
    add(invitationKey(i), i.matterId, '提议下一步', i.original)
  }
  return open
}

// 条件跟随同一事项的最新记录。已从待办中消失，不代表截止已过或已经完成。
export function invitationCondition(
  facts: Snapshot,
  i: Invitation,
  now: number,
): {
  ready: boolean
  blockedBy?: '待澄清' | '原邀请' | '时机偏好' | '项目进度' | '步骤完成'
  next?: number
  evidence?: string
} {
  if (i.completed) return { ready: false, blockedBy: '步骤完成' }
  // 本人自报整项已完成或已交，暂时不再提这一步。保留原约定，纠正进度后再按有效期判断。
  if (
    facts.progress?.some((p) => p.matterId === i.matterId) &&
    facts.matters.some((m) => m.id === i.matterId && m.due === null && !m.submission)
  )
    return { ready: false, blockedBy: '项目进度' }
  if (
    facts.pendingTimings?.some((p) =>
      p.options.some((o) => o.id === i.id && o.goal === i.matterId && o.until > now),
    )
  )
    return { ready: false, blockedBy: '待澄清' }
  const preference = currentTiming(facts, i, now)
  const evidence: string[] = []
  for (const [blockedBy, after] of [
    ['原邀请', i.after],
    ['时机偏好', preference?.wait],
  ] as const) {
    if (!after) continue
    const result = checkCondition(facts, after, now, i.timeZone)
    if (!result.ready) return { ...result, blockedBy }
    if (result.evidence) evidence.push(result.evidence)
  }
  return { ready: true, ...(evidence.length && { evidence: evidence.join('。') }) }
}

function checkCondition(
  facts: Snapshot,
  after: Timing['wait'] | NonNullable<Invitation['after']>,
  now: number,
  timeZone: string,
) {
  if (after.event === 'pause' || facts.awaiting?.includes(after.matterId)) return { ready: false }
  const item = facts.matters.find((m) => m.id === after.matterId)
  if (!item) return { ready: false }
  if (after.event === 'completion')
    return item.done && !item.submission?.unavailable
      ? { ready: true, evidence: '「' + item.title + '」已记为完成' }
      : { ready: false }
  if (after.event === 'reported') {
    const report = facts.progress?.find((p) => p.matterId === item.id && p.status === 'finished')
    if (
      !report ||
      report.at > now ||
      remainingWork({ ...facts, progress: [report] }, item)?.some((b) => b.stage !== 'submission')
    )
      return { ready: false }
    return { ready: true, evidence: '本人说「' + item.title + '」做完了' }
  }
  const source = item.submission
  if (source && (source.unavailable || source.checked === null || source.checked > now))
    return { ready: false }
  if (after.event === 'platform')
    return source?.submitted
      ? { ready: true, evidence: 'eLearning 记录显示「' + item.title + '」已交' }
      : { ready: false }
  // 试排会取应交与入口关闭的较早者。本人指定的截止时间只认应交。
  const due = source ? source.due : item.due
  if (due === null) return { ready: false }
  if (now < due) return { ready: false, next: due }
  const time = createBusinessTimeZone(timeZone)
    .format(new Date(due * 60000))
    .slice(0, 16)
  return { ready: true, evidence: '「' + item.title + '」已到截止时间 ' + time }
}

// 试排只用于证明可行。给下一步留出时间后，所有有截止的已知工作仍需排得下。
// 有用时或进度缺口就先不主动建议。空档不等于本人有精力。
export function opportunity(
  facts: Snapshot,
  now: number,
  capacity: ReturnType<typeof assess>,
  i: Invitation,
  future = false,
) {
  if (!invitationCondition(facts, i, now).ready) return
  return fitStep(facts, now, capacity, i, future)
}

// 商议前只试排时间，不需要先造一份本人已经同意的邀请。
export function fitStep(
  facts: Snapshot,
  now: number,
  capacity: ReturnType<typeof assess>,
  i: Pick<Invitation, 'minutes' | 'until'>,
  future = false,
): (Period & { freeMinutes: number; minutesToLatestStart?: number }) | undefined {
  if (
    capacity.unknown.length ||
    capacity.unverified.length ||
    capacity.unplaceable.length ||
    !['feasible', 'empty'].includes(capacity.plan.kind)
  )
    return
  for (const slot of capacity.free) {
    if (future && slot.start <= now) continue
    const end = slot.start + i.minutes
    if (end > Math.min(slot.end, i.until)) continue
    const trial = { start: slot.start, end }
    const freeMinutes = slot.end - slot.start
    if (capacity.plan.kind === 'empty') return { ...trial, freeMinutes }
    const after = assess({ ...facts, bookings: [...facts.bookings, trial] }, now)
    // 试排会隔离单独也排不下的工作。剩下的可行，不代表邀请没有挤掉工作。
    if (after.unplaceable.length || after.plan.kind !== 'feasible') continue
    if (slot.start !== now) return { ...trial, freeMinutes }
    return { ...trial, freeMinutes, minutesToLatestStart: after.plan.latestStart - end }
  }
  return undefined
}

export function invitationText(i: Invitation, start: number, title: string) {
  const time = createBusinessTimeZone(i.timeZone)
    .format(new Date(start * 60000))
    .slice(0, 16)
  return `「${title}」上次留的下一步是${i.step}。按目前的安排，${time} 起有空，这一步预计要 ${i.minutes} 分钟。想接着做吗？`
}
