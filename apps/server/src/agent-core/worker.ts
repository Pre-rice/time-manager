import { isDeepStrictEqual } from 'node:util'
import type { Ask } from './agreements'
import type { Lookup } from './inquiry'
import type { ReadPublic } from './preparation'
import {
  handleIncoming,
  recoverMorning,
  read,
  reviewQueued,
  wakeBatch,
  wakeAt,
  type Store,
  type Book,
} from './durable'
import {
  modelOutages,
  recoveryFor,
  requestLimit,
  retryAt,
  suspendedService,
} from './responsibilities'
import { morningBatch } from './morning'
import { inboxStatus } from './handoff'

export type RecoveryStatus = { owner: string; service: string; epoch: number; at: number }

// 存储在写入时同步维护这个索引。扫描不需要读出每个账号的对话记录。
export function waitingServices(book: Book) {
  const services = new Set<string>()
  for (const { outage, resume } of modelOutages(book)) {
    if (!resume) continue
    if (book.modelReady?.some((r) => r.service === outage.service && r.epoch >= outage.epoch))
      continue
    services.add(outage.service)
  }
  return [...services]
}

// 只由可信的服务监测端写入该账号已恢复到的故障序号。更新索引，不直接执行任何交代。
// 通知可能先于失败回执到达，保留最后一次核验，重启时也可重放同一份状态。
export async function serviceReady(
  store: Store,
  owner: string,
  service: string,
  recoveredThrough: number,
  now: number,
  observedAt?: number,
) {
  if (!service.trim() || !Number.isSafeInteger(recoveredThrough) || recoveredThrough < 1)
    throw Error('恢复标识无效')
  const at = observedAt ?? now
  if (!Number.isSafeInteger(at) || at > now) throw Error('恢复时间无效')
  for (let i = 0; i < 3; i++) {
    const { book, revision } = await read(store, owner, now)
    // 拉取的快照只用于还在等的故障。查询期间可能已接手或再次断线。
    let epoch = recoveredThrough
    if (observedAt !== undefined) {
      epoch = 0
      for (const { outage, resume } of modelOutages(book)) {
        if (outage.service === service && outage.epoch <= recoveredThrough && resume) {
          if (outage.at > at) return false
          epoch = Math.max(epoch, outage.epoch)
        }
      }
      if (!epoch) return false
    }
    if (
      (!book.inbox.length &&
        !suspendedService(book, service, now) &&
        !book.preparations?.some(
          (p) => p.waiting?.service === service || p.step.kind === 'running',
        )) ||
      book.modelReady?.some((r) => r.service === service && r.epoch >= epoch)
    )
      return false
    if (book.modelPauses)
      book.modelPauses = book.modelPauses.filter((p) => p.service !== service || p.epoch > epoch)
    book.modelReady = [
      ...(book.modelReady ?? []).filter((r) => r.service !== service),
      { service, epoch, at },
    ]
    if (await store.save(owner, revision, book)) return true
  }
  throw Error('记录持续变化，服务恢复尚未登记')
}

// 索引只看最早时间。执行时先做已到期的单独补核，再处理可能还要问模型的整句。
// 先办队首会不断把下一条变成队首，让普通接话用掉核对其余撤回所需的额度。
export function recoveryPlan(book: Book, now = -Infinity) {
  let next: Exclude<ReturnType<typeof recoveryFor>, { kind: 'ordered' }> | undefined
  for (const i of book.inbox.keys()) {
    const plan = recoveryFor(book, i)
    if (plan.kind === 'ordered') continue
    if (plan.kind === 'scheduled' && plan.at <= now && plan.contactsOnly) return plan
    if (!next || (plan.kind === 'scheduled' && (next.kind === 'blocked' || plan.at < next.at)))
      next = plan
  }
  return next
}

export function workAt(book: Book) {
  const next = wakeAt(book)
  const plan = recoveryPlan(book)
  return plan?.kind === 'scheduled' ? Math.min(next ?? Infinity, plan.at) : next
}

