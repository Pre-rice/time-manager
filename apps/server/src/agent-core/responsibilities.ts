import type { Book, Receipt, Turn } from './durable'
import { boundary, matchingTerms } from './openMandates'
import { pendingScope } from './turnReading'

type Pending = Book['inbox'][number]

// 首轮与两次恢复共享额度。常见的复合交代需核对提醒、补缺、查阅和剩余对话。
export const requestLimit = 12

export function recoveryFor(entry: Pending) {
  const { attempts, at } = entry.recovery ?? { attempts: 0, at: entry.at }
  const id = entry.turn.id
  if (attempts >= 2 || (entry.requests ?? 0) >= requestLimit)
    return { kind: 'blocked', id, attempts } as const
  return { kind: 'scheduled', id, attempts, at: at + (attempts ? 4 : 1) } as const
}

// 指定事项只限定能操作谁。另一句是否提到了别的事，不能只看它是从哪个页面发来的。
function isolatedFocus(book: Book, turn: Turn) {
  if (!turn.focus || turn.conversation || pendingScope(book, turn.text, turn.focus).size !== 1)
    return false
  const clauses = turn.text
    .split(boundary)
    .map((c) => c.trim())
    .filter(Boolean)
  const title = book.facts.matters.find((m) => m.id === turn.focus)?.title
  return (
    !!title &&
    clauses.length === 1 &&
    matchingTerms(clauses[0]!, [{ id: turn.focus, lines: [title] }])[0]!.terms.length > 0
  )
}

// 只考虑从事项本身单独发起的交代。主对话、承接答复和在办查阅仍需原来的上下文。
export function independentTitle(book: Book, turn: Turn, earlier: Pending[]) {
  const id = turn.focus
  if (
    !id ||
    !earlier.length ||
    turn.conversation ||
    turn.replyToCheckIn ||
    turn.replyToSignal ||
    turn.replyToTiming
  )
    return
  const item = book.facts.matters.find((m) => m.id === id)
  if (
    !item?.title.trim() ||
    book.preparations?.some((p) => p.matterId === id && p.step.kind !== 'end')
  )
    return
  if (pendingScope(book, turn.text, id).size !== 1) return
  for (const prior of earlier) {
    if (prior.signal || prior.quoted || prior.turn.replyToTiming || prior.independent?.deferred)
      return
    if (prior.turn.focus && prior.turn.focus !== id && !isolatedFocus(book, prior.turn)) return
    const scope = pendingScope(book, prior.turn.text, prior.turn.focus, true)
    if (!scope.size || (scope.has(id) && !(prior.independent && prior.turn.focus === id))) return
  }
  return item.title
}

export function independent(book: Book, index: number) {
  const entry = book.inbox[index]
  const slot = entry?.independent
  if (!slot || slot.deferred || !index) return false
  const earlier = book.inbox.slice(0, index)
  // 同一事项先后收下的交代仍有依赖，前一句办完才轮到后一句。
  return (
    !earlier.some((p) => p.turn.focus === entry.turn.focus) &&
    slot.title === independentTitle(book, entry.turn, earlier)
  )
}

export function receiptFor(book: Book, id: string) {
  return (
    book.receipts.find((r) => r.turn.id === id) ??
    book.ahead?.find((r) => r.receipt.turn.id === id)?.receipt
  )
}

// 回执可以立即交给本人，但只有前文齐全时才成为下一轮可见的话题。
// 位置代表收件顺序，同一分钟收下多条也不依赖完成先后或系统时间。
export function completeTurn(book: Book, index: number, receipt: Receipt) {
  const pending = book.inbox[index]!
  book.inbox.splice(index, 1)
  delete receipt.independent
  if (index > 0) {
    const position = pending.independent!.position
    book.ahead ??= []
    book.ahead.push({ position, receipt })
    book.ahead.sort((a, b) => a.position - b.position)
    return
  }
  book.receipts.push(receipt)
  while (book.ahead?.[0]?.position === book.receipts.length)
    book.receipts.push(book.ahead.shift()!.receipt)
  if (!book.ahead?.length) delete book.ahead
}
