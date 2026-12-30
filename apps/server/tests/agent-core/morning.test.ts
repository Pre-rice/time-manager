import { applyExceptions, expandOccurrences } from '@tm/shared/recurrence'
import { expect, it, vi } from 'vitest'
import { confirmContact, openContacts } from '../../src/agent-core/contactInbox'
import { receiptFor, transfer } from '../../src/agent-core/delivery'
import type { Store } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { deferFromMorning, setMorning, updateAgenda } from '../../src/agent-core/morning'
import { work, workAt } from '../../src/agent-core/worker'
import { review } from '../../src/agent-core/review'
import { fresh, memory, monday } from './direct'
import { assessment, blank, coverage, feed, sample, task } from './evidence'
import { experiment, local } from './experiment'
import { later, owner, school, together, update } from './mixedWeek'
import { saved } from './recovery'
import { at } from './week'

const first = at(2, 8)
const until = at(5, 0)
const rule = {
  first,
  until,
  original: '每天早八点报今天的日程和未来三天作业，一小时后就不用报了。',
  minutes: 60,
  calendar: true,
  daysAhead: 3,
}
const date = (t: number) => new Date(t * 60000)
const event = (title: string, t: number, durationMin = 60) => ({
  id: title,
  title,
  startAt: date(t).toISOString(),
  durationMin,
  cancelled: false,
  isAllDay: false,
  missingFromSource: false,
})
const agenda = {
  owner,
  checked: monday,
  from: monday,
  until,
  incomplete: false,
  events: [event('实验课', at(2, 9), 90)],
}
const version = async (s: Store) => (await s.load(owner)).revision
async function enable(s: Store, settings: Parameters<typeof setMorning>[4] = rule, now = monday) {
  expect(await setMorning(s, owner, await version(s), now, settings)).toBe(true)
}
async function refresh(s: Store, input = agenda, now = input.checked) {
  expect(await updateAgenda(s, owner, await version(s), now, input)).toBe(true)
}
const noModel = async () => {
  throw Error('不应询问模型')
}

it('使用展开后的实际时刻和取消标记，核对全天、跨夜、已结束和来源缺失，只留所需字段', async () => {
  const s = memory(blank())
  await enable(s, { ...rule, daysAhead: 0 })
  const series = expandOccurrences(
    {
      id: 'lab',
      rrule: 'RRULE:FREQ=DAILY;COUNT=2',
      startAt: date(at(2, 9)).toISOString(),
      durationMin: 60,
      tzid: 'Asia/Shanghai',
    },
    { start: date(monday), end: date(until) },
  )
  const { occurrences } = applyExceptions(
    series,
    series.map(({ recurrenceAt }, i) => ({
      recurrenceAt,
      cancelled: i === 0,
      id: String(i),
      startAt: date(at(2, 15)),
      durationMin: 90,
    })),
  )
  const lab = occurrences.map(({ recurrenceAt, cancelled, startAt, durationMin }) => ({
    ...event('实验课', startAt.getTime() / 60000, durationMin),
    id: recurrenceAt.toISOString(),
    cancelled,
    description: '私人备注',
  }))
  await refresh(s, {
    ...agenda,
    events: [
      ...lab,
      event('晨跑', at(2, 7)),
      event('值班', at(1, 22), 660),
      { ...event('校庆', at(2, 0), 1440), isAllDay: true },
      event('长途车', at(2, 20), 1800),
      { ...event('旧日程', at(2, 11)), missingFromSource: true },
      event('明天的课', at(3, 8)),
    ],
  })
  const ask = vi.fn(noModel)
  const result = await Promise.all([work(s, owner, first, ask), work(s, owner, first, ask)])
  expect(result.filter(Boolean)).toHaveLength(1)
  const text = result.find(Boolean)!.text
  expect(text).toContain('进行中 至 09:00  值班')
  expect(text).toContain('全天  校庆')
  expect(text.match(/实验课/g)).toHaveLength(1)
  expect(text).toContain('15:00 至 16:30  实验课')
  expect(text).toContain('20:00 至 12-17 02:00')
  expect(text).toContain('部分日程未能核实')
  expect(text).not.toMatch(/旧日程|明天的课|晨跑/)
  expect(JSON.stringify((await saved(s)).morning)).not.toMatch(/私人备注|旧日程|晨跑/)
  expect(ask).not.toHaveBeenCalled()
  expect(workAt(await saved(s))).toBe(at(3, 8))
})

