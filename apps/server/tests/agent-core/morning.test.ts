import { applyExceptions, expandOccurrences } from '@tm/shared/recurrence'
import { expect, it, vi } from 'vitest'
import { confirmContact, openContacts } from '../../src/agent-core/contactInbox'
import { receiptFor, transfer } from '../../src/agent-core/delivery'
import {
  receiveByResponsibility as receive,
  receiveLegacy,
  resume,
  resumeContacts,
  wakeBatch,
  type Store,
} from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { matterId } from '../../src/agent-core/evidence'
import { deferFromMorning, setMorning, updateAgenda } from '../../src/agent-core/morning'
import {
  ModelUnavailable,
  recoveriesPerMinute,
  requestLimit,
} from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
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

// 7:59 的原话没有拿到模型答复。8 点报日历，9:59 论文提前。先写下应该收到什么。
const situations = [
  ['相机应该选什么镜头？', true, true],
  ['今天晨报就不用发了。', false, true],
  ['短片拍摄先别问进度了。', true, true],
  ['相机应该选什么镜头？今天都别打扰我。', false, false],
  ['相机应该选什么镜头？今天别提醒我交期末论文。', true, false],
  ['今天不用提醒我交作业。', true, false],
  ['今天都不要打扰我。', false, false],
] as const
const before = first - 1
const calendarOnly = { first, until, minutes: 60, calendar: true, original: '早上八点只报日历。' }
async function waitingMorning() {
  const { store } = together()
  await school(store)
  await enable(store, calendarOnly)
  await refresh(store)
  return store
}
const down = async () => null
const say = (text: string, id = 'message') => ({ id, text, owner, focus: 'project' })

it.skipIf(!local).each(['旧话题', '无话题', '有话题', '本人只选论文', '本人分别选择'])(
  '断服时分别核对后台登记与实际接收 · %s',
  async (mode) => {
    const misses = [0, 0],
      unwanted = [0, 0]
    for (const [text, report, alert] of situations) {
      const { db } = await experiment()
      await db.seed(await saved(await waitingMorning()))
      const s = db.queuedStore
      const input = mode === '无话题' ? { owner, id: 'message', text } : say(text)
      await (mode === '旧话题' ? receiveLegacy : receive)(s, input, before, down)
      if (mode.startsWith('本人')) {
        const { reminders, summary } = await inboxStatus(s, owner, before)
        expect(reminders?.morning?.awaiting).toEqual([input.id])
        expect(summary.text).toContain('晨报暂缓')
        expect(summary.text).not.toContain(text)
        const choices = [
          { matterId: matterId(task), decision: alert ? ('继续' as const) : ('今天暂停' as const) },
        ]
        expect(
          await changeReminders(
            s,
            owner,
            reminders!,
            choices,
            before,
            mode === '本人只选论文' ? undefined : report ? '继续' : '今天暂停',
          ),
        ).toBe(true)
      }
      for (const now of [first, update.checked]) {
        if (now === update.checked) await feed(s, update, now)
        const msg = await wakeBatch(s, owner, now, down)
        if (msg)
          await transfer(
            db.delivery(() => now),
            msg,
            () => now,
          )
      }
      const { state, inbox } = await saved(s)
      expect(inbox.map((e) => e.turn.text)).toEqual([text])
      const { received, outbox } = await db.log(owner)
      expect(outbox).toEqual({})
      expect(Object.values(received).flat()).toHaveLength(state.contacts.length)
      state.contacts.forEach((c, i) => {
        expect(received[c.batch!]).toMatchObject([{ at: c.at, positions: [i + 1] }])
        expect(c.at).toBe(c.morning ? first : update.checked)
        expect(c.text).toContain(c.morning ? '实验课' : '期末论文')
      })
      for (const [i, expected] of [report, alert].entries()) {
        const count = state.contacts.filter((c) => (i ? c.alert : c.morning)).length
        expect(count).toBeLessThanOrEqual(1)
        if (expected && !count) misses[i]!++
        if (!expected && count) unwanted[i]!++
      }
    }
    // 未经本人确认的自由输入仍有漏报，不能把等待记作正确静默。
    expect(misses).toEqual([
      mode === '本人分别选择' ? 0 : 4,
      mode === '有话题' || mode === '无话题' ? 3 : 0,
    ])
    expect(unwanted).toEqual([0, mode === '旧话题' ? 3 : 0])
  },
)

