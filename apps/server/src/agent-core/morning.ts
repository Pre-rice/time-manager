import {
  createBusinessTimeZone,
  shiftBusinessDate,
  eventOccurrenceSchema,
  type EventOccurrence,
} from '@tm/shared'
import { contactLimit, type Contact } from './actions'
import { read, schedule, type Book, type Store } from './durable'
import { submissionContactAt } from './submission'
import { submissionRows } from './submissionReview'

// 由本人确认首个当地时刻、每日窗口和结束时间。没有同意的范围就不带入。
type Rule = {
  original: string
  first: number
  until: number
  minutes: number
  calendar: boolean
  daysAhead?: number
}

const occurrence = eventOccurrenceSchema.pick({
  id: true,
  title: true,
  startAt: true,
  durationMin: true,
  cancelled: true,
  isAllDay: true,
  missingFromSource: true,
})
type CalendarInput = {
  owner: string
  checked: number
  from: number
  until: number
  incomplete: boolean
  events: Pick<EventOccurrence, keyof typeof occurrence.shape>[]
}

type Agenda = Omit<CalendarInput, 'events'> & {
  events: { title: string; start: number; end: number; allDay: boolean }[]
}

export type Morning = Rule & {
  rule: number
  owner: string
  timeZone: string
  next: number
  agenda?: Agenda
}

const date = (at: number) => new Date(at * 60000)
const minute = (d: Date) => d.getTime() / 60000
const valid = (at: number) => Number.isSafeInteger(at) && Number.isFinite(date(at).getTime())

// 按当地日历逐天推进。夏令时跳过的钟点不补发，重复钟点只取一次。
function nextStart(m: Morning, now: number, sent: boolean) {
  const zone = createBusinessTimeZone(m.timeZone)
  const { hour, minute: min } = zone.toBusinessDateTime(date(m.first))
  const today = zone.businessDate(date(now))
  for (let i = sent ? 1 : 0; i <= 2; i++) {
    const day = shiftBusinessDate(today, i)
    const range = zone.businessDayRange(day)
    let start = Math.max(m.first, minute(range.start) + hour * 60 + min)
    if (start >= minute(range.end)) continue
    const local = zone.toBusinessDateTime(date(start))
    start += (hour - local.hour) * 60 + min - local.minute
    const check = zone.toBusinessDateTime(date(start))
    if (
      check.hour !== hour ||
      check.minute !== min ||
      start < m.first ||
      start < minute(range.start) ||
      start >= minute(range.end)
    )
      continue
    if (now < Math.min(start + m.minutes, minute(range.end))) return start
  }
  return m.until
}

// 本人入口和日历适配器都以读取时的版本为准，迟到的日历不能重开已关闭的晨报。
export async function setMorning(
  store: Store,
  owner: string,
  revision: number,
  now: number,
  rule: Rule | null,
) {
  const row = await read(store, owner, now)
  if (row.revision !== revision) return false
  const { book } = row
  if (!rule) delete book.morning
  else {
    const { original, first, until, minutes, calendar, daysAhead } = rule
    if (
      typeof original !== 'string' ||
      !original.trim() ||
      ![now, first, until].every(valid) ||
      !Number.isSafeInteger(minutes) ||
      first < now ||
      until <= first ||
      minutes < 1 ||
      minutes > 1440 ||
      typeof calendar !== 'boolean' ||
      (!calendar && daysAhead === undefined) ||
      (daysAhead !== undefined &&
        (!Number.isSafeInteger(daysAhead) || daysAhead < 0 || daysAhead > 30))
    )
      throw Error('晨报约定无效')
    book.morning = {
      rule: revision,
      original,
      first,
      until,
      minutes,
      calendar,
      ...(daysAhead !== undefined && { daysAhead }),
      owner,
      timeZone: book.prefs.timeZone,
      next: first,
    }
  }
  return store.save(owner, revision, book)
}

