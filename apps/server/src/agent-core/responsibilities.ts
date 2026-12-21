import type { Book, Receipt, Turn } from './durable'
import { pendingScope } from './turnReading'

type Pending = Book['inbox'][number]

// 首轮与两次恢复共享额度。常见的复合交代需核对提醒、补缺、查阅和剩余对话。
export const requestLimit = 12

// 独立核心的压力试验值。恢复积压时，限制同一账号在一分钟和滚动一天内的判断数。
// 只保留最近一天额度所需的登记时间，按分钟升序。跨零点、切换时区都不重置。
export const recoveriesPerMinute = requestLimit
export const recoveriesPerDay = 8 * requestLimit

export function retryAt(book: Book) {
  const times = book.retryMinutes ?? []
  const minute = times.at(-recoveriesPerMinute)
  const day = times.at(-recoveriesPerDay)
  return Math.max(
    minute === undefined ? -Infinity : minute + 1,
    day === undefined ? -Infinity : day + 1440,
  )
}

// 由服务适配器标记一次中断。序号按账号和服务分别维护，跨重启单调递增。
export class ModelUnavailable extends Error {
  constructor(
    readonly service: string,
    readonly epoch: number,
  ) {
    super('判断服务暂不可用')
    if (!service.trim() || !Number.isSafeInteger(epoch) || epoch < 1) throw Error('故障标识无效')
  }
}

export function recoveryFor(entry: Pending, book: Book) {
  const { attempts, at } = entry.recovery ?? { attempts: 0, at: entry.at }
  const id = entry.turn.id
  const blocked = { kind: 'blocked', id, attempts } as const
  if ((entry.requests ?? 0) >= requestLimit) return blocked
  const fault = entry.outage
  const restored =
    fault &&
    book.modelReady?.find(
      (r) => r.service === fault.service && r.epoch >= fault.epoch && r.at >= fault.at,
    )
  const paused = entry.recovery?.limitedUntil
  const reclaim = entry.recovery?.reclaimAt
  if (!restored && paused === undefined && reclaim === undefined && attempts >= 2) return blocked
  const planned = restored?.at ?? paused ?? reclaim ?? at + (attempts ? 4 : 1)
  const next = Math.max(planned, retryAt(book))
  return {
    kind: 'scheduled',
    id,
    attempts,
    at: next,
    ...(restored && { restored: true as const }),
    ...(next > planned || paused !== undefined ? { limited: true as const } : {}),
  } as const
}

// 只考虑从事项本身单独发起的交代。主对话、承接答复和在办查阅仍需原来的上下文。
export function independentTitle(book: Book, turn: Turn) {
  const id = turn.focus
  if (
    !id ||
    !book.inbox.length ||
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
  return item.title
}

export function independent(book: Book, index: number) {
  const entry = book.inbox[index]
  const slot = entry?.independent
  if (!slot || slot.deferred || !index) return false
  const id = entry.turn.focus
  if (!id || slot.title !== independentTitle(book, entry.turn)) return false
  // 只保存收件时可核对的事项。当前是否能办随前文的完成而变化，不把一次等待锁死。
  return book.inbox.slice(0, index).every((prior) => {
    if (
      prior.signal ||
      prior.quoted ||
      prior.turn.replyToTiming ||
      prior.independent?.deferred ||
      prior.turn.focus === id
    )
      return false
    const scope = pendingScope(book, prior.turn.text, prior.turn.focus, true)
    return scope.size > 0 && !scope.has(id)
  })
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
  delete receipt.outage
  if (receipt.recovery) delete receipt.recovery.reclaimAt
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
