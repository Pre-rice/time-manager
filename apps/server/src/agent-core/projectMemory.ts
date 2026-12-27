import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { read, type Book, type Edition, type Receipt, type Store } from './durable'

// 每个项目至多一份。只存原话的定位与校验，不复制聊天正文，不写入联系许可。
export type ProjectMemory = {
  goal: string
  conversation: string
  id: string
  through: number
  selected: string[]
  digest: string
  followReplies: boolean
}

type Line = { id: string; at: number; text: string; invitation?: string; step?: string }
const limit = 12

function excerpt(
  book: Book,
  goal: string,
  conversation: string,
  r: Receipt,
  now: number,
): Line | undefined {
  const { turn, at } = r
  if (
    turn.owner !== book.facts.owner ||
    turn.focus !== goal ||
    turn.conversation !== conversation ||
    at > now ||
    !turn.text.trim() ||
    (r.matterId && r.matterId !== goal) ||
    turn.replyToAlert !== undefined ||
    turn.replyToSignal ||
    turn.replyToTiming ||
    turn.replyToCheckIn
  )
    return
  const line = { id: turn.id, at, text: turn.text }
  const invitation = turn.replyToInvitation
  if (!invitation) return line
  // 换约后从实际发出的联系取旧步骤，不要求它还是当前约定。
  const sent = book.state.contacts.find(
    (c) => c.invitation === invitation && c.subjects.length === 1 && c.subjects[0]?.id === goal,
  )
  if (!sent || sent.at > at || sent.basis?.kind !== 'invitation') return
  return { ...line, invitation, step: sent.basis.step }
}

function digest(book: Book, goal: string, conversation: string, lines: Line[]) {
  const title = book.facts.matters.find((m) => m.id === goal)?.title
  return createHash('sha256')
    .update(JSON.stringify([book.facts.owner, goal, title, conversation, lines]))
    .digest('hex')
}

function canUse(book: Book, goal: string) {
  return (
    book.prefs.allowed &&
    !book.inbox.length &&
    !book.state.pending &&
    book.facts.matters.some((m) => m.id === goal && !m.done && m.due === null) &&
    !book.facts.progress?.some((p) => p.matterId === goal)
  )
}

function fits(lines: Line[]) {
  return (
    lines.length > 0 &&
    lines.length <= limit &&
    lines.reduce((n, l) => n + l.text.length, 0) <= 2400
  )
}

// 新发言可能是纠正。暂停时本人仍能看到上一次沿用到哪句，模型不能跳过更正读旧话。
function collect(book: Book, saved: ProjectMemory, now: number) {
  const { goal, conversation, selected, through } = saved
  const replies: Line[] = []
  for (let i = 0; i < through; i++) {
    const r = book.receipts[i]
    if (!r) return
    if (!selected.includes(r.turn.id)) continue
    const line = excerpt(book, goal, conversation, r, now)
    if (!line) return
    replies.push(line)
  }
  if (!fits(replies) || digest(book, goal, conversation, replies) !== saved.digest) return
  for (let i = through; i < book.receipts.length; i++) {
    const r = book.receipts[i]!
    if (r.turn.focus !== goal && r.matterId !== goal) continue
    const line = saved.followReplies ? excerpt(book, goal, conversation, r, now) : undefined
    if (!line?.invitation) return { replies, paused: 'review' as const, ref: null }
    if (!fits([...replies, line])) return { replies, paused: 'limit' as const, ref: null }
    replies.push(line)
  }
  const ref = 'project:' + saved.id + '.' + digest(book, goal, conversation, replies)
  return { replies, paused: null, ref }
}

export function projectMemory(book: Book, goal: string, now: number) {
  const saved = book.projectMemories?.find((m) => m.goal === goal)
  if (!saved || !canUse(book, goal)) return
  const data = collect(book, saved, now)
  if (!data?.ref) return
  return { ref: data.ref, replies: data.replies, step: data.replies.at(-1)?.step }
}

function preview({ book, revision }: Edition, goal: string, conversation: string, now: number) {
  if (!conversation.trim() || !Number.isSafeInteger(now)) return
  const saved = book.projectMemories?.find((m) => m.goal === goal)
  if (saved && saved.conversation !== conversation) return
  const data = saved && collect(book, saved, now)
  const selected = data?.replies.map((r) => r.id) ?? []
  const lines = book.receipts.flatMap((r) => excerpt(book, goal, conversation, r, now) ?? [])
  return {
    owner: book.facts.owner,
    revision,
    goal,
    conversation,
    saved: !!saved,
    followReplies: saved?.followReplies ?? false,
    paused: saved && !data ? 'source' : (data?.paused ?? null),
    resume: canUse(book, goal) ? (data?.ref ?? null) : null,
    lines: lines
      .filter((l, i) => i >= lines.length - limit || selected.includes(l.id))
      .map((l) => ({ ...l, selected: selected.includes(l.id) })),
  }
}

export async function reviewProjectMemory(
  store: Store,
  owner: string,
  goal: string,
  conversation: string,
  now: number,
) {
  return preview(await read(store, owner, now), goal, conversation, now)
}

type View = NonNullable<ReturnType<typeof preview>>

// 修改和清除只影响接下来的讨论，不撤销已经答应的约定。关闭助理后仍能清掉引用。
export async function editProjectMemory(
  store: Store,
  owner: string,
  view: View,
  choice: { selected: string[]; followReplies?: boolean } | null,
  now: number,
) {
  const edition = await read(store, owner, now)
  const { book, revision } = edition
  const { goal, conversation } = view
  const current = preview(edition, goal, conversation, now)
  if (!current || !isDeepStrictEqual(current, view)) return false
  const rest = (book.projectMemories ?? []).filter((m) => m.goal !== goal)
  if (choice === null) {
    if (!current.saved) return false
  } else {
    if (!canUse(book, goal) || !Array.isArray(choice.selected)) return false
    const lines: Line[] = current.lines
      .filter((l) => choice.selected.includes(l.id))
      .map(({ selected: _, ...l }) => l)
    if (!fits(lines) || lines.length !== choice.selected.length) return false
    rest.push({
      id: randomUUID(),
      goal,
      conversation,
      through: book.receipts.length,
      selected: lines.map((l) => l.id),
      digest: digest(book, goal, conversation, lines),
      followReplies: choice.followReplies === true,
    })
  }
  if (rest.length) book.projectMemories = rest
  else delete book.projectMemories
  if (book.stepDrafts) book.stepDrafts = book.stepDrafts.filter((d) => d.goal !== goal || !d.resume)
  return store.save(owner, revision, book)
}