export async function updateAgenda(
  store: Store,
  owner: string,
  revision: number,
  now: number,
  input: CalendarInput,
) {
  const row = await read(store, owner, now)
  const m = row.book.morning
  const { checked, from, until } = input
  if (
    row.revision !== revision ||
    !m?.calendar ||
    m.owner !== owner ||
    input.owner !== owner ||
    m.timeZone !== row.book.prefs.timeZone ||
    now >= m.until ||
    checked > now ||
    ![now, checked, from, until].every(valid) ||
    from >= until ||
    checked < (m.agenda?.checked ?? -Infinity) ||
    typeof input.incomplete !== 'boolean'
  )
    return false
  // 只留获准时段内的标题和时间。使用系列展开后的实际时刻，取消项仍可能出现在日历结果里。
  if (until <= m.first || from >= m.until) return false
  const agenda: Agenda = {
    owner,
    checked,
    from,
    until: Math.min(until, m.until),
    incomplete: input.incomplete,
    events: [],
  }
  const seen = new Set<string>()
  for (const event of input.events) {
    if (!occurrence.safeParse(event).success || seen.has(event.id)) return false
    seen.add(event.id)
    if (event.cancelled) continue
    const start = Date.parse(event.startAt) / 60000
    const end = start + event.durationMin
    if (!Number.isFinite(date(end).getTime())) return false
    if (end <= Math.max(from, m.first) || start >= agenda.until) continue
    if (event.missingFromSource) agenda.incomplete = true
    else
      agenda.events.push({
        title: event.title.replace(/\s+/gu, ' ').trim() || '未命名日程',
        start,
        end,
        allDay: event.isAllDay,
      })
  }
  m.agenda = agenda
  return store.save(owner, revision, row.book)
}

function activeMorning(book: Book) {
  const m = book.morning
  if (
    !m ||
    !book.prefs.allowed ||
    book.inbox.length ||
    m.owner !== book.facts.owner ||
    m.timeZone !== book.prefs.timeZone
  )
    return
  return m
}

export function morningAt(book: Book) {
  const m = activeMorning(book)
  if (!m) return
  const next = Math.max(m.next, book.facts.quietUntil ?? m.next)
  return next < m.until ? next : undefined
}

function greeting(day: string, text: string) {
  return day.slice(5) + ' 早上好。\n' + text
}

// 只使用本次快照。过窗只移到下一次，离线多日也不逐日补发。
export function takeMorning(book: Book, now: number, other: Contact[]): Contact | undefined {
  const m = book.morning
  if (!m || (morningAt(book) ?? Infinity) > now) return
  const zone = createBusinessTimeZone(m.timeZone)
  const key = zone.format(date(now), 'date')
  const sent = book.state.contacts.some((c) => c.morning?.day === key)
  m.next = nextStart(m, now, sent)
  if (now >= m.until || m.next > now) return
  const expires = Math.min(m.until, m.next + m.minutes)
  m.next = nextStart(m, now, true)
  const { text } = render(book, m, now, [
    ...other,
    ...book.state.contacts.filter((c) => c.at === now),
  ])
  if (text)
    return {
      at: now,
      morning: { day: key, rule: m.rule, expires },
      text: greeting(key, text),
      subjects: [],
    }
  return
}

function latest(book: Book, now: number, c: Contact) {
  const m = activeMorning(book)
  if (
    !m ||
    m.rule !== c.morning?.rule ||
    now >= m.until ||
    createBusinessTimeZone(m.timeZone).format(date(now), 'date') !== c.morning.day
  )
    return
  return render(
    book,
    m,
    now,
    book.state.contacts.filter((p) => p.at === c.at),
  )
}

// 延迟交接只能交出原文。重启后按当下授权和资料重新生成，错过窗口或内容改变都不发旧稿。
export function stillCurrent(book: Book, now: number, c: Contact) {
  if (!c.morning || now >= c.morning.expires) return false
  const current = latest(book, now, c)
  return !!current?.text && greeting(c.morning.day, current.text) === c.text
}

// 当天打开时重算，不能让过期的催促、已取消的课或撤回的授权随历史消息重现。
export function currentMorning(book: Book, now: number, c: Contact, revision: number) {
  const current = latest(book, now, c)
  const day = c.morning!.day
  if (!current?.text) return { text: day + ' 的晨报。' }
  return {
    text: day.slice(5) + ' 晨报 · 按现有记录更新\n' + current.text,
    defer: current.options.map((o) => ({
      ...o,
      owner: book.facts.owner,
      batch: c.batch!,
      revision,
    })),
  }
}

type Option = { matterId: string; title: string; due: number; deadline: string; before: number }
type Choice = Option & { owner: string; batch: string; revision: number }