it('日历不能串号、倒流、擅自扩大范围或用撤回前的在途更新重开晨报', async () => {
  const s = memory(blank())
  expect(workAt(await saved(s))).toBeNull()
  await enable(s, { ...rule, calendar: false })
  expect(await updateAgenda(s, owner, await version(s), monday, agenda)).toBe(false)
  await enable(s)
  await refresh(s, { ...agenda, checked: monday + 1 })
  const rev = await version(s)
  for (const data of [
    agenda,
    { ...agenda, checked: first },
    { ...agenda, checked: monday + 2, owner: 'other' },
    { ...agenda, checked: monday + 2, events: [...agenda.events, ...agenda.events] },
  ])
    expect(await updateAgenda(s, owner, rev, monday + 2, data)).toBe(false)
  await enable(s, null, monday + 3)
  expect(await updateAgenda(s, owner, rev, first, { ...agenda, checked: first })).toBe(false)
  expect((await saved(s)).morning).toBeUndefined()
  expect(await work(s, owner, first, noModel)).toBeUndefined()
})

it.each(['无日历', '覆盖不全', '完整空日历'])('没有后续日程和未能核实要区分 · %s', async (mode) => {
  const s = memory(blank())
  const { daysAhead, ...onlyCalendar } = rule
  await enable(s, onlyCalendar)
  if (mode !== '无日历')
    await refresh(s, { ...agenda, events: [], until: mode === '覆盖不全' ? first + 30 : until })
  const { text } = (await work(s, owner, first, noModel))!
  expect(text).not.toMatch(/作业/)
  if (mode === '完整空日历') expect(text).toContain('没有后续安排')
  else {
    expect(text).toContain('核实')
    expect(text).not.toContain('没有后续安排')
  }
})

it.each([0, 30, 60, 1440 * 2 + 10, 1440 * 2 + 60])(
  '安静期和离线后不补过期晨报，重设当天也只一次 · %i 分钟',
  async (delay) => {
    const b = blank()
    b.facts.quietUntil = first + 30
    const s = memory(b)
    await enable(s)
    const now = first + delay
    expect(workAt(await saved(s))).toBe(first + 30)
    const result = await work(s, owner, now, noModel)
    const ready = delay === 30 || delay === 2890
    expect(!!result).toBe(ready)
    if (ready) {
      await enable(s, { ...rule, first: now }, now)
      expect(await work(s, owner, now, noModel)).toBeUndefined()
    }
    expect(workAt(await saved(s))).toBe(
      delay === 0 ? first + 30 : delay <= 60 ? at(3, 8, ready ? 30 : 0) : null,
    )
  },
)

it.each([
  ['2027-03-13T13:00Z', '2027-03-14T12:00Z'],
  ['2027-03-13T07:30Z', '2027-03-15T06:30Z'],
  ['2027-11-06T05:30Z', '2027-11-07T05:30Z'],
])('夏令时按当地钟点，跳过不存在的时刻，重叠时段不重复 · %s', async (a, b) => {
  const start = Date.parse(a) / 60000
  const next = Date.parse(b) / 60000
  const book = blank()
  book.prefs.timeZone = 'America/New_York'
  const s = memory(book)
  await enable(s, { ...rule, first: start, until: next + 3000 })
  expect(await work(s, owner, start, noModel)).toBeDefined()
  expect(workAt(await saved(s))).toBe(next)
  expect(await work(s, owner, next, noModel)).toBeDefined()
  expect(await work(s, owner, next + 60, noModel)).toBeUndefined()
})

