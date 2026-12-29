import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { answerDiscussion, discuss, describeStep } from './discussion'
import type { Ask } from './agreements'
import { fitStep, outstanding, type Exchange, type Invitation } from './commitments'
import { completedStep, endStep } from './projectProgress'
import { assess } from './availability'
import type { StepDraft } from './projectSuggestion'
import { reviseCitation, projectMemory } from './projectMemory'
import { projectEvidence, retainedMaterials } from './preparation'
import { read, schedule, type Book, type Store } from './durable'
import {
  changeReturn,
  materialsFor,
  returnMaterial,
  returnView,
  type ReturnView,
  type ReturnEdit,
} from './projectReturn'

// 资料原文可以支持准备工作，不能直接变成对外办理指令。只有下列动作会写入这类邀请。
export const preparationSteps = Object.freeze({
  清单: '对照要求，列出已有和还缺的材料',
  随身物品: '列一张出门前要带的物品清单',
  问题: '写下还需要向对方确认的问题',
  草稿: '起草一段询问文字，先不发送',
  时间: '把关键日期和需要预留的时间列出来',
  对照: '列出几个备选方案的差异',
  适用范围: '对照自己的情况，标出适用和还不确定的条件',
})

// 仅供本人在项目里选择。把同一邀请下的连续补充一起展示，不能让最后一句「谢谢」盖过进度。
export function projectReply(book: Book, goal: string, now: number) {
  const { facts, state } = book
  if (!book.prefs.allowed || book.inbox.length || state.pending || !Number.isSafeInteger(now))
    return
  const item = facts.matters.find((m) => m.id === goal && !m.done && m.due === null)
  if (!item || facts.progress?.some((p) => p.matterId === goal)) return
  const related = book.receipts.filter((r) => r.turn.focus === goal || r.matterId === goal)
  const last = related.at(-1)
  if (
    !last ||
    last.turn.focus !== goal ||
    last.turn.owner !== facts.owner ||
    !last.turn.replyToInvitation ||
    last.at > now
  )
    return
  const invitation = facts.invitations?.find(
    (i) => i.matterId === goal && i.id === last.turn.replyToInvitation,
  )
  if (!invitation) return
  const sent = state.contacts.find(
    (c) => c.invitation === invitation.id && c.subjects.length === 1 && c.subjects[0]?.id === goal,
  )
  if (
    !sent ||
    sent.at > last.at ||
    sent.basis?.kind !== 'invitation' ||
    sent.basis.step !== invitation.step
  )
    return
  const boundary = related.findLastIndex(
    ({ turn }) =>
      turn.owner !== facts.owner ||
      turn.focus !== goal ||
      turn.conversation !== last.turn.conversation ||
      turn.replyToInvitation !== invitation.id,
  )
  const thread = related.slice(boundary + 1)
  if (thread.some((r) => r.at < sent.at || r.at > now)) return
  const replies = thread.map(({ at, turn }) => ({ at, text: turn.text }))
  // 草稿只存引用。换约、纠正、同名项目或原话变化后，不能用旧答复接受新的建议。
  const ref = createHash('sha256')
    .update(
      JSON.stringify([
        facts.owner,
        goal,
        item.title,
        invitation.id,
        invitation.step,
        last.turn.conversation,
        thread.map((r) => r.turn.id),
        replies,
      ]),
    )
    .digest('hex')
  return { ref, step: invitation.step, replies }
}

export async function reviewProjectReply(store: Store, owner: string, goal: string, now: number) {
  return projectReply((await read(store, owner, now)).book, goal, now)
}

// 同一处核对提问、追问、重开和接受时的依据。不能在两种选择之间自动回退。
export function resolveResume(book: Book, goal: string, ref: string, now: number) {
  if (typeof ref !== 'string') return
  if (ref.startsWith('completed:')) {
    const done = completedStep(book, goal, now)
    if (done?.ref !== ref) return
    return { ref, step: done.step, completed: done.at, replies: [] }
  }
  if (ref.startsWith('project:')) {
    const memory = projectMemory(book, goal, now)
    if (memory?.ref !== ref) return
    return memory
  }
  const reply = projectReply(book, goal, now)
  if (!reply || reply.ref !== ref) return
  return {
    ref,
    step: reply.step,
    replies: reply.replies.map((r) => ({ ...r, step: reply.step })),
  }
}

// 同一分钟本人也可能另说「已经拿到了」。只检查顺序，不读取后来那句话的内容。
export function draftEvidence(book: Book, draft: StepDraft, now: number) {
  const { source, goal, through } = draft
  if (
    !source ||
    through === undefined ||
    !Number.isSafeInteger(through) ||
    through < 0 ||
    through > book.receipts.length ||
    book.receipts.slice(through).some((r) => r.matterId === goal || r.turn.focus === goal)
  )
    return
  const saved = projectEvidence(book, goal, source, now)
  return saved && isDeepStrictEqual(saved.reference, source) ? saved : undefined
}

