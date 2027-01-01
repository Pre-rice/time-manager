import type { Book, Receipt, Turn } from './durable'
import { missingContacts } from './submissionContact'
import { wholeQuestion, type Outcome } from './checkIn'
import { simpleControl, mentionedMatters, pendingScope } from './turnReading'

// 首轮与两次恢复共享额度。常见的复合交代需核对提醒、补缺、查阅和剩余对话。
export const requestLimit = 12

// 独立核心的压力试验值。恢复积压时，限制同一账号在一分钟和滚动一天内的判断数。
// 只保留最近一天额度所需的登记时间，按分钟升序。跨零点、切换时区都不重置。
export const recoveriesPerMinute = requestLimit
export const recoveriesPerDay = 8 * requestLimit

export function retryAt(book: Book, requests: 1 | 2 = 1) {
  const times = book.retryMinutes ?? []
  const minute = times.at(requests - 1 - recoveriesPerMinute)
  const day = times.at(requests - 1 - recoveriesPerDay)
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
    // 可选的绝对分钟，表示适配器明确要求在此之前不要再次请求。
    readonly retryAfter?: number,
  ) {
    super('判断服务暂不可用')
    if (!service.trim() || !Number.isSafeInteger(epoch) || epoch < 1) throw Error('故障标识无效')
    if (retryAfter !== undefined && !Number.isSafeInteger(retryAfter)) throw Error('重试时刻无效')
  }
}

type Outage = NonNullable<Book['inbox'][number]['outage']>
export function restoredAt(book: Book, fault: Outage) {
  return book.modelReady?.find(
    (r) => r.service === fault.service && r.epoch >= fault.epoch && r.at >= fault.at,
  )?.at
}

// 明确的等待期限属于账号和服务，办完原话或终止委托不会使服务提前恢复。
// 每个服务只留最新一次。并发报告同一次中断时不能缩短已经承诺的等待时间。
export function rememberPause(book: Book, outage: Outage) {
  const { service, epoch, retryAfter, at } = outage
  if (
    retryAfter === undefined ||
    retryAfter <= at ||
    book.modelReady?.some((r) => r.service === service && r.epoch >= epoch)
  )
    return
  const prior = book.modelPauses?.find((p) => p.service === service)
  if (prior && prior.epoch > epoch) return
  const same = prior?.epoch === epoch ? prior : undefined
  if (same && same.at >= at && same.retryAfter >= retryAfter) return
  book.modelPauses = [
    ...(book.modelPauses ?? []).filter((p) => p.service !== service && p.retryAfter > at),
    {
      service,
      epoch,
      at: Math.max(at, same?.at ?? at),
      retryAfter: Math.max(retryAfter, same?.retryAfter ?? retryAfter),
    },
  ]
  return true
}

// 收件和资料判断都可能先遇到停服。已无余量的任务仍能证明停服，但不用为它查询恢复状态。
export function* modelOutages(book: Book) {
  for (const outage of book.modelPauses ?? []) yield { outage, resume: false }
  for (const { outage, requests } of book.inbox)
    if (outage) yield { outage, resume: (requests ?? 0) < requestLimit }
  for (const p of book.preparations ?? [])
    if (p.waiting)
      yield {
        outage: p.waiting,
        resume:
          (p.step.kind === 'decide' || p.step.kind === 'verify') &&
          p.decisions < p.limit &&
          book.facts.grants.some((g) => g.id === p.grant),
      }
}

// 仅在服务明确拒绝受理的时段共享故障。超时、单次中断、未知路由都不能压住另一条首轮判断。
export function suspendedService(book: Book, service: string | undefined, now: number) {
  if (!service) return
  const ready = book.modelReady?.find((r) => r.service === service)
  let latest: Outage | undefined
  for (const { outage } of modelOutages(book)) {
    if (outage.service !== service || outage.at > now || (ready && ready.epoch >= outage.epoch))
      continue
    if (
      !latest ||
      outage.epoch > latest.epoch ||
      (outage.epoch === latest.epoch &&
        (outage.retryAfter ?? -Infinity) > (latest.retryAfter ?? -Infinity))
    )
      latest = outage
  }
  return latest?.retryAfter !== undefined && latest.retryAfter > now ? latest : undefined
}