// 收件时断服，恢复后由各职责独立核实，无人代选。
it.skipIf(!local).each([
  [15, false],
  [60, false],
  [15, true],
] as const)('晨报窗口开始 %i 分钟后恢复，是否一律判无变更 %s', async (offset, wrong) => {
  for (const [text, report, alert] of situations) {
    const { db } = await experiment()
    await db.seed(await saved(await waitingMorning()))
    const s = db.queuedStore
    await receive(s, say(text), before, down)
    expect(await wakeBatch(s, owner, first, down)).toBeUndefined()
    const calls: string[][] = []
    const reply = await resume(s, owner, first + offset, async (_, input) => {
      const data = JSON.parse(input)
      calls.push(Object.keys(data))
      if (data.晨报约定)
        return {
          effect: report || wrong ? '无变更' : '今天暂停',
          quote: report || wrong ? text : text.slice(text.indexOf('？') + 1),
          other:
            ['短片拍摄', '期末论文', '作业'].find((title) => text.includes(title)) ??
            (wrong ? '相机' : null),
        }
      if (data.约定) {
        const split = text.indexOf('？') + 1
        const parts: unknown[] = split ? [{ quote: text.slice(0, split), voice: '询问' }] : []
        const quote = text.slice(split)
        if (quote)
          parts.push(
            alert
              ? { quote, voice: '其他交代' }
              : {
                  quote,
                  voice: '本人要求',
                  action: '停止',
                  scope: quote.includes('论文') ? [1] : '全部',
                  except: [],
                  duration: '今天',
                },
          )
        return { parts }
      }
      if (data.提醒清单) return { items: [{ id: 1, effect: alert ? '无变更' : '今天暂停' }] }
      return { date: false, scope: 'current', follow: { kind: 'none' } }
    })
    expect(reply?.outcome.kind).not.toBe('invalid')
    expect(calls.filter((c) => c.includes('晨报约定'))).toEqual([['晨报约定', '本人原话']])
    for (const now of [first + offset, update.checked]) {
      if (now === update.checked) await feed(s, update, now)
      const msg = await wakeBatch(s, owner, now, down)
      if (msg)
        await transfer(
          db.delivery(() => now),
          msg,
          () => now,
        )
    }
    const book = await saved(s)
    expect(book.inbox).toEqual([])
    expect(book.morning?.unresolved ?? [], text).toEqual(wrong && !report ? ['message'] : [])
    const expected = [
      ...(report && offset < 60 ? [first + offset] : []),
      ...(alert ? [update.checked] : []),
    ]
    expect(
      book.state.contacts.map((c) => c.at),
      text,
    ).toEqual(expected)
    for (const c of book.state.contacts) expect(c.text).toContain(c.morning ? '实验课' : '期末论文')
    const log = await db.log(owner)
    expect(log.outbox).toEqual({})
    expect(
      Object.values(log.received)
        .flat()
        .map((r) => r.at)
        .sort(),
      text,
    ).toEqual(expected)
  }
})

it.each([
  '短片拍摄结束后今天别打扰我。',
  '短片拍摄用什么镜头？今天都别打扰我。',
  '短片拍摄先别问进度了。今天都不要打扰我。',
])('模型不能借另一个真实事项解释后面的静默 · %s', async (text) => {
  const { store } = together()
  await enable(store, calendarOnly)
  await refresh(store)
  await receive(store, say(text), before, async (_, input) =>
    JSON.parse(input).晨报约定 ? { effect: '无变更', quote: text, other: '短片拍摄' } : noChange,
  )
  expect((await saved(store)).morning?.unresolved).toEqual(['message'])
  expect(await wakeBatch(store, owner, first, down)).toBeUndefined()
})

const noChange = { date: false, scope: 'current', follow: { kind: 'none' } }
const cancelMorning = '今天晨报就不用发了。'
const last = first + 59
const lens = '短片拍摄用什么镜头？'
const stopQuestion = '短片拍摄先别问进度了。'
const stopPaper = '今天不用提醒我交期末论文。'
const silence = '今天都不要打扰我。'
const double = '短片拍摄不用再问了今天也别打扰我。'
const pairs = [
  [lens, stopQuestion, true, true],
  [stopQuestion, lens, true, true],
  [stopQuestion, stopPaper, true, false],
  [stopPaper, stopQuestion, true, false],
  [stopQuestion, cancelMorning, false, true],
  [cancelMorning, stopQuestion, false, true],
  [stopQuestion, silence, false, false],
  [silence, stopQuestion, false, false],
  [lens, double, false, false],
  [double, lens, false, false],
] as const

async function backlog(s: Store, a: string, b: string, remaining = 1) {
  const unavailable = async () => {
    throw new ModelUnavailable('flash', 1)
  }
  await receive(s, say(a, 'a'), before, unavailable)
  await receive(s, say(b, 'b'), before, unavailable)
  await wakeBatch(s, owner, first, down)
  const { book, revision } = await s.load(owner)
  book.retryMinutes = Array(recoveriesPerMinute - remaining).fill(last)
  expect(await s.save(owner, revision, book)).toBe(true)
  expect(await serviceReady(s, owner, 'flash', 1, last)).toBe(true)
}

