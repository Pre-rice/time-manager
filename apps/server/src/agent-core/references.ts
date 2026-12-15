import type { Snapshot, State } from './actions'
import { outstanding, invitationKey, type Invitation } from './commitments'
import { proposeTiming, timingContext, type Change, type TimingChange } from './timing'

type Statement = { id: string; text: string; focus?: string; conversation?: string }

// 时间判断和对象判断可以分别成立。保存的是当时展示的选项，后来的邀请不能顶替。
type Option = { goal: string; title: string; step: string; id: string; until: number }
export type PendingTiming = {
  conversation: string
  turn: string
  text: string
  name: string
  dependency?: string
  change: Change
  at: number
  options: Option[]
}

export function references(facts: Snapshot, turn: Statement) {
  const named = facts.matters.filter((m) => m.title.trim() && turn.text.includes(m.title))
  const ids = new Set(named.map((m) => m.id))
  if (turn.focus) ids.add(turn.focus)
  return { named, ids }
}

export function candidates({ facts, state }: { facts: Snapshot; state: State }, now: number) {
  const open = new Set(outstanding(state, facts, now).map((o) => o.key))
  return facts.invitations?.filter((i) => i.acceptance && open.has(invitationKey(i))) ?? []
}

function label(i: Option) {
  return '「' + i.title + '」的“' + i.step + '”'
}

function context(facts: Snapshot, i: Invitation, dependency: string | undefined, now: number) {
  return timingContext(
    facts,
    facts.matters.filter((m) => m.id === dependency),
    i.matterId,
    now,
  )
}

// 模型只能摘录本人所说的称呼。非标题的说法须有已同意的步骤或本人先前的指认作为依据。
export function identify(
  facts: Snapshot,
  possible: Invitation[],
  change: Change,
  turn: Statement,
  now: number,
  scope: 'current' | 'other',
) {
  const name = change.goalQuote
  if (
    !turn.conversation?.trim() ||
    turn.focus ||
    !name ||
    !turn.text.includes(name) ||
    change.event === 'forget'
  )
    return
  const { named } = references(facts, turn)
  // 一个项目也可以是另一个项目的前置工作。先按原话拆开两端，再分别核对。
  const depends = change.dependencyQuote
  const prerequisites = named.filter((m) =>
    depends ? m.title === depends : !possible.some((i) => i.matterId === m.id),
  )
  if (prerequisites.length > 1 || (depends && !prerequisites.length)) return
  const prior = prerequisites[0]
  if (
    prior &&
    (change.event === 'pause' || prior.title.includes(name) || name.includes(prior.title))
  )
    return
  const dependency = prior?.id
  const goals = named.filter((m) => m.id !== dependency)
  const pool = possible.filter(
    (i) => i.matterId !== dependency && (!goals.length || goals.some((m) => m.id === i.matterId)),
  )
  const matches = pool.filter(
    (i) =>
      goals.some((m) => m.id === i.matterId && name.includes(m.title)) ||
      (name.length >= 3 && i.step.includes(name)) ||
      i.names?.some((n) => n.conversation === turn.conversation && n.name === name),
  )
  // 当前事项是前置工作时，提醒对象确实是「另一件事」。两端必须各有唯一依据。
  if (
    scope === 'other' &&
    (!prior || matches.length !== 1 || (!depends && matches[0]!.step !== name))
  )
    return
  const options: Option[] = []
  for (const i of matches.length ? matches : pool) {
    const target = context(facts, i, dependency, now)
    if (!target) continue
    const outcome = proposeTiming(change, target, turn, now)
    if (outcome.kind !== 'timing' || !outcome.rule) continue
    if (matches.length === 1 && change.range === 'once' && (!goals.length || goals.length === 1))
      return { matterId: i.matterId, outcome }
    options.push({
      goal: i.matterId,
      id: i.id,
      title: target.goal.title,
      step: i.step,
      until: Math.min(i.until, outcome.rule.until ?? Infinity),
    })
  }
  if (!options.length) return
  const question: PendingTiming = {
    conversation: turn.conversation,
    turn: turn.id,
    text: turn.text,
    name,
    at: now,
    ...(dependency && { dependency }),
    change,
    options,
  }
  const list =
    options.length === 1
      ? label(options[0]!)
      : options.map((o, n) => String(n + 1) + ' ' + label(o)).join('、')
  return {
    outcome: {
      kind: 'clarify' as const,
      questionFor: question,
      reply:
        '你说的“' +
        name +
        '”' +
        (options.length > 4 ? '指的是哪个项目？' : '是' + list + '吗？') +
        '确认前我先不提' +
        (options.length === 1 ? '这个' : '这些') +
        '项目。回复' +
        (options.length > 1 && options.length <= 4 ? '编号、' : '') +
        '项目名或具体步骤就行，也可以说“都不是”。',
    },
  }
}

type Resolution = {
  matterId?: string
  outcome:
    | TimingChange
    | { kind: 'dismiss'; turn: string; reply: string }
    | { kind: 'clarify'; reply: string; repeat?: string }
}

// 标题或步骤本身是对上一个选项问题的直接回答。转述、带否定的整句和随后的闲聊都不能代选。
export function resolveReference(
  facts: Snapshot,
  possible: Invitation[],
  turn: Statement,
  now: number,
  pending: PendingTiming,
): Resolution | undefined {
  if (turn.conversation !== pending.conversation || turn.focus) return
  const text = turn.text.trim().replace(/[。！]$/, '')
  if (text === '都不是')
    return { outcome: { kind: 'dismiss', turn: pending.turn, reply: '明白了，原来的邀请不变。' } }
  const selected = pending.options.filter(
    (o, n) =>
      text === o.title ||
      text === o.step ||
      (pending.options.length > 1 && pending.options.length <= 4 && String(n + 1) === text),
  )
  if (!selected.length) return
  if (selected.length !== 1)
    return {
      outcome: {
        kind: 'clarify',
        repeat: pending.turn,
        reply: '有多个匹配的项目，请说一下完整的下一步或对应编号。',
      },
    }
  const item = selected[0]!
  const i = possible.find(
    (i) => i.id === item.id && i.matterId === item.goal && i.step === item.step,
  )
  const target = i && context(facts, i, pending.dependency, pending.at)
  if (
    (pending.dependency && !target?.dependency) ||
    !target ||
    target.goal.title !== item.title ||
    now >= item.until
  )
    return {
      outcome: {
        kind: 'dismiss',
        turn: pending.turn,
        reply: '原先的邀请或适用时间已经变了，没改动安排。',
      },
    }
  const outcome = proposeTiming(
    pending.change,
    target,
    { id: pending.turn, text: pending.text },
    pending.at,
  )
  if (outcome.kind !== 'timing') return { outcome }
  return { matterId: item.goal, outcome: { ...outcome, resolved: pending.turn } }
}
