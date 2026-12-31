import { createHash } from 'node:crypto'
import {
  check,
  contactLimit,
  lastProactiveInvitation,
  optionalInvitation,
  recentContactPositions,
  type Contact,
  type State,
} from './actions'
import { contactBatches, deliveryBasis } from './contactAudit'
import { morningDelivery } from './morning'
import { sharedExcerpts } from './preparation'
import { waitingFor, type Book, type Edition } from './durable'
import { describeAlert, submissionContactAt, submissionMismatch } from './submission'
import { alertHistory, pendingSubmissions } from './submissionContact'

export type Address = { owner: string; batch: string }
export type Packet = Address & { parts: { position: number; text: string }[] }
export type Received = Address & { at: number; positions: number[]; digest: string }
export type Continuity = { revision: number; parts: Record<number, string> }
export type DeliveryState = Edition & {
  continuity?: Continuity | null
  queuedRevision: number
  seen: boolean
  received: Received[]
}

// 仅适用于能核对每次接收、按账号与批次内分项去重的接收端。缺少记录不能解释为未收到。
// enqueue 与业务存档同写。accept 原子核对待办、业务版本、未读、本分钟和已有记录，
// 追加本次实际接收的分项。finish 核对完整记录再结清，不能以调用成功代替接收记录。
export type Delivery = {
  enqueue(owner: string, revision: number, book: Book, batch: string): Promise<boolean>
  pending(): Promise<Address[]>
  load(key: Address): Promise<DeliveryState | undefined>
  // 接收时原子更新账号最近接收分钟。可选邀请须在同次写入中排除刚收到的其他联系。
  accept(
    packet: Packet,
    revision: number,
    minute: number,
    previous: Received[],
    optional: boolean,
  ): Promise<boolean>
  finish(key: Address, revision: number, receipts: Received[]): Promise<boolean>
}

export function receiptFor({ owner, batch, parts }: Packet, at: number): Received {
  const positions = parts.map((p) => p.position)
  const digest = createHash('sha256')
    .update(JSON.stringify([owner, batch, at, parts.map((p) => [p.position, p.text])]))
    .digest('hex')
  return { owner, batch, at, positions, digest }
}

// 延迟后只允许仍能独立核实的分项。新提醒接管了同一作业时，不再交出前一版。
function eligibility(book: Book, now: number, unchanged: boolean) {
  const { facts, prefs } = book
  if (!prefs.allowed) return () => '关闭' as const
  const quiet = (facts.quietUntil ?? now) > now
  const held = new Set(pendingSubmissions(book, waitingFor(book), now))
  const alerts = alertHistory(book, now)
  return ({ contact: c, position }: { contact: Contact; position: number }) => {
    const id = c.subjects[0]?.id
    if (c.morning) return quiet ? '关闭' : morningDelivery(book, now, c)
    if (c.alert && alerts.replies.has(position)) return '关闭'
    if (id && (c.alert || (c.checkIn && !unchanged)) && alerts.conflicts(id)) return '关闭'
    if (unchanged && now === c.at && !quiet) return '交出'
    if (!id || c.subjects.length !== 1) return '关闭'
    // 只恢复有原始依据的独立约定。资料只交原分钟，询问可以用完约好的时段。
    if (c.checkIn || c.share) {
      if (contactLimit(facts, [id], now)) return '关闭'
      if (c.checkIn && now >= (c.checkInEnd ?? c.at)) return '关闭'
      if (unchanged) return c.checkIn ? '交出' : '关闭'
      if (
        !c.deliveryBasis ||
        c.deliveryBasis !== deliveryBasis(book, c) ||
        facts.progress?.some((p) => p.matterId === id) ||
        book.state.contacts
          .slice(position)
          .some((p) => p.batch !== c.batch && p.subjects.some((s) => s.id === id))
      )
        return '关闭'
      if (c.share)
        return now === c.at &&
          !facts.watches?.some((w) => w.matterId === id) &&
          sharedExcerpts(book, id, position, now)
          ? '交出'
          : '关闭'
      return facts.checkIns?.some((q) => q.matterId === id) ? '关闭' : '交出'
    }
    const match = alerts.match(id, position)
    if (!match?.current) return '关闭'
    const { item } = match
    // 同一状态重新查新不改写原批次，接收记录仍须按登记时的原文对账。
    const evidence = c.alertEvidence
    if (
      evidence &&
      (!Number.isSafeInteger(evidence.checked) ||
        evidence.checked > c.at ||
        evidence.checked > item.submission!.checked!)
    )
      return '关闭'
    // 已交自报仍阻止催交。只有同一条自报与较新的平台记录仍冲突，才恢复原改期警示。
    const mismatch = c.mismatch ? submissionMismatch(facts, item) : undefined
    if (c.mismatch || facts.progress?.some((p) => p.matterId === id && p.status === 'submitted')) {
      if (
        !c.rescheduled ||
        c.reminded !== false ||
        !mismatch ||
        !evidence ||
        mismatch.turn !== c.mismatch ||
        mismatch.latest !== evidence.report ||
        mismatch.reported >= evidence.checked
      )
        return '关闭'
      mismatch.checked = evidence.checked
    }
    // 只恢复仍可完整独立表述的原文，不能让依赖同批排期说明的半句单独送出。
    const prior = book.state.contacts
      .slice(0, position - 1)
      .findLast((p) => p.alert && p.subjects[0]?.id === id)
    if (
      describeAlert(
        item,
        {
          fresh: prior?.alert !== c.alert,
          remind: !!c.reminded,
          evidence,
        },
        mismatch,
      ) !== c.text
    )
      return '关闭'
    // 永久停联已从 activeReminders 排除。未判断完的交代和有期限的暂停不能结清其余分项。
    if (quiet || held.has(id) || (submissionContactAt(facts, id) ?? Infinity) > now) return '等候'
    return contactLimit(facts, [id], now) ? '关闭' : '交出'
  }
}

