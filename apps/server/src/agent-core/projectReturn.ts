import { isDeepStrictEqual } from 'node:util'
import { createBusinessTimeZone } from '@tm/shared'
import { z } from 'zod'
import type { Contact } from './actions'
import type { Book, Edition } from './durable'
import { sharedMaterial } from './preparation'
import { candidates } from './references'

type Source = NonNullable<ReturnType<typeof sharedMaterial>>
type Link = Pick<Source, 'position' | 'at' | 'confirmation' | 'digest'>

export type ReturnBasis = { at: number; material?: Link | null; earlierNote?: string }
export type ProjectReturn = {
  target: NonNullable<ReturnType<typeof target>>
  at: number
  note?: string
  through?: number
  material?: Link
}

function target(book: Book, goal: string, now: number) {
  if (!Number.isSafeInteger(now)) return
  const i = candidates(book, now).find((i) => i.matterId === goal)
  const title = book.facts.matters.find((m) => m.id === goal)?.title
  if (
    !i?.acceptance ||
    !Number.isSafeInteger(i.acceptance.at) ||
    i.acceptance.at > now ||
    !title ||
    i.when !== 'free'
  )
    return
  return {
    owner: book.facts.owner,
    goal,
    title,
    invitation: i.id,
    step: i.step,
    minutes: i.minutes,
    acceptedAt: i.acceptance.at,
    turn: i.acceptance.turn,
    timeZone: i.timeZone,
  }
}

function link({ position, at, confirmation, digest }: Source): Link {
  return { position, at, confirmation, digest }
}

function savedNote(book: Book, current: ProjectReturn['target'], now: number) {
  return book.projectReturns?.find(
    (n) => n.at <= now && n.at >= current.acceptedAt && isDeepStrictEqual(n.target, current),
  )
}

// 限时暂停保留留话。约定结束、撤回或换下一步后，在同一次调度里清掉旧草稿。
export function pruneProjectReturns(book: Book, now: number) {
  if (!book.projectReturns) return
  book.projectReturns = book.projectReturns.filter((n) =>
    isDeepStrictEqual(n.target, target(book, n.target.goal, now)),
  )
  if (!book.projectReturns.length) delete book.projectReturns
}

export function materialsFor(book: Book, goal: string, now: number) {
  return book.state.contacts.flatMap((c, index) => {
    if (!c.share) return []
    const found = sharedMaterial(book, goal, index + 1, now)
    return found ? [found] : []
  })
}

export function returnView({ book, revision }: Edition, goal: string, now: number) {
  const current = target(book, goal, now)
  if (!current) return
  const review = book.facts.invitations?.find(
    (i) => i.id === current.invitation && i.matterId === goal,
  )?.progressReview
  const entry =
    review &&
    book.receipts.find(
      (r) => r.turn.id === review && r.matterId === goal && r.turn.owner === current.owner,
    )
  const materials = materialsFor(book, goal, now)
  const saved = savedNote(book, current, now)
  const selection = saved?.material
  return {
    revision,
    target: current,
    ...(review && {
      progressReview: { id: review, ...(entry && { at: entry.at, text: entry.turn.text }) },
    }),
    materials,
    saved: saved
      ? {
          at: saved.at,
          note: saved.note ?? null,
          ...(selection && {
            position:
              materials.find((m) => isDeepStrictEqual(link(m), selection))?.position ?? null,
          }),
        }
      : null,
  }
}

const returnEdit = z
  .strictObject({
    note: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .regex(/^[^\r\n\u2028\u2029]+$/u)
      .optional(),
    position: z.number().int().positive().optional(),
  })
  .refine((v) => !!v.note || !!v.position)
  .nullable()

export type ReturnEdit = z.input<typeof returnEdit>
export type ReturnView = NonNullable<ReturnType<typeof returnView>>