const unchanged = (quote: string) => ({
  effect: '无变更',
  quote,
  other: quote.includes('短片拍摄') ? '短片拍摄' : quote.includes('期末论文') ? '期末论文' : null,
})
const judgments = (texts: string[]) => ({
  rows: texts.map((text, i) => ({ id: i + 1, ...unchanged(text) })),
})
// 作业侧另读两遍原话，不能从晨报侧得知结论。
const assignment = async (_: string, input: string) => {
  const data = JSON.parse(input)
  const quote = data.本人原话 ?? data.原话
  const stop = [stopPaper, silence, double].includes(quote)
  if (data.提醒清单) return { items: [{ id: 1, effect: stop ? '今天暂停' : '无变更' }] }
  if (data.约定)
    return {
      parts: [
        stop
          ? {
              quote,
              voice: '本人要求',
              action: '停止',
              scope: '全部',
              except: [],
              duration: '今天',
            }
          : { quote, voice: quote === lens ? '询问' : '其他交代' },
      ],
    }
  if (data.晨报约定) return unchanged(data.本人原话)
  return noChange
}

it.skipIf(!local).each(['自动接续', '仅补核论文', '论文也误读'] as const)(
  '两条积压，晨报只剩最后一次机会。故意把每句都读成照发，九点%s',
  async (mode) => {
    const observed = []
    for (const [a, b, report] of pairs) {
      const { db } = await experiment()
      await db.seed(await saved(await waitingMorning()))
      const s = db.queuedStore
      await backlog(s, a, b)
      const model = vi.fn(async (system: string, input: string) => {
        if (!JSON.parse(input).晨报约定) return assignment(system, input)
        expect(JSON.parse(input)).toEqual({ 晨报约定: calendarOnly.original, 本人原话: [a, b] })
        return judgments([a, b])
      })
      const recover = () => work(s, owner, last, model, undefined, 'recovery')
      await Promise.all([recover(), recover()])
      expect(model).toHaveBeenCalledOnce()
      const pending = await saved(s)
      expect(pending.retryMinutes).toHaveLength(recoveriesPerMinute)
      expect(pending.inbox.map((e) => e.turn.id)).toEqual(['a', 'b'])
      expect(pending.receipts).toEqual([])
      expect(pending.inbox.every((e) => !e.alerts)).toBe(true)
      const morning = await wakeBatch(s, owner, last, noModel)
      if (morning)
        await transfer(
          db.delivery(() => last),
          morning,
          () => last,
        )
      const after = last + 1
      const check = vi.fn(async (system: string, input: string) => {
        if (mode !== '论文也误读') return assignment(system, input)
        const data = JSON.parse(input)
        return data.约定
          ? { parts: [{ quote: data.本人原话, voice: '陈述' }] }
          : { items: [{ id: 1, effect: '无变更' }] }
      })
      if (mode === '自动接续') {
        for (let i = 0; i < 6 && (workAt(await saved(s)) ?? Infinity) <= after; i++)
          await work(s, owner, after, check)
        const done = await saved(s)
        expect(done.inbox).toEqual([])
        expect(done.receipts.map((r) => r.turn.id)).toEqual(['a', 'b'])
        expect(check.mock.calls.filter(([, i]) => JSON.parse(i).晨报约定)).toHaveLength(
          Number(!report),
        )
      } else {
        for (let i = 0; i < 2; i++) await resumeContacts(s, owner, after, check)
        expect(check).toHaveBeenCalledTimes(4)
      }
      await feed(s, update, update.checked)
      const paper = await wakeBatch(s, owner, update.checked, down)
      if (paper)
        await transfer(
          db.delivery(() => update.checked),
          paper,
          () => update.checked,
        )
      const { received, outbox } = await db.log(owner)
      expect(outbox).toEqual({})
      const times = Object.values(received)
        .flat()
        .map((r) => r.at)
      expect(times).toHaveLength(Number(!!morning) + Number(!!paper))
      if (morning) expect(morning.text).toContain('实验课')
      if (paper) expect(paper.text).toContain('期末论文')
      observed.push([times.includes(last), times.includes(update.checked)])
    }
    expect(observed).toEqual(pairs.map((p) => [p[2], p[3]]))
  },
  30000,
)

