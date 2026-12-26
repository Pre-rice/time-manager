import { isDeepStrictEqual } from 'node:util'
import { answerDiscussion, discuss } from './discussion'
import type { Ask } from './agreements'
import type { Exchange, Invitation } from './commitments'
import { read, schedule, type Book, type Store } from './durable'
import {
  changeReturn,
  materialsFor,
  returnMaterial,
  returnView,
  type ReturnView,
  type ReturnEdit,
} from './projectReturn'

function preview(book: Book, now: number) {
  const { discussion, owner, version } = book.facts
  if (
    !discussion ||
    !Number.isSafeInteger(now) ||
    discussion.shownAt > now ||
    discussion.version !== version ||
    discussion.terms.when !== 'free' ||
    discussion.terms.until <= now ||
    !book.prefs.allowed ||
    book.inbox.length ||
    book.state.pending
  )
    return
  return { owner, discussion, materials: materialsFor(book, discussion.terms.matterId, now) }
}

type Offer = NonNullable<ReturnType<typeof preview>>

export async function reviewProjectOffer(store: Store, owner: string, now: number) {
  return preview((await read(store, owner, now)).book, now)
}

// 展示的是这次约定和已转达资料的索引。保存成功后才能让本人针对这份提议作答。
export async function offerProjectStep(
  store: Store,
  owner: string,
  terms: Parameters<typeof discuss>[3],
  now: number,
) {
  const { book, revision } = await read(store, owner, now)
  const pending = book.facts.discussion
  if (
    book.state.pending ||
    book.inbox.length ||
    terms.when !== 'free' ||
    !book.prefs.allowed ||
    (pending && pending.version === book.facts.version && pending.terms.until > now)
  )
    return
  book.facts = discuss(book.state, book.facts, now, terms)
  schedule(book, now, true)
  const offer = preview(book, now)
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
  const current = preview(book, now)
  if (
    !current ||
    !offer ||
    owner !== offer.owner ||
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
  const { facts, result } = await answerDiscussion(
    book.state,
    book.facts,
    now,
    reply,
    structuredClone(allowed),
    ask,
  )
  if (result !== 'accept' && result !== 'revise' && result !== 'decline') return result
  const at = clock()
  if (!Number.isSafeInteger(at) || at < now || at >= until) return 'stale'
  book.facts = facts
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
