import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { read, type Book, type Edition, type Receipt, type Store } from './durable'

// 每个项目至多一份。只存原话的定位与校验，不复制聊天正文，不写入联系许可。
export type ProjectMemory = {
  goal: string
  conversation: string
  id: string
  through: number
  reviewing?: true
  selected: (string | { id: string; part: [number, number] })[]
  digest: string
  followReplies: boolean
}

type Line = {
  id: string
  at: number
  text: string
  invitation?: string
  step?: string
  part?: [number, number]
}

function selectedText(line: Line) {
  return line.part ? line.text.slice(...line.part) : line.text
}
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

function fits(lines: Line[], reviewing = false) {
  return (
    (reviewing || lines.length > 0) &&
    lines.length <= limit &&
    lines.reduce((n, l) => n + selectedText(l).length, 0) <= 2400
  )
}

// 新发言可能是纠正。暂停时本人仍能看到上一次沿用到哪句，模型不能跳过更正读旧话。
function collect(book: Book, saved: ProjectMemory, now: number) {
  const { goal, conversation, selected, through } = saved
  const replies: Line[] = []
  for (let i = 0; i < through; i++) {
    const r = book.receipts[i]
    if (!r) return
    const choice = selected.find((c) => (typeof c === 'string' ? c : c.id) === r.turn.id)
    if (choice === undefined) continue
    const line = excerpt(book, goal, conversation, r, now)
    if (!line) return
    if (typeof choice !== 'string') {
      if (!Array.isArray(choice.part) || choice.part.length !== 2) return
      const [start, end] = choice.part
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start >= end ||
        end > line.text.length
      )
        return
      line.part = choice.part
    }
    replies.push(line)
  }
  // 复核过程中可以整批都不留。哪怕只剩一条直接回复，也要等本人看完才能重启跟随。
  if (!fits(replies, saved.reviewing) || digest(book, goal, conversation, replies) !== saved.digest)
    return
  for (let i = through; i < book.receipts.length; i++) {
    const r = book.receipts[i]!
    if (r.turn.focus !== goal && r.matterId !== goal) continue
    const line =
      saved.followReplies && !saved.reviewing
        ? excerpt(book, goal, conversation, r, now)
        : undefined
    if (!line?.invitation) return { replies, paused: 'review' as const, ref: null, from: i }
    if (!fits([...replies, line])) return { replies, paused: 'limit' as const, ref: null, from: i }
    replies.push(line)
  }
  if (saved.reviewing) return
  const ref = 'project:' + saved.id + '.' + digest(book, goal, conversation, replies)
  return { replies, paused: null, ref }
}

export function projectMemory(book: Book, goal: string, now: number) {
  const saved = book.projectMemories?.find((m) => m.goal === goal)
  if (!saved || !canUse(book, goal)) return
  const data = collect(book, saved, now)
  if (!data?.ref) return
  const replies = data.replies.map((line) => ({
    at: line.at,
    text: selectedText(line),
    ...(line.step && { step: line.step }),
    ...(line.part && { excerpt: true as const }),
  }))
  return { ref: data.ref, replies, step: replies.at(-1)?.step }
}

function preview(
  { book, revision }: Edition,
  goal: string,
  conversation: string,
  now: number,
  earlier?: number,
  pendingLimit = limit,
) {
  if (!conversation.trim() || !Number.isSafeInteger(now)) return
  const saved = book.projectMemories?.find((m) => m.goal === goal)
  if (saved && saved.conversation !== conversation) return
  const data = saved && collect(book, saved, now)
  const selected = new Map(data?.replies.map((r) => [r.id, r]))
  // 从第一句尚未核对的话接起。只给最近十二句会把中间的改口跳过去。
  const lines: Line[] = []
  let through = book.receipts.length
  const pending: string[] = []
  let outside = false
  let lastOutside = 0
  for (const [i, r] of book.receipts.entries()) {
    if (r.turn.focus !== goal && r.matterId !== goal) continue
    const line = selected.get(r.turn.id) ?? excerpt(book, goal, conversation, r, now)
    const waiting = data?.paused && i >= data.from
    if (!line) {
      if (waiting) outside = true
      if (r.at <= now) lastOutside = lines.length
      continue
    }
    if (waiting) {
      if (pending.length === pendingLimit) {
        through = i
        break
      }
      pending.push(line.id)
    }
    lines.push(line)
  }
  // 默认只核对新话和已选依据。第一次建立或来源失效时，从最近一批开始。
  const visible = new Set([...selected.keys(), ...pending])
  const history = lines.filter((l) => !visible.has(l.id))
  const batches = Math.min(earlier ?? (data ? 0 : 1), Math.ceil(history.length / limit))
  const remaining = Math.max(0, history.length - batches * limit)
  const first = history[remaining]
  const start = first ? lines.indexOf(first) : lines.length
  const view = {
    earlier: batches,
    remaining,
    owner: book.facts.owner,
    more: through < book.receipts.length,
    // 找回旧话时，后面若有看不到的同项目发言，需要本人明确跳过。
    outside: outside || lastOutside > start,
    pending,
    revision,
    goal,
    conversation,
    saved: !!saved,
    followReplies: saved?.followReplies ?? false,
    paused: saved && !data ? 'source' : (data?.paused ?? null),
    resume: canUse(book, goal) ? (data?.ref ?? null) : null,
    lines: lines
      .filter((l, i) => i >= start || visible.has(l.id))
      .map((l) => ({ ...l, selected: selected.has(l.id) })),
  }
  return { view, through }
}

