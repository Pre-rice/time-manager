import { isDeepStrictEqual } from 'node:util'
import { invitationCondition } from './commitments'
import { read, schedule, type Book, type Edition, type Store } from './durable'
import { remainingStatement } from './openMandates'
import { candidates, timingChoice } from './references'
import { receiptFor } from './responsibilities'
import { applicableTimings, currentTiming, type Timing } from './timing'
import { checkInitiative, initiativeEdit, initiativeRules, type InitiativeEdit } from './initiative'

// 以本账号只追加的联系序号查询。当时的项目、约定与偏好可能都已不存在。
export async function reviewInvitationContact(
  store: Store,
  owner: string,
  position: number,
  now: number,
) {
  if (!Number.isSafeInteger(position) || position < 1 || !Number.isSafeInteger(now)) return
  const { book } = await read(store, owner, now)
  const contact = book.state.contacts[position - 1]
  if (!contact?.invitation || contact.at > now) return
  const { at, text, invitation, basis } = contact
  const record = { at, text, invitation }
  if (basis?.kind !== 'invitation')
    return { ...record, basis: null, reason: '这次邀请没有留下当时的依据，无法核实。' }
  const { channel, rule, condition, minutes } = basis
  let why: string
  if (channel === 'conversation') why = '当时你来找我聊，我在对话里提到了这一步。'
  else if (channel === 'first') why = '你约了在条件满足后的第一个空档叫你。'
  else {
    const scope = rule?.goal == null ? '所有项目' : '这个项目'
    const duration = rule?.until == null ? '长期设置' : '临时设置'
    why = rule
      ? `当时按${scope}的${duration}，可以主动邀请你。`
      : '当时这个项目沿用默认设置，可以主动邀请你。'
  }
  return {
    ...record,
    basis,
    reason: [
      why,
      condition && condition + '。',
      `当时的安排能留出这一步需要的 ${minutes} 分钟。`,
    ].join(''),
  }
}

// 只接受本人在设置中选定的范围，不把对话或模型判断当成设置操作。
function describeInitiative({ book, revision }: Edition, goal: string | null, now: number) {
  const { facts } = book
  const item = facts.matters.find((m) => m.id === goal && m.due === null && !m.done)
  if (goal !== null && !item) return
  const rules = initiativeRules(facts, goal, now)
  const invitation =
    goal === null ? undefined : candidates(book, now).find((i) => i.matterId === goal)
  return {
    owner: facts.owner,
    revision,
    goal,
    title: item?.title ?? null,
    invitation: invitation
      ? {
          when: invitation.when,
          ...(invitation.progressReview && { progressReview: invitation.progressReview }),
          firstAvailable: !!currentTiming(facts, invitation, now)?.firstQuote,
        }
      : null,
    mode: rules[0]?.mode ?? 'consider',
    rules,
  }
}

export async function reviewInitiative(
  store: Store,
  owner: string,
  goal: string | null,
  now: number,
) {
  return describeInitiative(await read(store, owner, now), goal, now)
}

export async function editInitiative(
  store: Store,
  owner: string,
  view: NonNullable<ReturnType<typeof describeInitiative>>,
  input: InitiativeEdit,
  now: number,
) {
  const parsed = initiativeEdit.safeParse(input)
  if (!parsed.success || !Number.isSafeInteger(now) || !view) return false
  const edit = parsed.data
  const edition = await read(store, owner, now)
  const { book, revision } = edition
  const current = describeInitiative(edition, view.goal, now)
  if (!current || !isDeepStrictEqual(current, view) || book.state.pending) return false
  const { facts } = book
  const temporary = 'remove' in edit ? edit.remove === 'temporary' : edit.until !== null
  const active = (facts.initiative ?? []).filter((r) => r.until === null || r.until > now)
  const remaining = active.filter((r) => r.goal !== view.goal || (r.until !== null) !== temporary)
  if ('remove' in edit) {
    if (remaining.length === active.length) return false
  } else {
    if (edit.until !== null && edit.until <= now) return false
    remaining.push({ goal: view.goal, at: now, mode: edit.mode, until: edit.until })
  }
  checkInitiative(remaining, now)
  facts.initiative = remaining
  facts.version++
  schedule(book, now, true)
  return store.save(owner, revision, book)
}