// 重新打开或答应时不能拿新材料顶替。
function support(book: Book, draft: StepDraft, now: number) {
  const { source, goal, result } = draft
  if (result.kind !== 'offer') return
  if (!source && (draft.through !== undefined || result.preparation !== undefined)) return
  if (draft.resume !== undefined) {
    const reply = resolveResume(book, goal, draft.resume, now)
    if (!reply) return
    const cited = reply.replies[result.cite - 1]
    if (!source && cited) {
      // 真实原文可能已经被补充或纠正。展示和答应时不能把旧引文单独拿出来。
      const later = reply.replies.slice(result.cite)
      return {
        kind: '本人原话' as const,
        ...cited,
        ...(later.length && { later }),
        ...(draft.resume.startsWith('project:') && {
          memory: { ref: draft.resume, position: result.cite, clears: reply.replies.length === 1 },
        }),
      }
    }
  }
  if (!source) return result.quote ? { kind: '本人原话' as const, text: result.quote } : undefined
  const { preparation, discussion } = result
  if (
    !preparation ||
    !Object.hasOwn(preparationSteps, preparation) ||
    preparationSteps[preparation] !== discussion.terms.step
  )
    return
  const saved = draftEvidence(book, draft, now)
  if (!saved) return
  const quote = saved.quotes[result.cite - 1]
  if (!quote) return
  // 引文前后都可能有限定。只展开本次讨论已获准使用的范围，不扩大转达权限。
  const context = {
    preparation,
    before: saved.quotes.slice(0, result.cite - 1),
    after: saved.quotes.slice(result.cite),
  }
  if ('retained' in source)
    return { kind: '本人选用的留存' as const, ...quote, ...source, ...context }
  return {
    kind: '已转达' as const,
    ...quote,
    ...context,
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
  const completed = draft.resume?.startsWith('completed:') && completedStep(book, goal, now)
  return { discussion, basis, ...(completed && { completed }) }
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
    ...(saved?.completed && { completed: saved.completed }),
  }
}

type Offer = NonNullable<ReturnType<typeof previewProject>>

export async function reviewProjectOffer(store: Store, owner: string, now: number, goal?: string) {
  return previewProject((await read(store, owner, now)).book, now, goal)
}

// 仅从本人看到的完整建议修改所引记忆。不能把拒绝建议理解成要求遗忘。
export async function reviseProjectBasis(
  store: Store,
  owner: string,
  offer: Offer,
  keep: string | null,
  now: number,
) {
  const { book, revision } = await read(store, owner, now)
  const goal = offer?.discussion?.terms?.matterId
  const current = previewProject(book, now, goal)
  if (
    !current?.basis ||
    !('memory' in current.basis) ||
    !current.basis.memory ||
    !isDeepStrictEqual(current, offer)
  )
    return false
  const { ref, position } = current.basis.memory
  if (!reviseCitation(book, goal, ref, position, keep, now)) return false
  return store.save(owner, revision, book)
}

export async function reviewPreparedMaterials(
  store: Store,
  owner: string,
  goal: string,
  now: number,
) {
  return retainedMaterials((await read(store, owner, now)).book, goal, now)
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
    !isDeepStrictEqual(offer.completed, current.completed) ||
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

// 本人明确选了「这一步已完成」。只结束眼前这一次邀请，不替整项报完成或取消其他询问。
export async function finishProjectStep(
  store: Store,
  owner: string,
  view: ReturnView,
  now: number,
) {
  return resolveStep(store, owner, view, now, 'finished')
}

// 独立询问已到点、原来的进度选项失效后，也可以只恢复这次邀请。
export async function resumeProjectInvitation(
  store: Store,
  owner: string,
  view: ReturnView,
  now: number,
) {
  return resolveStep(store, owner, view, now, 'resume')
}

async function resolveStep(
  store: Store,
  owner: string,
  view: ReturnView,
  now: number,
  action: 'finished' | 'resume',
) {
  const edition = await read(store, owner, now)
  const { book, revision } = edition
  if (!view?.target || book.inbox.length || book.state.pending) return false
  const { goal, invitation } = view.target
  if (!isDeepStrictEqual(returnView(edition, goal, now), view)) return false
  if (action === 'finished') endStep(book, goal, invitation, now)
  else {
    if (!view.progressReview) return false
    const i = book.facts.invitations!.find((i) => i.id === invitation && i.matterId === goal)!
    delete i.progressReview
    book.facts.version++
  }
  schedule(book, now, true)
  return store.save(owner, revision, book)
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