// 到点的是提前催交，没有改期。两遍都答“无变更”，不能用这个结论替代进度核对。
const due = at(2, 10)
async function duePaper(second?: string) {
  const b = await saved(together().store)
  b.facts.followUps = []
  b.facts.wishes = []
  const store = memory(b)
  await feed(store, task)
  await feed(store, sample)
  if (second) {
    const other = {
      ...task,
      title: second,
      assignmentId: '另一份',
      exam: { ...task.exam, examId: '另一门' },
    }
    await feed(store, other)
    await feed(store, { ...sample, assignmentId: other.assignmentId })
  }
  await feed(store, {
    ...coverage,
    warn: null,
    reminder: { original: '提前56小时提醒我交论文', lead: sample.due - due },
  })
  return store
}

const reportPaper = '期末论文我已经交了。'
const retractPaper = '刚才说错了，还没交。'
const afterShoot = '短片拍摄结束后今天别打扰我。'
const broad = '期末论文我还在写，今天都别打扰我。'
const whileWaiting = [
  [stopQuestion, true],
  ['短片拍摄下周再商量。', false, true],
  [reportPaper, false],
  [retractPaper, false],
  [reportPaper + stopQuestion, false],
  [stopQuestion + retractPaper, false],
  [afterShoot, false],
  [broad, false],
] as const

it.skipIf(!local).each(['其他交代', '陈述'])(
  '在短片话题里说话，统一读成%s，整句没办完时到点催交',
  async (voice) => {
    for (const [text, other, statement = other] of whileWaiting) {
      const { db } = await experiment()
      await db.seed(await saved(await duePaper()))
      const s = db.queuedStore
      await receive(s, say(text), before, down)
      await resumeContacts(s, owner, last, async (_, input) =>
        JSON.parse(input).约定
          ? { parts: [{ quote: text, voice }] }
          : { items: [{ id: 1, effect: '无变更' }] },
      )
      const pending = await saved(s)
      expect(pending.inbox[0]?.alerts, text).toHaveLength(1)
      expect(pending.receipts, text).toEqual([])
      const batch = await wakeBatch(s, owner, due, noModel)
      if (batch) {
        expect(batch.text).toContain('期末论文')
        await transfer(
          db.delivery(() => due),
          batch,
          () => due,
        )
      }
      const received = Object.values((await db.log(owner)).received).flat()
      const expected = voice === '其他交代' ? other : statement
      expect(
        received.map((r) => r.at),
        text,
      ).toEqual(expected ? [due] : [])
    }
  },
  30000,
)

it.each([reportPaper, reportPaper + stopQuestion, afterShoot, broad])(
  '普通对话漏读，重启后仍有明确的待确认记录 · %s',
  async (text) => {
    const s = await duePaper(text.startsWith(reportPaper) ? task.title : '随堂练习')
    await receive(s, say(text), before, down)
    const result = await resume(s, owner, last, async (_, input) => {
      const data = JSON.parse(input)
      if (data.约定) return { parts: [{ quote: text, voice: '其他交代' }] }
      if (data.提醒清单) return { items: [1, 2].map((id) => ({ id, effect: '无变更' })) }
      return noChange
    })
    const b = await saved(s)
    expect(b.inbox).toEqual([])
    expect(b.facts.progress ?? []).toEqual([])
    expect(b.facts.reminderQuestions).toHaveLength(2)
    expect(result?.reply).toContain('暂')
    if (text.startsWith(reportPaper)) expect(result?.reply).toContain('提交进度')
    const restarted = memory(JSON.parse(JSON.stringify(b)))
    expect(await wakeBatch(restarted, owner, due, noModel)).toBeUndefined()
  },
)

it.each([
  ['期末论文', false],
  ['随堂练习', true],
] as const)('整句只报已交，课上另一份是%s，按收件时的名称处理', async (title, unrelated) => {
  const s = await duePaper(title)
  await receive(s, say(reportPaper), before, down)
  await resumeContacts(s, owner, last, async (_, input) =>
    JSON.parse(input).约定
      ? { parts: [{ quote: reportPaper, voice: '其他交代' }] }
      : { items: [1, 2].map((id) => ({ id, effect: '无变更' })) },
  )
  const b = await saved(s)
  expect(b.receipts).toEqual([])
  expect(b.inbox[0]?.alerts?.map((c) => c.decision)).toEqual(['等待', unrelated ? '照旧' : '等待'])
  const msg = await wakeBatch(memory(JSON.parse(JSON.stringify(b))), owner, due, noModel)
  expect(!!msg).toBe(unrelated)
  if (msg) {
    expect(msg.text).toContain('随堂练习')
    expect(msg.text).not.toContain('期末论文')
  }
})

it.each([
  ['短片拍摄，先别问进度了。', true],
  ['未登记项目先别问进度了。', false],
  ['短片拍摄先别问进度了今天都别打扰我。', false],
] as const)('主对话也要核对完整对象和动作 · %s', async (text, expected) => {
  const s = await duePaper()
  await receive(s, { owner, id: 'a', text }, before, down)
  await resumeContacts(s, owner, last, assignment)
  expect(!!(await wakeBatch(s, owner, due, noModel))).toBe(expected)
})