// 整句仍按原顺序接话。队尾只可提前补核尚缺的提醒，不借用整句的两次恢复。
export function recoveryFor(book: Book, index: number) {
  const entry = book.inbox[index]!
  const review = !!missingContacts(entry)?.length
  if (index && !review && !independent(book, index)) return { kind: 'ordered' } as const
  const key = index && review ? 'reviewRecovery' : 'recovery'
  const recovery = entry[key]
  const { attempts, at } = recovery ?? { attempts: 0, at: entry.at }
  const id = entry.turn.id
  const scope = key === 'reviewRecovery' ? { contactsOnly: true as const } : {}
  const blocked = { kind: 'blocked', id, attempts, ...scope } as const
  if ((entry.requests ?? 0) >= requestLimit) return blocked
  const fault = entry.outage
  const ready = fault && restoredAt(book, fault)
  const restored = ready !== undefined
  const paused = recovery?.limitedUntil
  // 同一条队尾收件只为首次补核提供一次退出接续。再中断仍可等前文办完。
  const reclaim = scope.contactsOnly && attempts > 1 ? undefined : recovery?.reclaimAt
  // 已知服务中断时，队尾等可信恢复信号，不为每条积压再探测两遍。
  if (
    !restored &&
    paused === undefined &&
    reclaim === undefined &&
    (scope.contactsOnly ? fault || attempts >= 1 : attempts >= 2)
  )
    return blocked
  // 补核期间前文可能办完。等原进程交回结果或到期后再从队首接续。
  const lease = !index && review ? entry.reviewRecovery?.reclaimAt : undefined
  const planned = Math.max(
    entry.at,
    lease ?? ready ?? paused ?? reclaim ?? at + (attempts ? 4 : 1),
    restored ? -Infinity : (fault?.retryAfter ?? -Infinity),
  )
  const next = Math.max(planned, retryAt(book))
  return {
    kind: 'scheduled',
    id,
    attempts,
    at: next,
    ...scope,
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
    turn.replyToTiming ||
    turn.replyToInvitation ||
    turn.replyToAlert !== undefined
  )
    return
  const item = book.facts.matters.find((m) => m.id === id)
  if (
    !item?.title.trim() ||
    book.preparations?.some((p) => p.matterId === id && p.step.kind !== 'end')
  )
    return
  if (mentionedMatters(book, turn.text, id).size !== 1) return
  return item.title
}

// 只允许整句新增或取消一项询问。判断后还要核对操作、完整问句和停止条件。
export function singleRequest(text: string, title: string, outcome?: Outcome) {
  const question = wholeQuestion(text)
  if (question)
    return (
      !outcome ||
      (outcome.kind === 'add' &&
        outcome.question.questionQuote === question &&
        outcome.question.stop === 'none')
    )
  const body = text.trim().replace(/。$/, '')
  const action = body.startsWith(title) ? body.slice(title.length) : body
  return (
    simpleControl.exec(action)?.[1] === '问' &&
    (!outcome || (outcome.kind === 'stop' && outcome.basis === 'cancel'))
  )
}

export function independent(book: Book, index: number) {
  const entry = book.inbox[index]
  const slot = entry?.independent
  if (!slot || slot.deferred || !index) return false
  const id = entry.turn.focus
  if (!id || slot.title !== independentTitle(book, entry.turn)) return false
  if (slot.verify && !singleRequest(entry.turn.text, slot.title)) return false
  // 只保存收件时可核对的事项。当前是否能办随前文的完成而变化，不把一次等待锁死。
  return book.inbox.slice(0, index).every((prior) => {
    if (
      prior.signal ||
      prior.quoted ||
      prior.turn.replyToTiming ||
      prior.turn.replyToInvitation ||
      prior.turn.replyToAlert !== undefined ||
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

// 收件和本人直接操作共用同一条时间线。同一分钟内也按写入顺序排列。
export function nextPosition(book: Book) {
  return book.receipts.length + (book.ahead?.length ?? 0) + book.inbox.length
}

export function completeTurn(book: Book, index: number, receipt: Receipt) {
  const pending = book.inbox[index]!
  // 旧存档可能只在待办消息上有停服期限。
  if (pending.outage) rememberPause(book, pending.outage)
  book.inbox.splice(index, 1)
  delete receipt.independent
  delete receipt.reviewRecovery
  delete receipt.reminderDraft
  delete receipt.outage
  if (receipt.recovery) delete receipt.recovery.reclaimAt
  recordReceipt(book, receipt, index ? pending.independent!.position : book.receipts.length)
}

// 回执可以立即交给本人，但只有前文齐全时才成为下一轮可见的话题。
export function recordReceipt(book: Book, receipt: Receipt, position = nextPosition(book)) {
  if (position > book.receipts.length) {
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

export function confirmHead(
  book: Book,
  now: number,
  reply: string,
  extra: Pick<Receipt, 'matterId' | 'alerts' | 'controls'>,
  outcome: Receipt['outcome'] = { kind: 'none', reply: '' },
) {
  const entry = book.inbox[0]!
  completeTurn(book, 0, {
    turn: entry.turn,
    at: entry.at,
    version: entry.version,
    ...(entry.requests !== undefined && { requests: entry.requests }),
    ...(entry.recovery && { recovery: entry.recovery }),
    ...(entry.superseded && { superseded: entry.superseded }),
    ...extra,
    reply,
    outcome,
    contactCount: book.state.contacts.length,
    confirmedAt: now,
  })
}
