import { isDeepStrictEqual } from 'node:util'
import { answerDiscussion, discuss, describeStep } from './discussion'
import type { Ask } from './agreements'
import { fitStep, outstanding, type Exchange, type Invitation } from './commitments'
import { assess } from './availability'
import type { StepDraft } from './projectSuggestion'
import { sharedExcerpts } from './preparation'
import { read, schedule, type Book, type Store } from './durable'
import {
  changeReturn,
  materialsFor,
  returnMaterial,
  returnView,
  type ReturnView,
  type ReturnEdit,
} from './projectReturn'

// 保存的提议只指向一条已转达的原文。重新打开或答应时不能拿新材料顶替。
function support(book: Book, draft: StepDraft, now: number) {
  const { source, goal, result } = draft
  if (result.kind !== 'offer') return
  if (!source) return result.quote ? { kind: '本人原话' as const, text: result.quote } : undefined
  const saved = sharedExcerpts(book, goal, source.position, now)
  if (!saved || !isDeepStrictEqual(saved.reference, source)) return
  const quote = saved.quotes[result.cite - 1]
  if (!quote) return
  return {
    kind: '已转达' as const,
    ...quote,
    edition: source.edition,
    position: source.position,
    at: source.at,
  }
}

// 草稿不是已生效的安排。重新核对项目、原文、偏好和排期，避免无关的日程变动打断讨论。
function suggested(book: Book, draft: StepDraft, now: number) {
  const { goal, result } = draft
  if (result.kind !== 'offer' || draft.at > now || draft.until <= now) return
  const { facts, state } = book
  const { discussion } = result
  const { terms } = discussion
  if (
    terms.matterId !== goal ||
    terms.when !== 'free' ||
    terms.until !== draft.until ||
    terms.timeZone !== book.prefs.timeZone ||
    !facts.matters.some((m) => m.id === goal && !m.done && m.due === null) ||
    facts.progress?.some((p) => p.matterId === goal) ||
    outstanding(state, facts, now).some((o) => o.matterId === goal && o.purpose === '提议下一步') ||
    describeStep(facts, now, terms) !== terms.original ||
    !fitStep(facts, now, assess(facts, now), terms)
  )
    return
  const basis = support(book, draft, now)
  if (!basis) return
  return { discussion, basis }
}

function manual(book: Book, now: number) {
  const d = book.facts.discussion
  if (!d || d.version !== book.facts.version || d.terms.until <= now) return
  return d
}

export function previewProject(book: Book, now: number, goal?: string) {
  if (!Number.isSafeInteger(now) || !book.prefs.allowed || book.inbox.length || book.state.pending)
    return
  const pending = manual(book, now)
  const drafts = (book.stepDrafts ?? []).filter(
    (d) => d.result.kind === 'offer' && d.until > now && (goal === undefined || d.goal === goal),
  )
  const direct =
    pending && (goal === undefined || pending.terms.matterId === goal) ? pending : undefined
  // 有多份提议时，不能因为其中一份刚刚失效就把回复转给另一份。
  if (drafts.length + Number(!!direct) !== 1) return
  const saved = drafts[0] && suggested(book, drafts[0], now)
  const discussion = direct ?? saved?.discussion
  if (!discussion || discussion.shownAt > now || discussion.terms.when !== 'free') return
  const basis = saved?.basis
  return {
    owner: book.facts.owner,
    discussion,
    materials: materialsFor(book, discussion.terms.matterId, now),
    ...(basis && { basis }),
  }
}

type Offer = NonNullable<ReturnType<typeof previewProject>>

export async function reviewProjectOffer(store: Store, owner: string, now: number, goal?: string) {
  return previewProject((await read(store, owner, now)).book, now, goal)
}

// 展示的是这次约定和已转达资料的索引。保存成功后才能让本人针对这份提议作答。
export async function offerProjectStep(
  store: Store,
  owner: string,
  terms: Parameters<typeof discuss>[3],
  now: number,
) {
  const { book, revision } = await read(store, owner, now)
  if (
    book.state.pending ||
    book.inbox.length ||
    terms.when !== 'free' ||
    !book.prefs.allowed ||
    manual(book, now) ||
    previewProject(book, now, terms.matterId)
  )
    return
  book.facts = discuss(book.state, book.facts, now, terms)
  if (book.stepDrafts) book.stepDrafts = book.stepDrafts.filter((d) => d.goal !== terms.matterId)
  schedule(book, now, true)
  const offer = previewProject(book, now, terms.matterId)
  if (!offer || !(await store.save(owner, revision, book))) return
  return offer
}

// 本人选定的原联系、留话和独立提供的许可均不交给判断模型，也不从「好」推断。
export async function answerProjectStep(
  store: Store,
  offer: Offer,
  reply: Exchange & { replyTo: string },
  allowed: Pick<Invitation, 'matterId' | 'when'> | null,
  selection: ReturnEdit,
  now: number,
  ask: Ask,
  clock = () => now,
) {
  const { owner } = reply
  const edition = await read(store, owner, now)
  const { book, revision } = edition
  const current = previewProject(book, now, offer?.discussion?.terms?.matterId)
  if (
    !current ||
    !offer ||
    owner !== offer.owner ||
    !isDeepStrictEqual(offer.basis, current.basis) ||
    !isDeepStrictEqual(offer.discussion, current.discussion)
  )
    return 'stale'
  const { matterId, until } = current.discussion.terms
  const choice = structuredClone(selection)
  const selected = current.materials.find((m) => m.position === choice?.position)
  if (
    choice?.position &&
    (!selected || !offer.materials.some((m) => isDeepStrictEqual(selected, m)))
  )
    return 'stale'
  // 只把刚刚复核过的这份提议交给答复判断，不能把本人传回的草稿直接写进日程。
  const snapshot = {
    ...book.facts,
    discussion: { ...current.discussion, version: book.facts.version },
  }
  const { facts, result } = await answerDiscussion(
    book.state,
    snapshot,
    now,
    reply,
    structuredClone(allowed),
    ask,
  )
  if (result !== 'accept' && result !== 'revise' && result !== 'decline') return result
  const at = clock()
  if (!Number.isSafeInteger(at) || at < now || at >= until) return 'stale'
  if (result === 'accept' && at !== now && current.basis) {
    const latest = previewProject(book, at, matterId)
    if (!isDeepStrictEqual(current.basis, latest?.basis)) return 'stale'
  }
  book.facts = facts
  if (book.stepDrafts) book.stepDrafts = book.stepDrafts.filter((d) => d.goal !== matterId)
  if (result === 'accept' && choice !== null) {
    const view = returnView(edition, matterId, at)
    if (!view || !changeReturn(edition, view, choice, at)) return 'stale'
  }
  schedule(book, at, true)
  return (await store.save(owner, revision, book)) ? result : 'stale'
}

export async function reviewProjectReturn(store: Store, owner: string, goal: string, now: number) {
  return returnView(await read(store, owner, now), goal, now)
}

export async function editProjectReturn(
  store: Store,
  owner: string,
  view: ReturnView,
  input: ReturnEdit,
  now: number,
) {
  const edition = await read(store, owner, now)
  if (!changeReturn(edition, view, input, now)) return false
  return store.save(owner, edition.revision, edition.book)
}

export async function openReturnMaterial(
  store: Store,
  owner: string,
  position: number,
  now: number,
) {
  if (!Number.isSafeInteger(position) || position < 1) return
  return returnMaterial((await read(store, owner, now)).book, position, now)
}