// 只合读同次服务恢复中尚未补核、共用同一份名单的短消息。队首继续单独按序办理。
function companions(book: Book, first: Book['inbox'][number], now: number) {
  const peers: Book['inbox'] = []
  if (
    !first.reminderPlan ||
    first.reminderDraft ||
    first.reminderPlan.question ||
    first.reminderPlan.focus !== undefined ||
    retryAt(book, 2) > now ||
    first.alerts ||
    !first.targets ||
    first.reviewRecovery ||
    first.turn.text.length > 96 ||
    (first.requests ?? 0) + 2 > requestLimit
  )
    return peers
  // 长名单按这一批需要逐项复核的总数收缩行数，超过六十项时逐句办理。
  const size = Math.min(6, Math.floor(120 / first.targets.length))
  const start = book.inbox.indexOf(first)
  for (let i = start + 1; i < Math.min(book.inbox.length, start + size); i++) {
    const e = book.inbox[i]!
    const plan = recoveryFor(book, i)
    if (
      plan.kind !== 'scheduled' ||
      !plan.contactsOnly ||
      !plan.restored ||
      plan.at > now ||
      e.reviewRecovery ||
      e.reminderDraft ||
      e.alerts ||
      e.turn.owner !== first.turn.owner ||
      e.turn.conversation !== first.turn.conversation ||
      e.outage?.service !== first.outage?.service ||
      e.outage?.epoch !== first.outage?.epoch ||
      e.turn.text.length > 96 ||
      (e.requests ?? 0) + 2 > requestLimit ||
      !isDeepStrictEqual(e.reminderPlan, first.reminderPlan) ||
      !isDeepStrictEqual(e.targets, first.targets)
    )
      break
    peers.push(e)
  }
  return peers
}

// 每次扫描只做一件事。已到点的约定优先，恢复不能占用其执行窗口。
// 在模型请求前以版本条件登记尝试，竞争失败的进程和崩溃后重启的进程不会再用同一次额度。
export async function work(
  store: Store,
  owner: string,
  now: number,
  ask: Ask,
  clock?: () => number,
  options: { lookup?: Lookup; readPublic?: ReadPublic } | 'recovery' = {},
) {
  const { revision, book } = await store.load(owner)
  if (book.facts.owner !== owner || book.state.owner !== owner || !Number.isSafeInteger(now))
    throw Error('后台账号或时钟无效')
  if ((wakeAt(book) ?? Infinity) <= now) {
    // 索引查询后可能刚好到点。独立扫描时留给唤醒任务，避免两边同时发起查阅。
    if (options === 'recovery') return
    return wakeBatch(store, owner, now, ask, clock, options.lookup, options.readPublic)
  }
  const plan = recoveryPlan(book, now)
  if (plan?.kind !== 'scheduled' || plan.at > now) return
  const entry = book.inbox.find((e) => e.turn.id === plan.id)!
  // 排队期间，另一条收件可能已经拿到服务的禁重试时段。先改唤醒时间，保留恢复次数。
  const suspended = suspendedService(book, ask.service, now)
  if (suspended) {
    entry.outage = suspended
    await store.save(owner, revision, book)
    return
  }
  const group = morningBatch(book, now)
  if (group) {
    await recoverMorning(store, book.morning!, group, now, ask, clock)
    return
  }
  // 补核在途时即使前文办完，也留五分钟给当前进程交回结果。
  const key = plan.contactsOnly ? 'reviewRecovery' : 'recovery'
  const leased = plan.restored || plan.contactsOnly
  const peers = plan.contactsOnly && plan.restored ? companions(book, entry, now) : []
  entry[key] = {
    at: now,
    attempts: plan.attempts + 1,
    ...(leased && { reclaimAt: now + 5 }),
  }
  if (!plan.contactsOnly) delete entry.reviewRecovery
  delete entry.outage
  for (const peer of peers) {
    peer.reviewRecovery = { ...entry.reviewRecovery! }
    delete peer.outage
  }
  if (!(await store.save(owner, revision, book))) return
  // 只更新原消息。即使工作进程没有返回结果，重连仍可从收件状态和已保存的回执重建。
  const id = entry.turn.id
  if (plan.contactsOnly) {
    if (await reviewQueued(store, book, entry, now, ask, 'reviewRecovery', clock, peers)) return
  } else {
    const receipt = await handleIncoming(store, book, entry.turn, now, ask, 'recovery', clock)
    if (receipt.outcome.kind !== 'invalid' && receipt.outcome.kind !== 'queued')
      return { kind: 'receipt' as const, owner, id, text: receipt.reply }
  }
  // 已返回无效判断或仍等前文，都不是进程消失。只结束自己这一轮的接续机会。
  if (leased) {
    for (let i = 0; i < 3; i++) {
      const latest = await store.load(owner)
      const current = latest.book.inbox.find((e) => e.turn.id === id)?.[key]
      if (current?.attempts !== plan.attempts + 1 || current.reclaimAt === undefined) break
      delete current.reclaimAt
      if (await store.save(owner, latest.revision, latest.book)) break
      if (i === 2) throw Error('记录持续变化，未能结束本次恢复')
    }
  }
  const status = await inboxStatus(store, owner, clock?.() ?? now)
  const pending = status.pending.find((p) => p.id === id)
  if (!pending?.reason) return
  // 单句保留原有的逐项确认和已核实的维持原话。多句一起受阻时只概述一次。
  const issue =
    status.pending.length > 1 && status.blockedReminders.length
      ? status.summary.text
      : pending.issue
  return issue ? { kind: 'blocked' as const, owner, id, text: issue } : undefined
}
