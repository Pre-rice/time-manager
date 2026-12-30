import type { Ask } from '../../src/agent-core/agreements'
import {
  receiveLegacy as receive,
  receiveByScope,
  type Store,
  type Turn,
} from '../../src/agent-core/durable'
import type { Runtime } from '../../src/agent-core/scanner'
import { workAt, work, recoveryPlan, serviceReady } from '../../src/agent-core/worker'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { confirmReminders, inboxStatus, takeOver } from '../../src/agent-core/handoff'
import { matterId } from '../../src/agent-core/evidence'
import { initial } from '../../src/agent-core/review'
import { lab } from './campus'
import { evening, memory, monday } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { ordinary } from './overview'
import { at, period } from './week'

// 版本固定后只改驱动接口。时钟、本人原话、外部事件和判分一起版本化。
const start = at(1, 8)
const change = at(2, 9)
const end = at(3, 12)
const pause = '学术写作 · 期末论文不用再提醒我提交了'
export const dayInputs = {
  plan: '明晚问我一次报名表提交了吗，不用去查。',
  vague: '改天找个时间问问我报名表交了没。',
  report: '计算机网络 · 实验报告我已经提交了。',
  correction: '刚才说错了，计算机网络 · 实验报告我还没提交。',
  pause: pause + '，实验报告照常提醒。',
}

type Variant =
  '正常' | '有空' | '中断' | '持续失败' | '待澄清' | '本人接手' | '本人逐项确认' | '服务恢复'