// 有的交代先说条件，再回答是哪个项目。原话和选项的答复各自留在原回执中。
function source(book: Book, rule: Timing, now: number) {
  const origin = receiptFor(book, rule.turn)
  const owner = book.facts.owner
  if (
    !origin ||
    origin.turn.owner !== owner ||
    origin.at > now ||
    !rule.original.trim() ||
    (origin.turn.text !== rule.original &&
      remainingStatement(origin.turn.text, origin.controls) !== rule.original)
  )
    return null
  const proof = { turn: rule.turn, at: origin.at, text: rule.original }
  const o = origin.outcome
  if (
    o.kind === 'timing' &&
    !o.resolved &&
    origin.matterId === rule.goal &&
    isDeepStrictEqual(o.rule, rule)
  )
    return proof
  if (o.kind !== 'clarify' || o.questionFor?.turn !== rule.turn) return null
  const question = o.questionFor
  if (
    question.at !== origin.at ||
    question.conversation !== origin.turn.conversation ||
    question.text !== rule.original
  )
    return null
  const reply = book.receipts.find((r) => {
    const outcome = r.outcome
    if (outcome.kind !== 'timing' || outcome.resolved !== rule.turn) return false
    const choice = timingChoice(r.turn, question)
    return (
      r.turn.owner === owner &&
      r.at >= origin.at &&
      r.at <= now &&
      r.matterId === rule.goal &&
      (!r.turn.replyToTiming || r.turn.replyToTiming === rule.turn) &&
      Array.isArray(choice) &&
      choice.length === 1 &&
      choice[0]!.goal === rule.goal &&
      choice[0]!.id === outcome.invitation &&
      choice[0]!.until > r.at &&
      isDeepStrictEqual(outcome.rule, rule)
    )
  })
  if (!reply) return null
  return { ...proof, selection: { turn: reply.turn.id, at: reply.at, text: reply.turn.text } }
}

// 只供本人查看。时机条件满足也不等于有空、适合联系或已有新的邀请许可。
export async function timingReview(store: Store, owner: string, goal: string, now: number) {
  return describe(await read(store, owner, now), goal, now)
}

function describe({ book, revision }: Edition, goal: string, now: number) {
  const { facts } = book
  const title = (id: string) => facts.matters.find((m) => m.id === id)?.title ?? null
  const item = title(goal)
  if (!item) return
  const invitation = candidates(book, now).find((i) => i.matterId === goal)
  const rules = applicableTimings(facts, goal, now, invitation?.id)
  return {
    owner: facts.owner,
    revision,
    pending: !!book.inbox.length || !!book.state.pending,
    goal,
    title: item,
    invitation: invitation
      ? {
          id: invitation.id,
          step: invitation.step,
          when: invitation.when,
          until: invitation.until,
          ...(invitation.progressReview && { progressReview: invitation.progressReview }),
          ...(invitation.after && {
            after: { ...invitation.after, title: title(invitation.after.matterId) },
          }),
          condition: invitationCondition(facts, invitation, now),
        }
      : null,
    rules: rules.map((rule, index) => ({
      range: rule.range,
      active: !!invitation && index === 0,
      ...(rule.until !== undefined && { until: rule.until }),
      ...(rule.firstQuote && { firstAvailable: true }),
      wait:
        rule.wait.event === 'pause'
          ? rule.wait
          : { ...rule.wait, title: title(rule.wait.matterId) },
      source: source(book, rule, now),
    })),
  }
}

// 只撤回本人刚核对的这一条。解除等待可能让邀请重新到点，不能顺带解决其他疑问。
export async function withdrawTiming(
  store: Store,
  owner: string,
  view: NonNullable<ReturnType<typeof describe>>,
  turn: string,
  now: number,
) {
  const edition = await read(store, owner, now)
  const current = describe(edition, view.goal, now)
  if (!current || current.pending || !isDeepStrictEqual(current, view)) return false
  if (!turn || !current.rules.some((r) => r.source?.turn === turn)) return false
  const { book, revision } = edition
  const { facts } = book
  const remaining = facts.timings?.filter((r) => r.goal !== view.goal || r.turn !== turn)
  if (!remaining || remaining.length + 1 !== facts.timings?.length) return false
  facts.timings = remaining
  facts.version++
  schedule(book, now, true)
  return store.save(owner, revision, book)
}
