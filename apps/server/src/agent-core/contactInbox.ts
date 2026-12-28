import { createHash } from 'node:crypto'
import { createBusinessTimeZone } from '@tm/shared'
import { check, type Contact } from './actions'
import { contactBatches } from './contactAudit'
import { confirmedDelivery, type Received } from './delivery'
import { waitingFor, type Book, type Edition } from './durable'
import { sharedExcerpts } from './preparation'
import { submissionContactAt } from './submission'
import { activeReminders, pendingSubmissions, sameContact } from './submissionContact'
import { submissionRows } from './submissionReview'

// 已读单独保存。按业务版本写入首次确认时间，不能推进业务版本或覆盖其他批次。
export type ContactStore = {
  load(
    owner: string,
  ): Promise<Edition & { seen: Record<string, number>; confirmed?: Record<string, Received[]> }>
  mark(owner: string, revision: number, batch: string, now: number): Promise<number | undefined>
}

type Reference = { owner: string; batch: string; view: string }

function describe(book: Book, now: number) {
  const { facts } = book
  const zone = createBusinessTimeZone(book.prefs.timeZone)
  const time = (minute: number) => zone.format(new Date(minute * 60000)).slice(0, 16)
  const rows = new Map(submissionRows(book, now, time).map((r) => [r.matterId, r]))
  const targets = activeReminders(book, now, true)
  const held = new Set(pendingSubmissions(book, waitingFor(book)))
  const titles = new Map(facts.matters.map((m) => [m.id, m.title]))

  // 历史只说明当时的联系缘由。原文可能含已失效的催促、建议或不再允许打开的资料。
  return ({ contact: c, position }: { contact: Contact; position: number }) => {
    const subject = c.subjects[0]
    if (c.share) {
      const material = subject && sharedExcerpts(book, subject.id, position, now)
      return material
        ? { kind: '资料转达', text: c.text }
        : { kind: '资料转达', text: '这份资料已不可查看。' }
    }
    if (c.alert && subject) {
      const { id } = subject
      const row = rows.get(id)
      const basis = c.basis
      const title = titles.get(id)
      const label = title ? '「' + title + '」' : ''
      const kind = c.rescheduled ? '提交时间变更' : '提交提醒'
      const note = (state: string) => ({ kind, text: label + state + '。' })
      if (
        !book.prefs.allowed ||
        facts.stoppedSubmissions?.some((s) => s.matterId === id && s.until === undefined)
      )
        return note('提醒已停止')
      if (held.has(id) || (submissionContactAt(facts, id) ?? Infinity) > now)
        return note('提醒暂缓')
      if (row?.platform === '已提交') return note('上次核实时已提交')
      if (row?.expired) return note('记录的时限已过')
      if (
        !row ||
        basis?.kind !== 'submission' ||
        basis.target.matterId !== id ||
        position <= (book.alertResets?.[id] ?? 0) ||
        !targets?.some((t) => sameContact(t, basis.target))
      )
        return note('原提醒已不适用')
      const limit =
        row.due === null ? '时限待核实' : '上次记录的' + row.deadline + '时间为 ' + time(row.due)
      const { due, assessment } = row.evidence
      const early = row.deadline === '入口关闭' && due !== null ? '，早于应交时间 ' + time(due) : ''
      const exam =
        assessment !== null && assessment !== due ? '，教务考核时间为 ' + time(assessment) : ''
      const changed = row.due !== subject.due ? '时限有变，' : ''
      const status = row.platform === '未核实' ? '提交状态未核实' : row.range + ' 核实时显示未提交'
      const report = row.reported?.status === 'submitted' ? '你说已交，' : ''
      return {
        kind,
        text: `「${row.title}」${changed}${limit}${early}${exam}（${report}${status}）。`,
        matterId: id,
        due: row.due,
      }
    }
    const kind = c.checkIn
      ? '进度询问'
      : c.invitation
        ? '项目邀请'
        : c.notice
          ? '任务通知'
          : c.signal
            ? '消息核对'
            : '安排回顾'
    const names = c.subjects.map((s) => titles.get(s.id)).filter(Boolean)
    if (!names.length) return { kind, text: '原事项已不可查看。' }
    const title = names.join('、')
    if (c.checkIn && c.checkInTopic) {
      const topic = { progress: '的进展', finished: '是否完成', submitted: '是否提交' }[
        c.checkInTopic
      ]
      return { kind, text: '当时询问了「' + title + '」' + topic + '。' }
    }
    return { kind, text: title }
  }
}

async function history(store: ContactStore, owner: string, now: number) {
  const { book, revision, seen, confirmed } = await store.load(owner)
  if (book.facts.owner !== owner) throw new Error('账号不符')
  if (!Number.isSafeInteger(now)) throw new Error('无效的回看时间')
  check(book.state, book.facts, now)
  const { groups, untraceable } = contactBatches(book.state)
  const render = describe(book, now)
  function show(batch: string) {
    const entries = groups.get(batch)!
    const at = entries[0]!.contact.at
    if (!Number.isSafeInteger(at) || at > now || entries.some((e) => e.contact.at !== at))
      throw new Error('联系批次时间不符')
    const contents = entries.map(render)
    // 本人确认的是所见内容。接收端事后完成对账，不应作废手里的确认凭据。
    const view = createHash('sha256')
      .update(JSON.stringify([owner, batch, at, contents]))
      .digest('hex')
    const sent = confirmedDelivery(entries, { owner, batch }, confirmed, now)
    const parts = contents.map((part, i) => {
      const receivedAt = sent?.get(entries[i]!.position)
      const delivery = !sent
        ? { status: '未核实' as const }
        : receivedAt === undefined
          ? { status: '接收端未接收' as const }
          : { status: '接收端已接收' as const, at: receivedAt }
      return { ...part, delivery }
    })
    const seenAt = Object.hasOwn(seen, batch) ? seen[batch]! : null
    return { reference: { owner, batch, view }, at, parts, seenAt }
  }
  return { revision, groups, show, untraceable }
}

// 取回不算本人确认，也不算后台按时交接。
export async function openContacts(store: ContactStore, owner: string, now: number) {
  const { groups, show, untraceable } = await history(store, owner, now)
  const batches = Array.from(groups.keys(), show).reverse()
  return { batches, untraceable, unconfirmed: batches.filter((b) => b.seenAt === null).length }
}

// 仅供可信的本人操作。确认时重新核对实际展示的分项，业务写入竞争后重新读取。
export async function confirmContact(
  store: ContactStore,
  owner: string,
  reference: Reference,
  now: number,
) {
  const { owner: account, batch, view } = reference
  if (account !== owner) return
  for (let attempt = 0; attempt < 2; attempt++) {
    const { revision, groups, show } = await history(store, owner, now)
    if (!groups.has(batch)) return
    const item = show(batch)
    if (item.reference.view !== view) return
    if (item.seenAt !== null) return item.seenAt
    const at = await store.mark(owner, revision, batch, now)
    if (at !== undefined) return at
  }
  return undefined
}