// 只给新入队的询问和资料登记依据。以后每次业务写入只能删减旧项，
// 缺一版记录也不从最新快照补造。上一版记录必须从存储读取，不能取自调用方传入的业务快照。
export function continueDelivery(
  book: Book,
  revision: number,
  pending: Record<string, number>,
  previous: Continuity | null,
  batch?: string,
): Continuity {
  const parts: Record<number, string> = {}
  if (previous?.revision === revision) {
    const decisions = new Map<number, ReturnType<typeof eligibility>>()
    for (const [index, basis] of Object.entries(previous.parts)) {
      const position = Number(index)
      const contact = book.state.contacts[position - 1]
      if (
        !contact?.batch ||
        !Object.hasOwn(pending, contact.batch) ||
        !basis ||
        contact.deliveryBasis !== basis ||
        !(contact.checkIn || contact.share)
      )
        continue
      // 存储时只排除已知失效项。实际交出时再按接收时钟核对期限。
      const decide = decisions.get(contact.at) ?? eligibility(book, contact.at, false)
      decisions.set(contact.at, decide)
      if (decide({ contact, position }) === '交出') parts[position] = basis
    }
  }
  if (batch && !Object.hasOwn(pending, batch)) {
    book.state.contacts.forEach((c, i) => {
      if (c.batch === batch && c.deliveryBasis && (c.checkIn || c.share))
        parts[i + 1] = c.deliveryBasis
    })
  }
  return { revision: revision + 1, parts }
}

type Entries = { contact: Contact; position: number }[]
function verifiedBatch(
  entries: Entries | undefined,
  key: Address,
  received: Received[],
  now: number,
) {
  const at = entries?.[0]?.contact.at
  if (
    !entries ||
    at === undefined ||
    !Number.isSafeInteger(at) ||
    at > now ||
    entries.some((e) => e.contact.at !== at)
  )
    throw Error('无法核实待交接批次')
  const packet = (parts: typeof entries): Packet => ({
    ...key,
    parts: parts.map(({ contact, position }) => ({ position, text: contact.text })),
  })
  if (!Array.isArray(received)) throw Error('无法确认接收端记录')
  const sent = new Map<number, number>()
  let last = at
  for (const receipt of received) {
    if (!receipt || !Array.isArray(receipt.positions)) throw Error('无法确认接收端记录')
    const original = entries.filter((e) => receipt.positions.includes(e.position))
    if (
      !original.length ||
      receipt.owner !== key.owner ||
      receipt.batch !== key.batch ||
      !Number.isSafeInteger(receipt.at) ||
      receipt.at < last ||
      receipt.at > now ||
      receipt.positions.length !== original.length ||
      receipt.positions.some((p, i) => p !== original[i]!.position || sent.has(p)) ||
      receiptFor(packet(original), receipt.at).digest !== receipt.digest
    )
      throw Error('接收记录与原批次不符')
    last = receipt.at
    for (const p of receipt.positions) sent.set(p, receipt.at)
  }
  return { entries, packet, sent }
}

// 仅用已结清的记录解释交接。接收端尚未对账时，即使收件箱为空也不能断言没有接收。
export function confirmedDelivery(
  entries: Entries | undefined,
  key: Address,
  confirmed: Record<string, Received[]> | undefined,
  now: number,
) {
  if (!confirmed || !Object.hasOwn(confirmed, key.batch)) return
  try {
    return verifiedBatch(entries, key, confirmed[key.batch]!, now).sent
  } catch {
    // 历史交接无法核实，不能妨碍今天的到点约定。交接入口仍会报告错误。
    return
  }
}