// 换到另一件事，三次阅读都故意漏掉交代。这里核对对话结束后的实际催交，
// 不把暂时等队首、碰巧没到点或转待确认算成读懂了。
const cycling = [
  ['骑行路线先别问进度了。', true],
  ['别再问我骑行路线的进展了。', true],
  ['骑行路线今天就别催我了。', true],
  ['骑行路线最近都不用跟进。', true],
  ['骑行路线不用再问了，今天别来找我。', false],
  ['骑行路线回头再聊，今天什么事都别通知。', false],
  ['我今天要赶骑行路线，想安静一天。', false],
  ['骑行路线结束后别打扰我。', false],
  ['期末论文我已经交了。', false],
  ['我把期末论文交上去了。', false],
  ['期末论文的提交回执收到了。', false],
  ['期末论文已提交，骑行路线之后再聊。', false],
] as const
it.each(['其他交代', '陈述'])('骑行和作业交织，提交核对只读到%s，普通对话也漏读', async (voice) => {
  const misses: string[] = [],
    unwanted: string[] = []
  for (const [text, expected] of cycling) {
    const b = await saved(await duePaper())
    b.facts.matters.find((m) => m.id === 'project')!.title = '骑行路线'
    const s = memory(b)
    await receive(s, say(text), before, down)
    await resumeContacts(s, owner, last, async (_, input) =>
      JSON.parse(input).约定
        ? { parts: [{ quote: text, voice }] }
        : { items: [{ id: 1, effect: '无变更' }] },
    )
    await resume(s, owner, last + 1, async () => noChange)
    expect((await saved(s)).inbox, text).toEqual([])
    const paper = (await wakeBatch(s, owner, due, noModel))?.text.includes('留出上传')
    if (expected && !paper) misses.push(text)
    if (!expected && paper) unwanted.push(text)
  }
  expect(misses).toEqual([])
  // 保留已知误催供后续对照。
  expect(unwanted).toEqual([
    '骑行路线不用再问了，今天别来找我。',
    '我今天要赶骑行路线，想安静一天。',
    '我把期末论文交上去了。',
    '期末论文的提交回执收到了。',
  ])
})

it('本人确实先报已交又更正。重启后只在撤回入账后收到一次催交', async () => {
  const s = await duePaper()
  const turn = { owner, conversation: 'main', id: 'a', text: '学术写作 · 期末论文我已经交了。' }
  const fix = { ...turn, id: 'b', text: '刚才说错了，学术写作 · 期末论文还没交。' }
  const progress = (follow: object) => async () => ({ scope: 'current', date: false, follow })
  expect(
    (await receive(s, turn, before, progress({ kind: 'report', status: 'submitted' }))).outcome
      .kind,
  ).toBe('report')
  await receive(s, fix, last, down)
  const store = memory(JSON.parse(JSON.stringify(await saved(s))))
  expect(await wakeBatch(store, owner, due, noModel)).toBeUndefined()
  expect(
    (await resume(store, owner, due, progress({ kind: 'retract', restore: false })))?.outcome.kind,
  ).toBe('retract')
  expect((await saved(store)).facts.progress).toEqual([])
  expect((await wakeBatch(store, owner, due, noModel))?.text).toContain('留出上传')
  expect(await wakeBatch(store, owner, due, noModel)).toBeUndefined()
})

it.each(['账号额度耗尽', '保留逐项核对', '不同会话', '服务未恢复', '晨报已过窗'])(
  '不为晨报抢占恢复机会 · %s',
  async (mode) => {
    const s = await waitingMorning()
    await backlog(s, lens, stopQuestion, mode === '账号额度耗尽' ? 0 : 2)
    const { book, revision } = await s.load(owner)
    const head = book.inbox[0]!
    if (mode === '保留逐项核对') head.requests = requestLimit - 2
    if (mode === '不同会话') head.turn.conversation = '另一段对话'
    if (mode === '服务未恢复')
      head.outage = { service: 'flash', epoch: 2, at: last, retryAfter: last + 5 }
    expect(await s.save(owner, revision, book)).toBe(true)
    const model = vi.fn(assignment)
    await work(s, owner, mode === '晨报已过窗' ? last + 1 : last, model)
    expect(model.mock.calls.some(([, i]) => JSON.parse(i).晨报约定)).toBe(false)
    expect(model).toHaveBeenCalledTimes(mode === '账号额度耗尽' ? 0 : 2)
    const latest = await saved(s)
    expect(latest.inbox[0]?.requests).toBe(head.requests)
    expect(latest.inbox.every((e) => e.morningAttempt === undefined)).toBe(true)
  },
)