it.each(['写完', '自报已交', '平台已交', '暂停', '前瞻不足', '入口先关', '同刻另有催交'])(
  '晨报单独核对作业依据，不抵扣催交 · %s',
  async (mode) => {
    const b = blank()
    const id = matterId(task)
    if (mode === '写完' || mode === '自报已交')
      b.facts.progress = [
        {
          turn: '本人',
          matterId: id,
          at: monday,
          status: mode === '写完' ? 'finished' : 'submitted',
          blocks: [],
        },
      ]
    if (mode === '暂停') b.facts.stoppedSubmissions = [{ matterId: id, turn: '本人' }]
    const s = memory(b)
    await feed(s, task)
    await feed(s, {
      ...sample,
      submitted: mode === '平台已交',
      lock: mode === '入口先关' ? at(3, 11) : sample.lock,
    })
    if (mode === '同刻另有催交')
      await feed(s, {
        ...coverage,
        warn: null,
        reminder: { original: '提前58小时提醒我交论文', lead: sample.due - first },
      })
    await enable(s, { ...rule, daysAhead: mode === '前瞻不足' ? 1 : 3 })
    await refresh(s)
    await work(s, owner, first, noModel)
    const parts = (await saved(s)).state.contacts
    const report = parts.find((c) => c.morning)!
    expect(report.subjects).toEqual([])
    expect(report.reminded).toBeUndefined()
    if (mode === '写完') expect(report.text).toContain('已写完，提交待确认')
    else if (mode === '入口先关') expect(report.text).toContain('12-16 11:00 入口关闭')
    else expect(report.text).not.toContain('期末论文')
    if (mode === '同刻另有催交') {
      expect(parts).toHaveLength(2)
      expect(parts[0]).toMatchObject({ reminded: true, batch: report.batch })
    }
  },
)

it('已经说过周三再聊的论文不能借晨报提前打扰', async () => {
  const { store } = together()
  await school(store)
  await enable(store)
  await refresh(store)
  const msg = await work(store, owner, first, noModel)
  expect(msg?.text).toContain('实验课')
  expect(msg?.text).not.toContain('期末论文')
})

it('只授权作业时不接受日历，普通回顾也看不到晨报正文', async () => {
  const s = await prepared()
  await work(s, owner, first, noModel)
  const { state, facts } = await saved(s)
  expect(state.contacts[0]?.text).toContain('实验课')
  const decide = vi.fn(async () => ({ kind: 'quiet', reason: '无需联系' }))
  await review({ ...state, next: first + 1 }, facts, first + 1, decide)
  expect(decide).toHaveBeenCalledOnce()
  expect(JSON.stringify(decide.mock.calls)).not.toContain('实验课')
  await enable(s, { ...rule, first: at(3, 8), calendar: false }, first + 1)
  expect(await updateAgenda(s, owner, await version(s), first + 1, agenda)).toBe(false)
  const next = await work(s, owner, at(3, 8), noModel)
  expect(next?.text).toContain('期末论文')
  expect(next?.text).not.toMatch(/日历|日程|实验课/)
})

it.each(['总开关', '变更时区', '在途收件'])('晨报不能绕过 %s', async (mode) => {
  const b = blank()
  const s = memory(b)
  await enable(s)
  const { book, revision } = await s.load(owner)
  if (mode === '总开关') book.prefs.allowed = false
  if (mode === '变更时区') book.prefs.timeZone = 'Asia/Tokyo'
  if (mode === '在途收件')
    book.inbox.push({
      at: first,
      version: book.facts.version,
      turn: { owner, id: 'reply', text: '先别提醒了' },
    })
  await s.save(owner, revision, book)
  expect(await work(s, owner, first, noModel)).toBeUndefined()
  expect((await saved(s)).state.contacts).toEqual([])
})

async function prepared() {
  const store = memory(blank())
  await feed(store, task)
  await feed(store, sample)
  await feed(store, {
    ...coverage,
    reminder: { original: '提前一小时提醒我交论文', lead: 60 },
  })
  await enable(store)
  await refresh(store)
  return store
}

