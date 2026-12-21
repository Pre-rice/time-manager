import type { Ask } from './agreements'
import type { Lookup } from './inquiry'
import type { ReadPublic } from './preparation'
import { handleIncoming, read, wake, wakeAt, type Store, type Book } from './durable'
import { independent, recoveryFor } from './responsibilities'
import { inboxStatus } from './handoff'

// 只由可信的服务监测端写入该账号已恢复到的故障序号。更新索引，不直接执行任何交代。
// 通知可能先于失败回执到达，保留最后一次核验，重启时也可重放同一份状态。
export async function serviceReady(
  store: Store,
  owner: string,
  service: string,
  epoch: number,
  now: number,
) {
  if (!service.trim() || !Number.isSafeInteger(epoch) || epoch < 1) throw Error('恢复标识无效')
  for (let i = 0; i < 3; i++) {
    const { book, revision } = await read(store, owner, now)
    if (
      !book.inbox.length ||
      book.modelReady?.some((r) => r.service === service && r.epoch >= epoch)
    )
      return false
    book.modelReady = [
      ...(book.modelReady ?? []).filter((r) => r.service !== service),
      { service, epoch, at: now },
    ]
    if (await store.save(owner, revision, book)) return true
  }
  throw Error('记录持续变化，服务恢复尚未登记')
}

// 单位为分钟。首轮留给收件进程，之后在两个不同时间点各补一次。
// 每份可单独处理的收件各自记账。已经给出澄清问题的回执不在收件箱里。
export function recoveryPlan(book: Book) {
  let next: ReturnType<typeof recoveryFor> | undefined
  for (const [i, entry] of book.inbox.entries()) {
    if (i && !independent(book, i)) continue
    const plan = recoveryFor(entry, book)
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

// 每次扫描只做一件事。已到点的约定优先，恢复不能占用其执行窗口。
// 在模型请求前以版本条件登记尝试，竞争失败的进程和崩溃后重启的进程不会再用同一次额度。
export async function work(
  store: Store,
  owner: string,
  now: number,
  ask: Ask,
  clock?: () => number,
  lookup?: Lookup,
  readPublic?: ReadPublic,
) {
  const { revision, book } = await store.load(owner)
  if (book.facts.owner !== owner || book.state.owner !== owner || !Number.isSafeInteger(now))
    throw Error('后台账号或时钟无效')
  if ((wakeAt(book) ?? Infinity) <= now) {
    const text = await wake(store, owner, now, ask, clock, lookup, readPublic)
    return text ? { kind: 'contact' as const, owner, text } : undefined
  }
  const plan = recoveryPlan(book)
  if (plan?.kind !== 'scheduled' || plan.at > now) return
  const entry = book.inbox.find((e) => e.turn.id === plan.id)!
  // 恢复信号只有一次。领取后若进程消失，五分钟后还能从存档接续一次。
  // 接续本身不再设置期限，重做判断仍逐次扣费，不能借故障循环重试。
  entry.recovery = {
    at: now,
    attempts: plan.attempts + 1,
    ...(plan.restored && { reclaimAt: now + 5 }),
  }
  delete entry.outage
  if (!(await store.save(owner, revision, book))) return
  const receipt = await handleIncoming(store, book, entry.turn, now, ask, 'worker', clock)
  // 只更新原消息。即使工作进程没有返回结果，重连仍可从收件状态和已保存的回执重建。
  const id = entry.turn.id
  if (receipt.outcome.kind !== 'invalid' && receipt.outcome.kind !== 'queued')
    return { kind: 'receipt' as const, owner, id, text: receipt.reply }
  // 已返回无效判断或仍等前文，都不是进程消失。只结束自己这一轮的接续机会。
  if (plan.restored) {
    for (let i = 0; i < 3; i++) {
      const latest = await store.load(owner)
      const current = latest.book.inbox.find((e) => e.turn.id === id)?.recovery
      if (current?.attempts !== entry.recovery.attempts || current.reclaimAt === undefined) break
      delete current.reclaimAt
      if (await store.save(owner, latest.revision, latest.book)) break
      if (i === 2) throw Error('记录持续变化，未能结束本次恢复')
    }
  }
  const status = await inboxStatus(store, owner, clock?.() ?? now)
  const issue = status.pending.find((p) => p.id === id)?.issue
  return issue ? { kind: 'blocked' as const, owner, id, text: issue } : undefined
}