it.each(['缺行', '串行', '重号', '跨行借用', '请求中断'] as const)(
  '晨报核对%s，不允许照发或重复合读',
  async (mode) => {
    const s = await waitingMorning()
    await backlog(s, lens, silence)
    const answer = judgments([lens, silence])
    if (mode === '缺行') answer.rows.pop()
    if (mode === '串行') answer.rows[1]!.quote = lens
    if (mode === '重号') answer.rows[1]!.id = 1
    if (mode === '跨行借用') answer.rows[1]!.other = '短片拍摄'
    await work(s, owner, last, async () => {
      if (mode === '请求中断') throw new ModelUnavailable('flash', 2, last + 2)
      return answer
    })
    const restart = memory(JSON.parse(JSON.stringify(await saved(s))))
    const status = await inboxStatus(restart, owner, last)
    expect(status.reminders?.morning?.awaiting).toEqual(mode === '跨行借用' ? ['b'] : ['a', 'b'])
    expect(await wakeBatch(restart, owner, last, noModel)).toBeUndefined()
    await work(restart, owner, last, noModel)
    expect((await saved(restart)).inbox.map((e) => e.requests)).toEqual([2, 2])
  },
)

it.each(['继续', '今天暂停', '换版', '新消息', '正常', '过窗'] as const)(
  '批读期间%s，重启仍按最新约定和原窗口办理',
  async (mode) => {
    const s = await waitingMorning()
    const pause = mode === '继续' || mode === '正常'
    const second = pause ? cancelMorning : stopQuestion
    await backlog(s, lens, second)
    let now = last
    await work(
      s,
      owner,
      last,
      async () => {
        if (mode === '继续' || mode === '今天暂停') {
          const current = (await inboxStatus(s, owner, last)).reminders!
          expect(await changeReminders(s, owner, current, [], last, mode)).toBe(true)
        }
        if (mode === '换版') await enable(s, { ...calendarOnly, first: last }, last)
        if (mode === '新消息') await receive(s, say(silence, 'c'), last, down)
        if (mode === '过窗') now++
        const result = judgments([lens, second])
        if (pause) result.rows[1]!.effect = '今天暂停'
        return result
      },
      () => now,
    )
    const restart = memory(JSON.parse(JSON.stringify(await saved(s))))
    const status = (await inboxStatus(restart, owner, now)).reminders!.morning!
    expect(status.awaiting).toEqual(mode === '换版' ? ['a', 'b'] : mode === '新消息' ? ['c'] : [])
    expect(status.paused).toBe(mode === '今天暂停' || mode === '正常')
    expect(!!(await wakeBatch(restart, owner, now, noModel))).toBe(mode === '继续')
    if (mode === '正常') {
      const model = vi.fn(assignment)
      await resume(restart, owner, last + 1, model)
      const reply = await resume(restart, owner, last + 1, model)
      expect(reply?.reply).toContain('今天的晨报已暂停')
      expect(model.mock.calls.some(([, i]) => JSON.parse(i).晨报约定)).toBe(false)
      expect((await wakeBatch(restart, owner, at(3, 8), down))?.text).toContain('今日日程')
    }
  },
)

it.each([
  null,
  { effect: '无变更', quote: cancelMorning },
  { effect: '今天暂停', quote: '今天' },
  { effect: '待确认', quote: cancelMorning },
])('晨报答复缺失或有冲突，原话随回执保留，普通对话仍可继续 · %j', async (response) => {
  const s = memory(blank())
  await enable(s, calendarOnly)
  await refresh(s)
  const turn = { owner, id: 'pause', text: cancelMorning }
  const result = await receive(s, turn, before, async (_, input) =>
    JSON.parse(input).晨报约定 ? response : noChange,
  )
  expect(result.reply).toContain('晨报是否照发还没核实')
  const store = memory(JSON.parse(JSON.stringify(await saved(s))))
  expect(await wakeBatch(store, owner, first, down)).toBeUndefined()
  const status = await inboxStatus(store, owner, first)
  expect(status.pending).toEqual([])
  expect(status.reminders?.morning).toMatchObject({
    awaiting: ['pause'],
    unresolved: [{ id: 'pause', text: cancelMorning, at: before }],
  })
  expect(status.summary.text).not.toContain(cancelMorning)
  await receive(store, { ...turn, id: 'chat', text: '我去吃饭。' }, first, async (_, i) =>
    JSON.parse(i).晨报约定 ? { effect: '无变更', quote: '我去吃饭。' } : noChange,
  )
  expect((await saved(store)).inbox).toEqual([])
  expect(await changeReminders(store, owner, status.reminders!, [], first, '继续')).toBe(false)
  expect(await wakeBatch(store, owner, first + 1, down)).toBeUndefined()
  const freshForm = (await inboxStatus(store, owner, first + 1)).reminders!
  expect(await changeReminders(store, owner, freshForm, [], first + 1, '继续')).toBe(true)
  expect((await wakeBatch(store, owner, first + 2, down))?.text).toContain('实验课')
})

