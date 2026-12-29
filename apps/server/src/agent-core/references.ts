import { createHash } from 'node:crypto'
import type { Snapshot, State } from './actions'
import { outstanding, invitationKey, type Invitation } from './commitments'
import {
  endOfDay,
  proposeTiming,
  timingContext,
  verifyTiming,
  type Change,
  type TimingChange,
} from './timing'

type Statement = { id: string; text: string; focus?: string; conversation?: string }

// 时间判断和对象判断可以分别成立。保存的是当时展示的选项，后来的邀请不能顶替。
type Option = { goal: string; title: string; step: string; id: string; until: number }
export type PendingTiming = {
  conversation: string
  turn: string
  text: string
  name?: string
  dependency?: string
  // 连条件本身也不明时，只能暂缓，不能靠一次项目名短答补出条件。
  change?: Change
  at: number
  options: Option[]
}

export function references(facts: Snapshot, turn: Statement) {
  const named = facts.matters.filter((m) => m.title.trim() && turn.text.includes(m.title))
  const ids = new Set(named.map((m) => m.id))
  if (turn.focus) ids.add(turn.focus)
  return { named, ids }
}

// 跨版本确认只认原话或焦点唯一指向的项目。保留摘要，避免在每条回执里复制约定和私聊。
export function projectBasis(facts: Snapshot, turn: Statement) {
  const { ids } = references(facts, turn)
  const [goal] = ids
  if (ids.size !== 1 || !goal) return
  const invitation = facts.invitations?.find((i) => i.matterId === goal)
  if (!invitation?.acceptance) return
  const item = facts.matters.find((m) => m.id === goal)
  if (!item || item.done || item.submission || item.due !== null) return
  const basis = [
    facts.owner,
    item,
    invitation,
    facts.checkIns?.filter((q) => q.matterId === goal) ?? [],
    facts.progress?.filter((p) => p.matterId === goal) ?? [],
    facts.limits?.filter((l) => l.key === invitationKey(invitation)) ?? [],
    facts.timings?.filter((r) => r.goal === goal) ?? [],
  ]
  // PostgreSQL 的 jsonb 不保证对象键的顺序。
  const stable = JSON.stringify(basis, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  )
  return createHash('sha256').update(stable).digest('hex')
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
  scope: 'current' | 'other' | 'unclear',
) {
  if (!turn.conversation?.trim() || turn.focus || change.event === 'forget') return
  const { named } = references(facts, turn)
  // 摘录只帮助拆开前后两件事。多摘几个字时只认其中完整的标题，不能从错引中学习称呼。
  const { goalQuote, dependencyQuote } = change
  const name = goalQuote && turn.text.includes(goalQuote) ? goalQuote : undefined
  const explicit =
    dependencyQuote && turn.text.includes(dependencyQuote)
      ? named.filter((m) => dependencyQuote.includes(m.title))
      : []
  const prerequisites = explicit.length
    ? explicit
    : named.filter((m) => !possible.some((i) => i.matterId === m.id))
  if (prerequisites.length > 1) return
  const prior = prerequisites[0]
  if (prior && change.event === 'pause') return
  const dependency = prior?.id
  const goals = named.filter((m) => m.id !== dependency)
  const pool = possible.filter(
    (i) => i.matterId !== dependency && (!goals.length || goals.some((m) => m.id === i.matterId)),
  )
  const verified =
    name &&
    (!dependencyQuote || explicit.length === 1) &&
    !(prior && (prior.title.includes(name) || name.includes(prior.title)))
  const matches = verified
    ? pool.filter(
        (i) =>
          goals.some((m) => m.id === i.matterId && name.includes(m.title)) ||
          (name.length >= 3 && i.step.includes(name)) ||
          (i.step.length >= 3 && name.includes(i.step)) ||
          i.names?.some((n) => n.conversation === turn.conversation && n.name === name),
      )
    : []
  const options: Option[] = []
  for (const i of matches.length ? matches : pool) {
    const target = context(facts, i, dependency, now)
    if (!target) continue
    const outcome = proposeTiming(change, target, turn, now)
    if (outcome.kind !== 'timing' || !outcome.rule) continue
    // 当前事项是前置工作时，提醒的确可以是「另一件事」，两端须各有明确依据。
    const linked =
      scope === 'current' ||
      (scope === 'other' &&
        prior &&
        (explicit.length === 1 ||
          i.step === name ||
          goals.some((m) => m.id === i.matterId && name?.includes(m.title))))
    if (linked && matches.length === 1 && change.range === 'once' && goals.length <= 1)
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
    ...(verified && { name }),
    at: now,
    ...(dependency && { dependency }),
    change: {
      kind: 'timing',
      event: change.event,
      range: change.range,
      ...(change.rangeQuote && { rangeQuote: change.rangeQuote }),
      ...(change.firstQuote && { firstQuote: change.firstQuote }),
    },
    options,
  }
  const condition = prior
    ? { deadline: '到截止时间', reported: '由你确认做完', platform: '在平台显示已交', pause: '' }[
        change.event
      ]
    : undefined
  const list =
    options.length === 1
      ? label(options[0]!)
      : options.map((o, n) => String(n + 1) + ' ' + label(o)).join('、')
  const duration = { today: '今天', once: '这次', ongoing: '今后' }[change.range]
  return {
    outcome: {
      kind: 'clarify' as const,
      questionFor: question,
      reply:
        duration +
        (condition ? '等「' + prior!.title + '」' + condition + '后再提，' : '先不提，') +
        (verified ? '你说的“' + name + '”' : '你指的') +
        (options.length > 4 ? '是哪个项目？' : '是' + list + '吗？') +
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
export function timingChoice(turn: Statement, pending: PendingTiming) {
  if (!turn.conversation?.trim() || turn.conversation !== pending.conversation || turn.focus) return
  const text = turn.text.trim().replace(/[。！]$/, '')
  if (text === '都不是') return 'dismiss'
  if (!pending.change) return
  const selected = pending.options.filter(
    (o, n) =>
      text === o.title ||
      text === o.step ||
      (pending.options.length > 1 && pending.options.length <= 4 && String(n + 1) === text),
  )
  return selected.length ? selected : undefined
}

export function resolveReference(
  facts: Snapshot,
  possible: Invitation[],
  turn: Statement,
  now: number,
  pending: PendingTiming,
): Resolution | undefined {
  const selected = timingChoice(turn, pending)
  if (selected === 'dismiss')
    return { outcome: { kind: 'dismiss', turn: pending.turn, reply: '明白了，原来的邀请不变。' } }
  if (!selected || !pending.change) return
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
  // 旧问题可能在核验期限之前就已保存。回答项目名不代表认可旧的期限分类。
  const change = verifyTiming(
    pending.change,
    pending.text,
    facts.matters.map((m) => m.title),
  )
  if (!change || change.range !== pending.change.range) {
    if (now >= endOfDay(target.invitation, pending.at))
      return {
        outcome: {
          kind: 'dismiss',
          turn: pending.turn,
          reply: '原来的适用时间无法确认，已结束暂缓。没有改动偏好。',
        },
      }
    return { outcome: { kind: 'clarify', reply: '原来的适用时间还要确认，请再说一下完整的安排。' } }
  }
  const outcome = proposeTiming(
    change,
    target,
    { id: pending.turn, text: pending.text },
    pending.at,
  )
  if (outcome.kind !== 'timing') return { outcome }
  return { matterId: item.goal, outcome: { ...outcome, resolved: pending.turn } }
}
