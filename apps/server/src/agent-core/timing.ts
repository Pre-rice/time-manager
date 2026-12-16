import { createBusinessTimeZone } from '@tm/shared'
import { z } from 'zod'
import type { Snapshot } from './actions'
import type { Invitation } from './commitments'

// 只改变已有目标邀请的时机。谁能联系、联系几次和最晚何时仍由原约定决定。
export const timing = z.strictObject({
  kind: z.literal('timing'),
  range: z.enum(['once', 'today', 'ongoing']),
  event: z.enum(['deadline', 'reported', 'platform', 'pause', 'forget']),
  dependencyQuote: z.string().trim().min(1).max(128).nullish(),
  goalQuote: z.string().trim().min(1).max(64).nullish(),
  firstQuote: z.string().trim().min(1).nullish(),
  rangeQuote: z.string().trim().min(1).nullish(),
})
export type Timing = {
  firstQuote?: string
  goal: string
  turn: string
  original: string
  range: z.infer<typeof timing>['range']
  invitation?: string
  until?: number
  wait: { event: 'pause' } | { event: 'deadline' | 'reported' | 'platform'; matterId: string }
}

export const timingInstruction = `本人已有目标邀请。本人明确调整何时可以提起这个目标，用 {"kind":"timing","range":"once 或 today 或 ongoing","rangeQuote":"范围原话或null","event":"deadline 或 reported 或 platform 或 pause 或 forget"}。目标和要等的事项可以不同，scope 仍描述与当前事项的关系。目标可能只说了简称或要做的动作。若本人在调整已有邀请，请用 goalQuote 逐字摘出本句的目标称呼或动作，省略目标才可不填。不要把前置事项当成要提醒的目标。只有本人明确指定这次要在条件满足后第一个空档联系时，额外用 firstQuote 逐字摘录“第一个空档”这类时间短语。普通有空再提、排除第一个空档或只说前置条件时省略。不要把提到的条件记为已发生的进度。
只限这一回或未明说持续多久用 once。只在今天例外用 today。明确长期如此才用 ongoing。后两者必须逐字摘录表示范围的短语。deadline 等到截止，reported 等本人说做完，platform 等平台记录已交，pause 暂不提起，forget 撤销所指的时机偏好。不能分清要等什么用 unsupported。转述、假设或征求意见用 none。`

export function currentTiming(
  facts: Snapshot,
  i: Pick<Invitation, 'id' | 'matterId'>,
  now: number,
) {
  const rules = facts.timings?.filter((r) => r.goal === i.matterId) ?? []
  return (
    rules.find((r) => r.range === 'today' && r.until! > now) ??
    rules.find((r) => r.range === 'once' && r.invitation === i.id) ??
    rules.find((r) => r.range === 'ongoing')
  )
}

// 模型只解释说法，不能提供对象 ID。两个点名的事项中必须恰好有一个可接续的目标。
export function timingContext(
  facts: Snapshot,
  named: Snapshot['matters'],
  focus: string | undefined,
  now: number,
  lastTurn?: string,
) {
  if (named.length > 2) return
  const goals = facts.invitations?.filter((i) =>
    focus ? focus === i.matterId : named.some((m) => m.id === i.matterId),
  )
  if (goals?.length !== 1) return
  const invitation = goals[0]!
  const goal = facts.matters.find((m) => m.id === invitation.matterId && !m.done)
  if (!goal || (named.length === 2 && named.every((m) => m.id !== goal.id))) return
  const active = currentTiming(facts, invitation, now)
  const prior =
    active && active.turn === lastTurn && 'matterId' in active.wait
      ? active.wait.matterId
      : undefined
  const dependency =
    named.find((m) => m.id !== goal.id) ?? facts.matters.find((m) => m.id === prior)
  return {
    goal,
    invitation,
    dependency,
    active,
    rules: facts.timings?.filter((r) => r.goal === goal.id),
  }
}

export type Change = z.infer<typeof timing>
export type TimingChange = {
  kind: 'timing'
  range: Timing['range']
  invitation: string
  resolved?: string
  rule?: Timing
  reply: string
}

export function proposeTiming(
  change: Change,
  context: NonNullable<ReturnType<typeof timingContext>>,
  turn: { id: string; text: string },
  now: number,
): TimingChange | { kind: 'clarify'; reply: string } {
  const { goal, dependency, invitation } = context
  const { event, range, rangeQuote } = change
  const firstQuote =
    change.firstQuote &&
    /^(?:第一(?:个|段)|最早(?:的)?)(?:可用的?|合适的?)?(?:空档|空闲时间)$/.test(change.firstQuote)
      ? change.firstQuote
      : undefined
  if (
    change.firstQuote &&
    (invitation.when !== 'free' ||
      range !== 'once' ||
      event === 'pause' ||
      event === 'forget' ||
      !turn.text.includes(change.firstQuote))
  )
    return { kind: 'clarify', reply: '还没改动。你想在这次约定允许的第一个空档收到邀请吗？' }
  if (range !== 'once' && (!rangeQuote || !turn.text.includes(rangeQuote)))
    return { kind: 'clarify', reply: '这个偏好只用在这次，还是以后也一样？我还没改。' }
  const scope = { today: '今天', once: '这次', ongoing: '今后' }[range]
  const base = { kind: 'timing', range, invitation: invitation.id } as const
  if (event === 'forget') {
    if (
      !context.rules?.some(
        (r) =>
          r.range === range &&
          (range !== 'once' || r.invitation === invitation.id) &&
          (r.until ?? Infinity) > now,
      )
    )
      return { kind: 'clarify', reply: '没有找到这个范围的偏好，原约定不变。' }
    return { ...base, reply: `已移除「${goal.title}」${scope}的时机偏好。原邀请和其他约定不变。` }
  }
  let wait: Timing['wait']
  let description: string
  if (event === 'pause') {
    wait = { event }
    description = '先不主动提了'
  } else {
    if (!dependency || (event === 'platform' && !dependency.submission))
      return { kind: 'clarify', reply: '要等哪件事、以什么记录为准？还没改动邀请。' }
    wait = { event, matterId: dependency.id }
    description = {
      deadline: `等「${dependency.title}」到截止时间后再提，改期就按新时间`,
      reported: `等你说「${dependency.title}」做完了再提`,
      platform: `等已有的 eLearning 记录显示「${dependency.title}」已交再提，不会为此查新`,
    }[event]
    // 能确定等哪件事，就能先遵守等待。缺少日期不等于可以照原计划打扰。
    const source = dependency.submission
    if (
      event === 'deadline' &&
      (source
        ? source.due === null ||
          source.unavailable ||
          source.checked === null ||
          source.checked > now
        : dependency.due === null)
    )
      description = `等「${dependency.title}」截止后再提。目前还不能核实截止时间，确认前我不会提这一步`
  }
  const zone = createBusinessTimeZone(invitation.timeZone)
  const until =
    zone.businessDayRange(zone.businessDate(new Date(now * 60000))).end.getTime() / 60000
  const rule: Timing = {
    ...(firstQuote && { firstQuote }),
    goal: goal.id,
    turn: turn.id,
    original: turn.text,
    range,
    wait,
    ...(range === 'today' && { until }),
    ...(range === 'once' && { invitation: invitation.id }),
  }
  if (change.firstQuote && !firstQuote) description += '，具体选哪个空档还没定'
  if (firstQuote) description += '，选满足条件的第一个可用空档'
  return { ...base, rule, reply: `${scope}「${goal.title}」${description}。原邀请的限制仍然有效。` }
}
