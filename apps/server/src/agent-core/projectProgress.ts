import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { projectResult } from './checkIn'
import { applyConfirmed, read, schedule, type Book, type Receipt, type Store } from './durable'
import { candidates, projectBasis, references } from './references'

export function endStep(book: Book, goal: string, invitation: string, now: number) {
  const current = book.facts.invitations?.find((i) => i.matterId === goal && i.id === invitation)
  if (
    !current?.acceptance ||
    current.completed ||
    now < current.acceptance.at ||
    now >= current.until
  )
    throw Error('这一步已失效')
  current.completed = { at: now, through: book.receipts.length }
  delete current.progressReview
  book.facts.version++
}

// 本人可以只带回完成事实。即使原话中还有别的交代，也不用把整段话交给建议模型。
export function completedStep(book: Book, goal: string, now: number) {
  const { facts, receipts } = book
  const i = facts.invitations?.find((i) => i.matterId === goal)
  const item = facts.matters.find(
    (m) => m.id === goal && !m.done && m.due === null && !m.submission,
  )
  if (
    !i?.completed ||
    !item ||
    !Number.isSafeInteger(now) ||
    i.completed.at > now ||
    book.state.pending ||
    book.inbox.length ||
    !book.prefs.allowed ||
    facts.progress?.some((p) => p.matterId === goal) ||
    i.completed.through > receipts.length ||
    receipts
      .slice(i.completed.through)
      .some((r) => r.matterId === goal || references(facts, r.turn).ids.has(goal))
  )
    return
  const ref =
    'completed:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          facts.owner,
          goal,
          item.title,
          i.id,
          i.step,
          i.completed.at,
          i.completed.through,
        ]),
      )
      .digest('hex')
  return { ref, step: i.step, at: i.completed.at }
}

export async function reviewCompletedStep(store: Store, owner: string, goal: string, now: number) {
  return completedStep((await read(store, owner, now)).book, goal, now)
}

type Choice = NonNullable<Receipt['projectChoice']>['choice']

// 解释不清时随原话给出选择。模型漏读时本人也能从项目里的原话打开，不给闲聊逐句追加追问。
function view(book: Book, id: string, now: number) {
  const { facts, state, receipts } = book
  const index = receipts.findIndex((r) => r.turn.id === id)
  const entry = receipts[index]
  if (
    !entry ||
    !Number.isSafeInteger(now) ||
    entry.turn.owner !== facts.owner ||
    (entry.projectBasis
      ? entry.projectBasis !== projectBasis(facts, entry.turn)
      : entry.version !== facts.version) ||
    entry.projectChoice ||
    book.inbox.length ||
    state.pending ||
    entry.at > now ||
    entry.controls?.length ||
    entry.alerts?.length
  )
    return
  const { turn, outcome } = entry
  const claim = outcome.kind === 'clarify' ? outcome.project : undefined
  if (!claim && (outcome.kind !== 'none' || entry.reply)) return
  const { ids } = references(facts, turn)
  const goal = entry.matterId ?? (ids.size === 1 ? [...ids][0] : undefined)
  if (
    !goal ||
    ids.size > 1 ||
    (ids.size && !ids.has(goal)) ||
    receipts
      .slice(index + 1)
      .some((r) => r.matterId === goal || references(facts, r.turn).ids.has(goal))
  )
    return
  const item = facts.matters.find(
    (m) => m.id === goal && m.due === null && !m.submission && !m.done,
  )
  const i = facts.invitations?.find((i) => i.matterId === goal)
  if (
    !item ||
    !i?.acceptance ||
    i.acceptance.at > entry.at ||
    now >= i.until ||
    (claim && claim.invitation !== i.id) ||
    (turn.replyToInvitation && turn.replyToInvitation !== i.id)
  )
    return
  const sent = state.contacts.findIndex(
    (c) => c.invitation === i.id && c.subjects.some((s) => s.id === goal),
  )
  if (sent < 0 && !candidates(book, now).includes(i)) return
  // 不能把发言后的邀请当作当时的上下文。重新打开原话时标明先后，旧选择也就不能直接提交。
  const later = sent >= entry.contactCount ? state.contacts[sent] : undefined
  if (
    later &&
    (!entry.projectBasis ||
      later.at < entry.at ||
      later.at > now ||
      later.basis?.kind !== 'invitation' ||
      later.basis.step !== i.step ||
      later.basis.acceptedAt !== i.acceptance.at)
  )
    return
  const prior = facts.checkIns?.find((q) => q.matterId === goal)
  if (prior && !prior.needsTime && prior.end <= now) return
  const previous = facts.progress?.find((p) => p.matterId === goal)
  const options: Choice[] = ['none']
  if (!previous && !i.completed) options.push('step')
  if (!previous) options.push('finished')
  if (previous?.status !== 'submitted') options.push('submitted')
  if (options.length === 1) return
  return {
    owner: facts.owner,
    id,
    text: turn.text,
    goal,
    title: item.title,
    invitation: i.id,
    step: i.step,
    until: i.until,
    sent: sent >= 0,
    ...(i.progressReview === id && { invitationOnHold: true }),
    ...(later && { laterInvitationAt: later.at }),
    options,
    ...(prior && {
      question: prior.original,
      stops: options.filter(
        (c) =>
          (c === 'finished' || c === 'submitted') &&
          projectResult(item.title, c, prior).kind !== 'report',
      ),
    }),
  }
}

export async function reviewProjectProgress(store: Store, owner: string, id: string, now: number) {
  return view((await read(store, owner, now)).book, id, now)
}

export async function confirmProjectProgress(
  store: Store,
  owner: string,
  shown: NonNullable<ReturnType<typeof view>>,
  choice: Choice,
  now: number,
) {
  const { book, revision } = await read(store, owner, now)
  const current = view(book, shown?.id, now)
  if (!current || !isDeepStrictEqual(current, shown) || !current.options.includes(choice))
    return false
  const entry = book.receipts.find((r) => r.turn.id === current.id)!
  const { goal, invitation, title } = current
  const version = book.facts.version
  entry.projectChoice = { at: now, version, choice }
  delete entry.projectBasis
  entry.matterId = goal
  if (choice === 'step' || choice === 'none') {
    if (choice === 'step') endStep(book, goal, invitation, now)
    else if (current.invitationOnHold) {
      const i = book.facts.invitations!.find((i) => i.matterId === goal && i.id === invitation)!
      delete i.progressReview
      book.facts.version++
    }
    entry.reply =
      choice === 'step'
        ? '只记下这一步已完成。整个项目的进度和其他询问不变。'
        : current.invitationOnHold
          ? '没记进度。以后有空时会按原约定考虑邀请你。'
          : '没记进度，原来的安排不变。'
    entry.outcome = { kind: 'none', reply: entry.reply }
  } else {
    const prior = book.facts.checkIns?.find((q) => q.matterId === goal)
    const result = projectResult(title, choice, prior)
    if (prior && result.kind !== 'report') entry.stopped = prior
    entry.outcome = result
    // 已核对工作量与询问未变，按确认时的版本办理，保留收件版本。
    entry.reply = applyConfirmed(book, { ...entry, version }, now, result, goal)
  }
  schedule(book, now, true)
  return store.save(owner, revision, book)
}