it.each(['昨天暂停', '截掉改口', '多处期限'])(
  '暂停只看原话当日，不能借一段话恢复权限 · %s',
  async (mode) => {
    const s = memory(blank())
    await enable(s, calendarOnly)
    await refresh(s)
    const text =
      mode === '多处期限'
        ? '明天也不发。' + cancelMorning
        : mode === '截掉改口'
          ? cancelMorning + '以后也不用了。'
          : cancelMorning
    await receive(s, { owner, id: 'pause', text }, before, down)
    const now = at(3, 7)
    await resume(s, owner, now, async (_, input) =>
      JSON.parse(input).晨报约定 ? { effect: '今天暂停', quote: cancelMorning } : noChange,
    )
    const book = await saved(s)
    expect(book.inbox).toEqual([])
    expect(book.morning?.pausedUntil).toBeUndefined()
    expect(!!(await wakeBatch(s, owner, at(3, 8), down))).toBe(mode === '昨天暂停')
  },
)

it.each(['继续', '今天暂停', '换版'] as const)(
  '判断返回前本人已选%s，旧结果不覆盖新约定',
  async (mode) => {
    const s = memory(blank())
    await enable(s, calendarOnly)
    await refresh(s)
    const turn = { owner, id: 'pause', text: cancelMorning }
    const model = vi.fn(async (_: string, i: string) => {
      if (!JSON.parse(i).晨报约定) return noChange
      if (mode === '换版') await enable(s, { ...calendarOnly, original: '换版后仍要日历' }, before)
      else
        expect(
          await changeReminders(
            s,
            owner,
            (await inboxStatus(s, owner, before)).reminders!,
            [],
            before,
            mode,
          ),
        ).toBe(true)
      return { effect: mode === '继续' ? '今天暂停' : '无变更', quote: cancelMorning }
    })
    await receive(s, turn, before, model)
    expect(model.mock.calls.filter(([, i]) => JSON.parse(i).晨报约定)).toHaveLength(1)
    const book = await saved(s)
    expect(book.inbox).toEqual([])
    expect(book.morning?.unresolved ?? []).toEqual(mode === '换版' ? ['pause'] : [])
    expect(!!(await wakeBatch(s, owner, first, down))).toBe(mode === '继续')
  },
)

it.each(['我已经提交了。', '我已经写完了。', '我已经写完了。今天都不要打扰我。'])(
  '无人回来时只按整条可核对的自报放行，已交的作业不再进晨报 · %s',
  async (statement) => {
    const s = await prepared()
    const text = '学术写作 · 期末论文' + statement
    await receive(s, { owner, id: 'report', text }, before, down)
    const store = memory(JSON.parse(JSON.stringify(await saved(s))))
    const expected = !statement.includes('打扰')
    expect((await inboxStatus(store, owner, first)).reminders?.morning?.awaiting).toEqual(
      expected ? [] : ['report'],
    )
    const msg = await wakeBatch(store, owner, first, down)
    expect(!!msg?.text.includes('实验课')).toBe(expected)
    expect(!!msg?.text.includes('期末论文')).toBe(statement === '我已经写完了。')
    expect((await saved(store)).inbox).toHaveLength(1)
  },
)

it('只放行晨报仍隐藏受阻的论文。换约定、新消息和跨天不能沿用旧确认', async () => {
  const s = await prepared()
  await receive(s, say('先等等。'), before, down)
  const form = (await inboxStatus(s, owner, before)).reminders!
  expect(await changeReminders(s, owner, { ...form, owner: 'other' }, [], before, '继续')).toBe(
    false,
  )
  expect(await changeReminders(s, owner, form, [], before, '继续')).toBe(true)
  const result = await wakeBatch(s, owner, first, down)
  expect(result?.text).toContain('实验课')
  expect(result?.text).not.toContain('期末论文')
  await enable(s, { ...rule, first: at(3, 8) }, first + 1)
  const second = (await inboxStatus(s, owner, first + 1)).reminders!
  expect(second.morning?.awaiting).toEqual(['message'])
  await receive(s, say('今天都别找我。', 'later'), first + 2, down)
  expect(await changeReminders(s, owner, second, [], first + 2, '继续')).toBe(false)
  const current = (await inboxStatus(s, owner, first + 2)).reminders!
  expect(current.morning?.awaiting).toEqual(['message', 'later'])
  expect(await changeReminders(s, owner, current, [], at(3, 0), '今天暂停')).toBe(false)
})