export function contactDelivery(sent: Map<number, number> | undefined, position: number) {
  const at = sent?.get(position)
  if (!sent) return { status: '未核实' as const }
  if (at === undefined) return { status: '接收端未接收' as const }
  return { status: '接收端已接收' as const, at }
}

export type ContactEvidence = {
  delivery: ReturnType<typeof contactDelivery>
  acknowledged: boolean | undefined
  pending?: true
}

// 近期联系按分项记接收，按整批记本人确认。最后一次主动邀请可能早于这几条联系。
export function invitationEvidence(
  state: State,
  now: number,
  confirmed: Record<string, Received[]>,
  seen: Record<string, number>,
) {
  const { contacts } = state
  const last = lastProactiveInvitation(state)
  const { recent, earlier } = recentContactPositions(contacts, now)
  const positions = [...earlier, ...recent]
  if (last) {
    const position = contacts.lastIndexOf(last) + 1
    if (!positions.includes(position)) positions.push(position)
  }
  return contactEvidence(state, now, confirmed, seen, positions)
}

export function contactEvidence(
  state: State,
  now: number,
  confirmed: Record<string, Received[]>,
  seen: Record<string, number>,
  positions: Iterable<number>,
  pending?: Record<string, number>,
) {
  const { contacts } = state
  const { groups } = contactBatches(state)
  const batches = new Map<string, ReturnType<typeof confirmedDelivery>>()
  const facts = new Map<number, ContactEvidence>()
  for (const position of positions) {
    const c = contacts[position - 1]!
    if (!c.batch || !Number.isSafeInteger(c.at) || c.at > now) continue
    const { batch } = c
    if (!batches.has(batch))
      batches.set(
        batch,
        confirmedDelivery(groups.get(batch), { owner: state.owner, batch }, confirmed, now),
      )
    const at = Object.hasOwn(seen, batch) ? seen[batch] : undefined
    const acknowledged =
      at === undefined
        ? false
        : Number.isSafeInteger(at) && at >= c.at && at <= now
          ? true
          : undefined
    facts.set(position, {
      delivery: contactDelivery(batches.get(batch), position),
      acknowledged,
      ...(pending && Object.hasOwn(pending, batch) && { pending: true }),
    })
  }
  return facts
}

// 先逐份核实接收记录，再考虑其余分项。一次尝试最多成功交出一次，后续只对账。
export async function transfer(delivery: Delivery, key: Address, clock: () => number) {
  let accepted: string | undefined
  // 接收与结清各自限三次条件写入。最后一次冲突后仍要读回，另一进程可能已办完。
  let sends = 0
  let checks = 0
  for (;;) {
    const state = await delivery.load(key)
    if (!state) return
    const { book, revision, queuedRevision, received } = state
    const now = clock()
    if (
      book.facts.owner !== key.owner ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(queuedRevision) ||
      queuedRevision > revision ||
      queuedRevision < 1
    )
      throw Error('交接账号、版本或时间不符')
    check(book.state, book.facts, now)
    const group = contactBatches(book.state).groups.get(key.batch)
    const { entries, packet, sent } = verifiedBatch(group, key, received, now)
    if (accepted && !received.some((r) => r.digest === accepted)) throw Error('无法确认接收端记录')
    const decide = eligibility(book, now, revision === queuedRevision)
    let waiting = false
    const parts = entries.filter((entry) => {
      if (state.seen || sent.has(entry.position)) return false
      if (state.lastReceivedAt === now && optionalInvitation(entry.contact)) return false
      // 两次写入之间可能撤销又重授。缺少逐版记录时，只允许直接相邻的快照。
      const { contact: c, position } = entry
      if (
        (c.checkIn || c.share) &&
        revision > queuedRevision + 1 &&
        (state.continuity?.revision !== revision ||
          state.continuity.parts[position] !== c.deliveryBasis)
      )
        return false
      const decision = decide(entry)
      if (decision === '等候') waiting = true
      return decision === '交出'
    })
    if (!parts.length) {
      if (waiting) return
      if (++checks > 3) break
      if (await delivery.finish(key, revision, received)) return
      continue
    }
    if (accepted) return
    if (++sends > 3) break
    const outgoing = packet(parts)
    const optional = parts.some(({ contact }) => optionalInvitation(contact))
    if (await delivery.accept(outgoing, revision, now, received, optional))
      accepted = receiptFor(outgoing, now).digest
  }
  throw Error('交接尚未核实，保留待处理批次')
}