export function changeReturn(edition: Edition, view: ReturnView, input: ReturnEdit, now: number) {
  const { book } = edition
  const edit = returnEdit.safeParse(input)
  if (!edit.success || !view?.target || book.inbox.length || book.state.pending) return false
  const { goal } = view.target
  const current = returnView(edition, goal, now)
  if (!current || !isDeepStrictEqual(current, view)) return false
  const rest = (book.projectReturns ?? []).filter((n) => n.target.goal !== goal)
  if (edit.data) {
    const { note, position } = edit.data
    const source = current.materials.find((m) => m.position === position)
    if (position && !source) return false
    // 只换资料时不把原问题重新算成刚刚说过的话。
    const same =
      note && current.saved?.note === note ? savedNote(book, current.target, now) : undefined
    rest.push({
      target: current.target,
      ...(note && { note, through: same ? same.through : book.receipts.length }),
      at: same?.at ?? now,
      ...(source && { material: link(source) }),
    })
  } else if (!current.saved) return false
  if (rest.length) book.projectReturns = rest
  else delete book.projectReturns
  return true
}

function resolve(book: Book, goal: string, ref: Link, now: number) {
  const source = sharedMaterial(book, goal, ref.position, now)
  if (source && isDeepStrictEqual(link(source), ref)) return source
  return
}

// 只装配已通过排期和权限检查的邀请。没有本人留话时，完全沿用原邀请。
export function resumeProject(book: Book, contact: Contact) {
  const { basis, at, invitation, subjects } = contact
  const goal = subjects[0]?.id
  if (
    !book.projectReturns?.length ||
    !goal ||
    subjects.length !== 1 ||
    basis?.kind !== 'invitation'
  )
    return
  const current = target(book, goal, at)
  if (
    !current ||
    current.invitation !== invitation ||
    current.acceptedAt !== basis.acceptedAt ||
    current.step !== basis.step ||
    current.minutes !== basis.minutes
  )
    return
  const saved = savedNote(book, current, at)
  if (!saved) return
  const zone = createBusinessTimeZone(current.timeZone)
  const lines = [`「${current.title}」`]
  basis.resumption = { at: saved.at }
  if (saved.note) {
    // 只核对发言顺序，不把后来的话当作撤回，也不把正文带进邀请。旧记录同分钟无法分先后。
    const later = book.receipts.some(
      (r, i) =>
        (saved.through === undefined ? r.at >= saved.at : i >= saved.through) &&
        r.at <= at &&
        (r.matterId === goal || r.turn.focus === goal),
    )
    if (later) {
      basis.resumption.earlierNote = saved.note
      const date = zone.format(new Date(saved.at * 60000)).slice(0, 10)
      lines[0] += `你在 ${date} 留过一句话，后来又聊过这个项目。原话可以在这次邀请里回看。`
    } else lines[0] += `你上次写道「${saved.note}」`
  }
  if (saved.material) {
    const source = resolve(book, goal, saved.material, at)
    basis.resumption.material = source ? saved.material : null
    lines.push(
      source
        ? `可以回看 ${zone.format(new Date(source.at * 60000)).slice(0, 10)} 转达的${source.edition}资料，来源是「${source.sources.join('」「')}」。`
        : '上次选的资料现在无法核实，相关要求还得再确认。',
    )
  }
  lines.push(`现在有一段空档。要不要花 ${basis.minutes} 分钟${basis.step}？`)
  contact.text = lines.join('\n')
}

export function returnMaterial(book: Book, position: number, now: number) {
  if (!Number.isSafeInteger(now)) return
  const c = book.state.contacts[position - 1]
  const goal = c?.subjects[0]?.id
  if (!goal || !c?.invitation || c.at > now || c.basis?.kind !== 'invitation') return
  const ref = c.basis.resumption?.material
  if (!ref || ref.position >= position || ref.at > c.at || !resolve(book, goal, ref, now)) return
  return { at: ref.at, position: ref.position, text: book.state.contacts[ref.position - 1]!.text }
}