// 只接受本人从当天晨报选定的一项。恢复原提醒不等于新增一次定时询问。
export async function deferFromMorning(
  store: Store,
  owner: string,
  choice: Choice,
  now: number,
  until: number,
) {
  const { book, revision } = await read(store, owner, now)
  if (choice.owner !== owner || choice.revision !== revision || !valid(until) || until <= now)
    return false
  const contact = book.state.contacts.find(
    (c) => c.morning && c.batch === choice.batch && c.at <= now,
  )
  if (!contact) return false
  const { matterId } = choice
  const option = currentMorning(book, now, contact, revision).defer?.find(
    (o) => o.matterId === matterId,
  )
  if (
    !option ||
    option.title !== choice.title ||
    option.due !== choice.due ||
    option.deadline !== choice.deadline ||
    option.before !== choice.before ||
    until >= option.before
  )
    return false
  const { facts } = book
  facts.stoppedSubmissions = [
    ...(facts.stoppedSubmissions ?? []).filter((s) => s.matterId !== matterId),
    { matterId, chosenAt: now, until, morning: choice.batch },
  ]
  facts.version++
  schedule(book, now, true)
  return store.save(owner, revision, book)
}

function render(book: Book, m: Morning, now: number, other: Contact[]) {
  const zone = createBusinessTimeZone(m.timeZone)
  const day = zone.businessDate(date(now))
  const today = zone.businessDayRange(day)
  const time = (at: number) => zone.format(date(at)).slice(0, 16)
  const clock = (at: number) => time(at).slice(11)
  const lines: string[] = []
  const options: Option[] = []
  if (m.calendar) {
    const a = m.agenda
    const end = minute(today.end)
    if (!a || a.owner !== m.owner || a.checked > now || a.from > now || a.until <= now) {
      lines.push('今天的日历还没核实。')
    } else {
      const events = a.events
        .filter((e) => e.end > now && e.start < end)
        .sort((a, b) => a.start - b.start)
      lines.push('今日日程（' + time(a.checked).slice(5) + ' 核对）')
      for (const e of events) {
        const span = e.allDay
          ? '全天'
          : (e.start < now ? '进行中' : clock(e.start)) +
            ' 至 ' +
            (e.end >= end ? time(e.end).slice(5) : clock(e.end))
        lines.push(span + '  ' + e.title)
      }
      if (a.incomplete || a.until < end) lines.push('部分日程未能核实。')
      else if (!events.length) lines.push('这份日历里今天没有后续安排。')
    }
  }
  if (m.daysAhead !== undefined) {
    const end = minute(zone.businessDayRange(shiftBusinessDate(day, m.daysAhead)).end)
    const deadlines: string[] = []
    for (const r of submissionRows(book, now, time)) {
      const id = r.matterId
      if (
        (r.evidence.period?.ended ?? r.evidence.checked ?? now) > now ||
        r.due === null ||
        r.due >= end ||
        r.expired ||
        r.platform === '已提交' ||
        r.hold ||
        (r.reported?.status === 'submitted' && !r.mismatch) ||
        (submissionContactAt(book.facts, id) ?? Infinity) > now ||
        contactLimit(book.facts, [id], now) ||
        other.some((c) => c.subjects.some((s) => s.id === id))
      )
        continue
      const when = r.due < minute(today.end) ? '今天 ' + clock(r.due) : time(r.due).slice(5)
      const item = book.facts.matters.find((m) => m.id === id)
      const submission = item?.submission
      if (
        submission &&
        r.platform === '未提交' &&
        !r.mismatch &&
        !r.evidence.period &&
        book.school?.courses.some((c) => c.courseId === submission.courseId && c.warn)
      ) {
        const before = submission.alert?.remindAt ?? r.due
        if (before > now + 1)
          options.push({ matterId: id, title: r.title, due: r.due, deadline: r.deadline, before })
      }
      const note = r.mismatch
        ? '，你说已交，平台仍显示未交，请核对回执'
        : r.platform === '未核实'
          ? '，上次记录，待核实'
          : r.reported?.status === 'finished'
            ? '，已写完，提交待确认'
            : ''
      deadlines.push(
        when +
          ' ' +
          r.deadline +
          '  ' +
          r.title.replace(/\s+/gu, ' ') +
          note +
          (r.range ? '（' + r.range.slice(5) + ' 记录）' : ''),
      )
    }
    if (deadlines.length) lines.push('eLearning 作业时限', ...deadlines)
    else if (!book.school && !book.schoolList) lines.push('作业信息还没核实。')
  }
  return { text: lines.join('\n'), options }
}