it.skipIf(!local)('两份同名作业只暂缓本人选中的那份，后续明确停联优先于改期', async () => {
  const s = await prepared()
  const other = { ...task, assignmentId: '另一份', exam: { ...task.exam, examId: '另一次考核' } }
  await feed(s, other)
  await feed(s, { ...sample, assignmentId: other.assignmentId, due: at(4, 12) })
  const { db } = await experiment()
  await db.seed(await saved(s))
  const store = db.queuedStore
  await work(store, owner, first, noModel)
  const page = await openContacts(db.contacts, owner, first)
  const part = page.batches[0]!.parts[0]!
  if (!('defer' in part) || !part.defer) throw Error('没有晨报选项')
  expect(part.defer).toHaveLength(2)
  const id = matterId(task)
  const chosen = part.defer.find((o) => o.matterId === id)!
  expect(await deferFromMorning(store, owner, chosen, first, later)).toBe(true)
  await feed(store, assessment, first + 1)
  await feed(store, { ...assessment, exam: other.exam }, first + 1)
  await work(store, owner, first + 1, noModel)
  const { book, revision } = await store.load(owner)
  expect(book.state.contacts.filter((c) => c.alert).map((c) => c.subjects[0]?.id)).toEqual([
    matterId(other),
  ])
  book.facts.stoppedSubmissions = [{ matterId: id, turn: '本人明确停联' }]
  book.facts.version++
  await store.save(owner, revision, book)
  await feed(store, update, update.checked)
  await work(store, owner, update.checked, noModel)
  expect((await saved(store)).state.contacts.some((c) => c.alert && c.subjects[0]?.id === id)).toBe(
    false,
  )
})

it.skipIf(!local).each(['照旧', '应交提前', '入口提前', '已交', '关闭晨报', '催交提前'])(
  '三天按实际唤醒，确认晨报不改变跟进、改期和催交 · %s',
  async (mode) => {
    const { db, restart } = await experiment()
    await db.seed(await saved(await prepared()))
    const s = db.queuedStore
    let now = monday
    const clock = () => now
    const channel = db.delivery(clock)
    async function through(end: number) {
      for (let i = 0; i < 24; i++) {
        const next = workAt(await saved(s))
        if (next === null || next > end) {
          now = end
          return
        }
        now = Math.max(now, next)
        const msg = await work(s, owner, now, noModel)
        if (msg?.kind === 'contact') await transfer(channel, msg, clock)
      }
      throw Error('后台唤醒没有收敛')
    }
    await through(first)
    const page = await openContacts(db.contacts, owner, now)
    const morning = page.batches[0]!
    expect(morning.parts[0]!.text).toContain('实验课')
    const part = morning.parts[0]!
    expect(part.text).toContain('12-17 18:00 应交')
    if (!('defer' in part) || !part.defer?.length) throw Error('没有可选择的暂缓对象')
    const choice = part.defer[0]!
    expect(await confirmContact(db.contacts, owner, morning.reference, now)).toBe(now)
    expect(await deferFromMorning(s, owner, choice, now, at(4, 17))).toBe(false)
    expect(await deferFromMorning(s, owner, { ...choice, matterId: '其他' }, now, later)).toBe(
      false,
    )
    expect(await deferFromMorning(s, owner, choice, now, later)).toBe(true)
    expect(await deferFromMorning(s, owner, choice, now, later + 10)).toBe(false)
    // 随后拿到的教务考核日期与应交不同。没有更早的时限，就等到暂缓结束。
    await feed(s, assessment, first + 1)
    now = first + 1
    await through(update.checked - 1)
    if (mode === '关闭晨报') await enable(s, null, now)
    now = update.checked
    if (mode !== '照旧')
      await feed(
        s,
        {
          ...update,
          ...(mode === '入口提前' && { due: sample.due, lock: update.due }),
          ...(mode === '催交提前' && { due: later + 30 }),
          submitted: mode === '已交',
        },
        now,
      )
    if (mode === '应交提前') await restart(now, 'reliable')
    await through(until)
    const contacts = (await saved(s)).state.contacts
    const reports = contacts.filter((c) => c.morning)
    expect(reports.map((c) => c.at)).toEqual(
      mode === '关闭晨报' ? [first] : [first, at(3, 8), at(4, 8)],
    )
    expect(reports.filter((c) => c.text.includes('期末论文')).map((c) => c.at)).toEqual(
      mode === '照旧' ? [first, at(4, 8)] : [first],
    )
    const alerts = contacts.filter((c) => c.alert)
    expect(alerts.map((c) => [c.at, c.reminded])).toEqual(
      mode === '已交'
        ? []
        : mode === '催交提前'
          ? [[later - 30, true]]
          : mode === '照旧'
            ? [
                [later, false],
                [at(4, 17), true],
              ]
            : [
                [update.checked, false],
                [at(2, 17), true],
              ],
    )
    if (mode === '入口提前') expect(alerts[0]!.text).toContain('12-15 18:00')
    const log = await db.log(owner)
    expect(log.outbox).toEqual({})
    expect(Object.values(log.received).flat()).toHaveLength(contacts.length)
    contacts.forEach((c, i) =>
      expect(log.received[c.batch!]).toMatchObject([{ at: c.at, positions: [i + 1] }]),
    )
    expect((await openContacts(db.contacts, owner, now)).unconfirmed).toBe(contacts.length - 1)
  },
)