export async function reviewProjectMemory(
  store: Store,
  owner: string,
  goal: string,
  conversation: string,
  now: number,
) {
  return preview(await read(store, owner, now), goal, conversation, now)?.view
}

type View = NonNullable<ReturnType<typeof preview>>['view']

function checkedPage(edition: Edition, view: View, now: number) {
  if (!Number.isSafeInteger(view.earlier) || view.earlier < 0 || !Array.isArray(view.pending))
    return
  const count = Math.max(1, Math.ceil(view.pending.length / limit)) * limit
  const page = preview(edition, view.goal, view.conversation, now, view.earlier, count)
  return page && isDeepStrictEqual(page.view, view) ? page : undefined
}

// 向前找旧话或向后读完改口，保留中间的原文。翻阅不推进复核，也不把旧话交给模型。
export async function expandProjectMemory(
  store: Store,
  owner: string,
  view: View,
  direction: 'earlier' | 'later',
  now: number,
) {
  const edition = await read(store, owner, now)
  if (!checkedPage(edition, view, now)) return
  const { goal, conversation, earlier, pending } = view
  if (direction === 'earlier' && view.remaining)
    return preview(edition, goal, conversation, now, earlier + 1, Math.max(limit, pending.length))
      ?.view
  if (direction === 'later' && view.more)
    return preview(edition, goal, conversation, now, earlier, pending.length + limit)?.view
  return
}

// 修改和清除只影响接下来的讨论，不撤销已经答应的约定。关闭助理后仍能清掉引用。
export async function editProjectMemory(
  store: Store,
  owner: string,
  view: View,
  choice: { selected: string[]; followReplies?: boolean; skipOutside?: boolean } | null,
  now: number,
) {
  const edition = await read(store, owner, now)
  const { book, revision } = edition
  const { goal, conversation } = view
  const page = checkedPage(edition, view, now)
  if (!page) return false
  const current = page.view
  let lines: Line[] = []
  if (choice === null) {
    if (!current.saved) return false
  } else {
    if (
      !canUse(book, goal) ||
      !Array.isArray(choice.selected) ||
      (current.outside && choice.skipOutside !== true)
    )
      return false
    lines = current.lines
      .filter((l) => choice.selected.includes(l.id))
      .map(({ selected: _, ...l }) => l)
    if (lines.length !== choice.selected.length || !fits(lines, current.more)) return false
  }
  saveSelection(
    book,
    goal,
    conversation,
    lines,
    choice?.followReplies === true,
    choice ? page.through : book.receipts.length,
  )
  return store.save(owner, revision, book)
}

function saveSelection(
  book: Book,
  goal: string,
  conversation: string,
  lines: Line[],
  followReplies: boolean,
  through: number,
) {
  const rest = (book.projectMemories ?? []).filter((m) => m.goal !== goal)
  if (lines.length || through < book.receipts.length) {
    rest.push({
      id: randomUUID(),
      goal,
      conversation,
      through,
      ...(through < book.receipts.length && { reviewing: true as const }),
      selected: lines.map(({ id, part }) => (part ? { id, part } : id)),
      digest: digest(book, goal, conversation, lines),
      followReplies,
    })
  }
  if (rest.length) book.projectMemories = rest
  else delete book.projectMemories
  if (book.stepDrafts) book.stepDrafts = book.stepDrafts.filter((d) => d.goal !== goal || !d.resume)
}

// 本人撤去所引原话或选留其中一段。只记位置，整条来源仍参与校验。
export function reviseCitation(
  book: Book,
  goal: string,
  ref: string,
  position: number,
  keep: string | null,
  now: number,
) {
  const saved = book.projectMemories?.find((m) => m.goal === goal)
  if (!saved || !canUse(book, goal)) return false
  const memory = collect(book, saved, now)
  if (
    !memory?.ref ||
    memory.ref !== ref ||
    !Number.isSafeInteger(position) ||
    !memory.replies[position - 1]
  )
    return false
  if (keep === null) memory.replies.splice(position - 1, 1)
  else {
    const line = memory.replies[position - 1]!
    const text = selectedText(line)
    if (typeof keep !== 'string' || !keep.trim() || keep === text || /\p{Surrogate}/u.test(keep))
      return false
    const index = text.indexOf(keep)
    if (index === -1 || index !== text.lastIndexOf(keep)) return false
    const start = (line.part?.[0] ?? 0) + index
    line.part = [start, start + keep.length]
  }
  saveSelection(
    book,
    goal,
    saved.conversation,
    memory.replies,
    saved.followReplies,
    book.receipts.length,
  )
  return true
}
