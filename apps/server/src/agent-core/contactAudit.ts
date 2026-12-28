import type { Contact, State } from './actions'
import type { Book, wakeBatch } from './durable'
import { createHash } from 'node:crypto'

// 询问登记后会从日程移除。保留当时的对象、原话和收件进度，避免靠相似的现有约定补发。
// 资料还要绑定原委托的整份判断，不能只比较摘录。遇到本人在途消息不跨版本恢复。
export function deliveryBasis(book: Book, c: Contact) {
  if ((!c.checkIn && !c.share) || book.inbox.length || book.ahead?.length) return
  const id = c.subjects[0]?.id
  const item = book.facts.matters.find((m) => m.id === id)
  if (!item || c.subjects.length !== 1) return
  const share = c.share
  const job = share && book.preparations?.find((p) => p.grant === share.grant)
  if (share && (!share.confirmation || !job?.reading || !job.scope)) return
  return createHash('sha256')
    .update(
      JSON.stringify([
        book.facts.owner,
        book.prefs.timeZone,
        book.receipts.length,
        c.batch,
        c.at,
        c.text,
        id,
        item.title,
        item.due,
        c.checkIn,
        c.checkInTopic,
        c.checkInEnd,
        share?.grant,
        share?.confirmation,
        job?.reading?.digest,
        job?.scope?.sources,
        job?.scope?.reads,
        job?.scope?.until,
      ]),
    )
    .digest('hex')
}

export type Observation = NonNullable<Awaited<ReturnType<typeof wakeBatch>>> & { at: number }

export function contactBatches(state: State) {
  const groups = new Map<string, { contact: Contact; position: number }[]>()
  let untraceable = 0
  for (const [i, part] of state.contacts.entries()) {
    if (!part.batch) {
      untraceable++
      continue
    }
    const group = groups.get(part.batch) ?? []
    group.push({ contact: part, position: i + 1 })
    groups.set(part.batch, group)
  }
  return { groups, untraceable }
}

// 输入同一账号的存档与独立捕获的后台返回。仅核对交接，不推断用户已读，不提供补发正文。
export function auditContacts(state: State, observations: Observation[]) {
  const { groups, untraceable } = contactBatches(state)
  const seen = new Map<string, Observation[]>()
  let unexpected = 0
  for (const event of observations) {
    if (event.owner !== state.owner || !groups.has(event.batch)) {
      unexpected++
      continue
    }
    const events = seen.get(event.batch) ?? []
    events.push(event)
    seen.set(event.batch, events)
  }
  const batches = Array.from(groups, ([batch, entries]) => {
    const parts = entries.map((e) => e.contact)
    const at = parts[0]!.at
    const text = parts.map((p) => p.text).join('\n\n')
    const results = (seen.get(batch) ?? []).map((e) => ({
      at: e.at,
      matches:
        e.text === text &&
        Number.isSafeInteger(e.at) &&
        e.at >= at &&
        parts.every((p) => p.at === at),
    }))
    return { batch, at, matters: parts.flatMap((p) => p.subjects.map((s) => s.id)), results }
  })
  return { batches, unexpected, untraceable }
}