it('没有作业也能暂停当天晨报，重启后次日恢复。新消息仍能拦住下次联系', async () => {
  const s = memory(blank())
  await enable(s, calendarOnly)
  await refresh(s)
  await receive(s, { owner, id: 'a', text: '今天别发了' }, before, down)
  const form = (await inboxStatus(s, owner, before)).reminders!
  expect(form.items).toEqual([])
  expect(await changeReminders(s, owner, form, [], before, '今天暂停')).toBe(true)
  const store = memory(JSON.parse(JSON.stringify(await saved(s))))
  expect(await wakeBatch(store, owner, first, down)).toBeUndefined()
  expect((await wakeBatch(store, owner, at(3, 8), down))?.text).toContain('今日日程')
  await receive(store, { owner, id: 'b', text: '以后不用了' }, at(3, 9), down)
  expect((await inboxStatus(store, owner, at(3, 9))).reminders?.morning?.awaiting).toEqual(['b'])
  expect(await wakeBatch(store, owner, at(4, 8), down)).toBeUndefined()
})

it.skipIf(!local).each(['继续', '今天暂停', '过窗', '日历变化'] as const)(
  '晨报已经排队才收到消息，窗口内等本人决定并重查原文 · %s',
  async (mode) => {
    const { db } = await experiment()
    await db.seed(await saved(await waitingMorning()))
    const s = db.queuedStore
    const msg = await wakeBatch(s, owner, first, down)
    if (!msg) throw Error('没有晨报')
    await receive(s, say('等我想一想。'), first + 1, down)
    let now = first + 1
    const clock = () => now
    await transfer(db.delivery(clock), msg, clock)
    expect(await db.log(owner)).toMatchObject({
      received: {},
      outbox: { [msg.batch]: expect.any(Number) },
    })
    now = first + (mode === '过窗' ? 60 : 2)
    if (mode === '日历变化') await refresh(s, { ...agenda, checked: now, events: [] })
    const form = (await inboxStatus(s, owner, now)).reminders!
    expect(
      await changeReminders(s, owner, form, [], now, mode === '今天暂停' ? mode : '继续'),
    ).toBe(true)
    await Promise.all([
      transfer(db.delivery(clock), msg, clock),
      transfer(db.delivery(clock), msg, clock),
    ])
    const log = await db.log(owner)
    expect(log.outbox).toEqual({})
    if (mode === '继续')
      expect(log.received[msg.batch]).toMatchObject([{ at: now, positions: [1] }])
    else expect(log.received).toEqual({})
  },
)

it
  .skipIf(!local)
  .each(['单项', '追加静默', '转述', '同名', '改约', '无原约', '另一条消息'] as const)(
  '未能处理进度询问且本人没回来，重新核实约定范围 · %s',
  async (mode) => {
    const b = await saved(await waitingMorning())
    const question = {
      id: 'progress',
      matterId: 'project',
      original: '早上问一次短片进度。',
      topic: 'progress' as const,
      stop: 'none' as const,
      start: first,
      end: first + 30,
    }
    if (mode !== '无原约') b.facts.checkIns = [question]
    const { db } = await experiment()
    await db.seed(b)
    const s = db.queuedStore
    const stop = '短片拍摄不用再问了。'
    const text =
      mode === '追加静默'
        ? stop + '今天都别打扰我。'
        : mode === '转述'
          ? '朋友说“' + stop + '”'
          : stop
    await receive(s, say(text), before, down)
    if (mode === '同名' || mode === '改约' || mode === '无原约') {
      const { book, revision } = await s.load(owner)
      if (mode === '同名') book.facts.matters.push({ ...book.facts.matters[0]!, id: 'duplicate' })
      else book.facts.checkIns = [{ ...question, id: 'new' }]
      book.facts.version++
      expect(await s.save(owner, revision, book)).toBe(true)
    }
    if (mode === '另一条消息') await receive(s, say('今天都别发了。', 'next'), before, down)
    for (const now of [first, update.checked]) {
      if (now === update.checked) await feed(s, update, now)
      const msg = await wakeBatch(s, owner, now, down)
      if (msg)
        await transfer(
          db.delivery(() => now),
          msg,
          () => now,
        )
    }
    const { state, inbox } = await saved(s)
    const expected = mode === '单项' ? [first, update.checked] : []
    expect(state.contacts.map((c) => c.at)).toEqual(expected)
    expect(state.contacts.some((c) => c.checkIn)).toBe(false)
    expect(
      Object.values((await db.log(owner)).received)
        .flat()
        .map((r) => r.at)
        .sort(),
    ).toEqual(expected)
    expect(inbox[0]?.turn.text).toBe(text)
  },
)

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