it.skipIf(!local)('晨报打开时刷新，失效的内容不能确认，交接前关掉仍送同批询问', async () => {
  const { db } = await experiment()
  const b = fresh()
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: 'report',
      original: '八点问一次进度',
      topic: 'progress',
      stop: 'none',
      start: first,
      end: first + 30,
    },
  ]
  const s = db.queuedStore
  await db.seed(b)
  await enable(s)
  await refresh(s)
  const msg = await work(s, owner, first, noModel)
  if (msg?.kind !== 'contact') throw Error('没有联系')
  expect((await saved(s)).state.contacts).toHaveLength(2)
  const view = async () => (await openContacts(db.contacts, owner, first)).batches[0]!
  const old = await view()
  await refresh(s, { ...agenda, checked: first, events: [event('答辩', at(2, 10))] })
  expect(await confirmContact(db.contacts, owner, old.reference, first)).toBeUndefined()
  const latest = await view()
  expect(latest.parts[1]!.text).toContain('答辩')
  expect(latest.parts[1]!.text).not.toContain('实验课')
  await enable(s, null, first)
  expect((await view()).parts[1]!.text).not.toContain('答辩')
  await transfer(
    db.delivery(() => first),
    msg,
    () => first,
  )
  expect((await db.log(owner)).received[msg.batch]).toMatchObject([{ positions: [1] }])
})

it.skipIf(!local)('晨报入队后进程退出，窗口内两个进程一起重启也只接收一次', async () => {
  const { db, restart } = await experiment()
  await db.seed(await saved(await prepared()))
  await restart(first, 'exitQueued')
  const parts = (await saved(db.store)).state.contacts
  expect(parts).toHaveLength(1)
  const { batch, text } = parts[0]!
  const received = receiptFor({ owner, batch: batch!, parts: [{ position: 1, text }] }, first + 1)
  expect((await db.log(owner)).received).toEqual({})
  await Promise.all([restart(first + 1, 'reliable'), restart(first + 1, 'reliable')])
  const log = { [batch!]: [received] }
  expect(await db.log(owner)).toEqual({ received: log, confirmed: log, outbox: {} })
})

it.skipIf(!local).each(['过窗', '课程取消', '作业已交', '重开相同约定'])(
  '交接前%s，不再发送原文',
  async (mode) => {
    const { db } = await experiment()
    await db.seed(await saved(await prepared()))
    const s = db.queuedStore
    const msg = await work(s, owner, first, noModel)
    if (msg?.kind !== 'contact') throw Error('未登记晨报')
    const now = first + (mode === '过窗' ? 60 : 1)
    if (mode === '课程取消') await refresh(s, { ...agenda, checked: now, events: [] })
    if (mode === '作业已交')
      await feed(s, { ...sample, checked: now, revision: 2, submitted: true }, now)
    if (mode === '重开相同约定') {
      await enable(s, null, now)
      await enable(s, { ...rule, first: now }, now)
      await refresh(s, agenda, now)
    }
    await transfer(
      db.delivery(() => now),
      msg,
      () => now,
    )
    expect((await db.log(owner)).received).toEqual({})
  },
)