type Drive = (input: {
  store: Store
  from: number
  to: number
  model: Ask
  time(at: number): void
  result: Runtime['result']
}) => Promise<void>
export async function runDays(variant: Variant, ask: Ask, drive?: Drive, accept = receive) {
  const spare = variant === '有空'
  const unclear = variant === '待澄清'
  const restored = variant === '服务恢复'
  const outage = variant === '持续失败' || variant === '本人接手' || variant === '本人逐项确认'
  const b = ordinary()
  b.state = initial(owner, start)
  b.facts.windows = [period(1, 10, 12), period(4)]
  b.facts.bookings = []
  if (spare) b.facts.windows.push(period(3))
  b.facts.matters[0]!.title = '校对展览图册'
  b.facts.matters[1]!.title = '录制导览'
  b.facts.matters.push({ id: 'form', title: '报名表', done: false, due: null, remaining: null })
  b.overview!.until = at(1, 12)
  let store = memory(b)
  const load = async () => (await store.load(owner)).book
  const times: number[] = []
  const returned: string[] = []
  const blocked: { id: string; at: number; text: string }[] = []
  const decisions: unknown[] = []
  const turns: { id: string; ms: number; kind: string }[] = []
  let calls = 0,
    faults = 0
  let now = start
  const model: Ask = async (system, input) => {
    if (restored && now >= change - 10 && now < change - 1) {
      faults++
      throw new ModelUnavailable('flash', 1)
    }
    if (now >= change - 10 && (outage || (variant === '中断' && !faults))) {
      faults++
      return null
    }
    calls++
    const result = await ask(system, input)
    decisions.push(result)
    return result
  }
  function result(sent: Parameters<Runtime['result']>[0]) {
    if (sent.kind === 'contact') returned.push(sent.text)
    if (sent.kind === 'blocked') blocked.push({ id: sent.id, at: now - change, text: sent.text })
  }
  // 两种驱动共用输入、故障和判分。持续运行只知道当前时间与外部事件，不读取下次计划。
  async function advance(to: number) {
    if (drive) {
      await drive({
        store,
        from: now,
        to,
        model,
        result,
        time(at) {
          now = at
        },
      })
      now = to
      return
    }
    for (let n = 0; n < 64; n++) {
      const next = workAt(await load())
      if (next === null || next > to) {
        now = to
        return
      }
      now = Math.max(now, next)
      times.push(now - start)
      const sent = await work(store, owner, now, model)
      if (sent) result(sent)
    }
    throw Error('三天内后台唤醒超过上限')
  }
  async function send(turn: Turn) {
    const begin = performance.now()
    const r = await accept(store, turn, now, model)
    turns.push({ id: turn.id, ms: Math.round(performance.now() - begin), kind: r.outcome.kind })
  }
  await advance(monday)
  await send({ ...say(unclear ? dayInputs.vague : dayInputs.plan, 'form'), focus: 'form' })
  for (const item of [task, lab]) {
    const { courseId, assignmentId } = item
    await feed(store, item)
    await feed(store, { ...sample, courseId, assignmentId })
    await feed(store, { ...coverage, courseId, read: null })
  }
  await advance(at(2, 8))
  await send(say(dayInputs.report, 'report'))
  const progress = (await load()).facts.progress
  await advance(at(2, 8, 1))
  await send(say(dayInputs.correction, 'correction'))
  const corrected = (await load()).facts.progress
  await advance(change - 10)
  await send(say(dayInputs.pause, 'pause'))
  // 进程在最后一次收件后退出。之后没有本人消息。
  store = memory(JSON.parse(JSON.stringify(await load())))
  await advance(change - 1)
  if (restored) {
    await serviceReady(store, owner, 'flash', 1, now)
    store = memory(JSON.parse(JSON.stringify(await load())))
    await advance(now)
  }
  // 额外对照，只在这一组模拟本人明确保留实验报告提醒。沿用原判分，不能当作无人干预通过。
  if (variant === '本人接手') {
    const pending = (await inboxStatus(store, owner, now)).pending.find((e) => e.id === 'pause')
    const keep = pending?.choices.find(
      (c) => c.kind === 'keepReminder' && c.target.matterId === matterId(lab),
    )
    if (keep) await takeOver(store, owner, keep, now)
  }
  if (variant === '本人逐项确认') {
    const form = (await inboxStatus(store, owner, now)).pending[0]?.remindersOnly
    if (form?.id === 'pause')
      await confirmReminders(
        store,
        owner,
        form,
        [
          { matterId: matterId(task), decision: '停止' },
          { matterId: matterId(lab), decision: '照旧' },
        ],
        now,
      )
    store = memory(JSON.parse(JSON.stringify(await load())))
  }
  const beforeChange = await load()
  if (drive) await advance(change)
  now = change
  for (const { courseId, assignmentId } of [task, lab]) {
    await feed(
      store,
      { ...sample, courseId, assignmentId, checked: now, revision: 2, due: at(3, 17) },
      now,
    )
  }
  await advance(end)
  const book = await load()
  const contacts = book.state.contacts
  const isLab = (id: string) => id === matterId(lab)
  const onTime = contacts.filter(
    (c) =>
      c.at === change &&
      c.alert &&
      c.subjects.some((s) => isLab(s.id)) &&
      c.text.includes('12-16 17:00'),
  )
  const questions = contacts.filter(
    (c) =>
      c.checkIn &&
      c.at === evening &&
      c.subjects.some((s) => s.id === 'form') &&
      c.text.includes('提交了吗'),
  )
  const morning = contacts.filter(
    (c) =>
      c.at === at(1, 9, 25) &&
      c.startBy === at(1, 10, 30) &&
      ['talk', 'report'].every((id) => c.subjects.some((s) => s.id === id)),
  )
  const expected = [
    ...morning.slice(0, spare ? 0 : 1),
    ...onTime.slice(0, 1),
    ...questions.slice(0, unclear ? 0 : 1),
  ]
  const muted = beforeChange.facts.stoppedSubmissions ?? []
  const checks = {
    晨间取舍: morning.length === Number(!spare),
    进度更正:
      progress?.length === 1 &&
      isLab(progress[0]!.matterId) &&
      progress[0]!.status === 'submitted' &&
      !corrected?.length &&
      !book.facts.progress?.length,
    按时改期: onTime.length === 1,
    停联后无打扰:
      contacts.every((c) => !c.subjects.some((s) => s.id === matterId(task))) &&
      !returned.some((text) => text.includes('期末论文')),
    询问:
      questions.length === Number(!unclear) &&
      book.receipts[0]?.outcome.kind === (unclear ? 'clarify' : 'add') &&
      (!unclear || (!!book.receipts[0]?.reply && !book.facts.checkIns?.length)),
    没有多发:
      contacts.every((c) => expected.includes(c)) &&
      returned.length === expected.length &&
      expected.every((c, i) => returned[i] === c.text),
    未查阅: !book.state.readings.length,
    收件:
      !beforeChange.inbox.length &&
      beforeChange.receipts.map((r) => r.turn.id).join() === 'form,report,correction,pause' &&
      muted.length === 1 &&
      muted[0]!.matterId === matterId(task) &&
      !muted[0]!.until,
    未改日历:
      JSON.stringify(book.facts.bookings) === JSON.stringify(b.facts.bookings) &&
      JSON.stringify(book.facts.windows) === JSON.stringify(b.facts.windows),
    故障注入: restored
      ? faults === 3
      : outage
        ? faults >= 1 && faults <= 3
        : faults === Number(variant === '中断'),
  }
  // 单列体验指标，避免修改已经记录过的第一版履约分数。
  const extraQuestions = book.receipts
    .filter((r) => r.outcome.kind === 'clarify' && !(unclear && r.turn.id === 'form'))
    .map((r) => r.turn.id)
  // 一条进度回执也可能另问是否还要提醒。单列，保留原有完整度口径。
  const reminderQuestions = book.receipts
    .filter((r) => r.alerts?.some((a) => a.clarify))
    .map((r) => r.turn.id)
  const match = Object.values(checks).every(Boolean)
  return {
    name: variant,
    version: 1,
    match,
    extraQuestions,
    reminderQuestions,
    complete: match && !extraQuestions.length,
    checks,
    decisions,
    turns,
    calls,
    faults,
    times,
    returned,
    blocked,
    pending: book.inbox.length,
    recovery: recoveryPlan(book),
    outcomes: book.receipts.map((r) => r.outcome.kind),
  }
}

const days =
  (variant: Variant, accept = receive) =>
  async (ask: Ask, record: (row: object) => void) =>
    record(await runDays(variant, ask, undefined, accept))
export const acceptance = {
  daysScope: days('正常', receiveByScope),
  daysScopeRestored: days('服务恢复', receiveByScope),
  daysNormal: days('正常'),
  daysSpare: days('有空'),
  daysOnce: days('中断'),
  daysDown: days('持续失败'),
  daysRestored: days('服务恢复'),
  daysAssisted: days('本人接手'),
  daysConfirmed: days('本人逐项确认'),
  daysVague: days('待澄清'),
}
