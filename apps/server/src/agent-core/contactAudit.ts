import type { Contact, State } from './actions'
import type { wakeBatch } from './durable'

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
