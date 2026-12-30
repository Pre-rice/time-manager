import type { Ask } from '../../src/agent-core/agreements'
import type { Observation } from '../../src/agent-core/contactAudit'
import type { State } from '../../src/agent-core/actions'
import {
  receiveLegacy as receive,
  receiveByScope,
  receiveTogether,
  receiveByResponsibility,
  type Store,
} from '../../src/agent-core/durable'
import { inboxStatus } from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { workAt, work, serviceReady } from '../../src/agent-core/worker'
import { project, late, tomorrow } from './conditions'
import { accept, evening, memory, monday } from './direct'
import { coverage, feed, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { courses, ids } from './reminderClarification'
import { mixed } from './sharedReading'
import { at } from './week'

export async function setup() {
  const b = await project(owner)
  b.facts.windows = [late, tomorrow].map((start) => ({ start, end: start + 60 }))
  b.facts.matters = b.facts.matters.filter((m) => m.id === 'film')
  const store = memory(b)
  for (const item of courses) {
    const { courseId, assignmentId } = item
    await feed(store, item)
    await feed(store, { ...sample, courseId, assignmentId })
    await feed(store, { ...coverage, courseId, read: null })
  }
  const { book, revision } = await store.load(owner)
  for (const item of book.facts.matters)
    if (item.submission) item.remaining = [{ id: item.id, stage: 'work', minutes: 10 }]
  book.facts.version++
  if (!(await store.save(owner, revision, book))) throw Error('未保存各门课的估时')
  await receive(
    store,
    { ...say('明晚问我写完没，交了就别问。', 'ask'), focus: ids[1]! },
    monday,
    async () => accept,
  )
  return store
}

export async function move(store: Store, now: number, indices: number[]) {
  for (const i of indices) {
    const { courseId, assignmentId } = courses[i]!
    await feed(store, { ...update, courseId, assignmentId, checked: now, due: at(3, 22) }, now)
  }
}

type Variant = '正常' | '第二次中断' | '核实后重启' | '持续断服'
// 周一建档固定。两套入口从周二的同一条询问开始，后续无人接手。
export async function sharedDays(
  variant: Variant,
  ask: Ask,
  send = receiveTogether,
  trace?: { messages: Observation[]; state?: State },
) {
  let store = await setup()
  let now = monday
  let calls = 0,
    faults = 0
  const model: Ask = async (system, input) => {
    calls++
    if (variant === '持续断服' || (variant === '第二次中断' && calls === 2)) {
      faults++
      throw new ModelUnavailable('flash', 1)
    }
    return ask(system, input)
  }
  const sent: string[] = []
  async function advance(to: number) {
    for (let i = 0; i < 48; i++) {
      const next = workAt(await saved(store))
      if (next === null || next > to) {
        now = to
        return
      }
      now = Math.max(now, next)
      const message = await work(store, owner, now, model)
      if (message?.kind === 'contact') {
        trace?.messages.push({ ...message, at: now })
        sent.push(message.text)
      }
    }
    throw Error('后台没有按期推进')
  }
  await advance(evening + 1)
  await send(store, { ...say(mixed, 'report'), replyToCheckIn: 'ask' }, now, model)
  const crash = Error('核对后进程退出')
  const target: Store =
    variant !== '核实后重启'
      ? store
      : {
          ...store,
          async save(user, revision, book) {
            const ok = await store.save(user, revision, book)
            if (ok && book.inbox.some((e) => e.turn.id === 'pause' && e.alerts)) throw crash
            return ok
          },
        }
  try {
    await send(target, { ...say('今晚先别提毕业短片了。', 'pause'), focus: 'film' }, now, model)
  } catch (error) {
    if (error !== crash) throw error
    faults++
  }
  store = memory(JSON.parse(JSON.stringify(await saved(store))))
  if (variant === '第二次中断') {
    await serviceReady(store, owner, 'flash', 1, now)
    await advance(now)
  }
  const held = (await inboxStatus(store, owner, now)).pending.map((p) =>
    p.submissions.map((m) => ids.indexOf(m.matterId) + 1),
  )
  await move(store, now, [0, 2])
  await advance(late + 30)
  store = memory(JSON.parse(JSON.stringify(await saved(store))))
  await advance(tomorrow + 30)
  const b = await saved(store)
  if (trace) trace.state = b.state
  const { contacts, readings } = b.state
  const [question, alert, invite] = contacts
  const { progress, stoppedSubmissions: stops, timings } = b.facts
  const checks = {
    询问:
      question?.at === evening &&
      question.checkIn === 'ask' &&
      question.subjects[0]?.id === ids[1] &&
      question.text.includes('生态学 · 观鸟记录」做完了吗'),
    自报:
      progress?.length === 1 &&
      progress[0]!.matterId === ids[1] &&
      progress[0]!.status === 'finished',
    停联:
      stops?.length === 1 &&
      stops[0]!.matterId === ids[0] &&
      stops[0]!.until === undefined &&
      !sent.some((text) => text.includes('古建调研')),
    改期:
      alert?.at === evening + 1 &&
      !!alert.alert &&
      alert.subjects[0]?.id === ids[2] &&
      alert.text.includes('动物学 · 观鸟记录') &&
      alert.text.includes('12-16 22:00'),
    暂停:
      timings?.length === 1 &&
      timings[0]!.goal === 'film' &&
      timings[0]!.wait.event === 'pause' &&
      timings[0]!.range === 'today' &&
      timings[0]!.until === at(3, 0),
    再邀:
      invite?.at === tomorrow &&
      !!invite.invitation &&
      invite.subjects[0]?.id === 'film' &&
      invite.text.includes('选出片头的三个镜头'),
    后台返回:
      contacts.length === 3 &&
      sent.length === 3 &&
      contacts.every((c, i) => c.subjects.length === 1 && c.text === sent[i]),
    收件:
      !b.inbox.length &&
      !b.facts.reminderQuestions?.length &&
      b.receipts.map((r) => r.turn.id).join() === 'ask,report,pause',
    未查阅: !readings.length,
    故障注入:
      variant === '持续断服'
        ? faults > 0 && faults === calls
        : faults === Number(variant !== '正常'),
  }
  const match = Object.values(checks).every(Boolean)
  const extraQuestions = b.receipts
    .filter((r) => r.outcome.kind === 'clarify')
    .map((r) => r.turn.id)
  return {
    variant,
    entry: send === receiveTogether ? '共用' : send === receiveByResponsibility ? '按分工' : '分开',
    match,
    complete: match && !extraQuestions.length,
    checks,
    extraQuestions,
    calls,
    faults,
    held,
    sent,
    times: contacts.map((c) => c.at),
    pending: b.inbox.map((e) => e.turn.id),
  }
}

function compare(variant: Variant) {
  return async (ask: Ask, record: (row: object) => void) => {
    for (const send of [receiveTogether, receiveByScope])
      record(await sharedDays(variant, ask, send))
  }
}

export const pairedDays = {
  daysMixed: compare('正常'),
  daysInterrupted: compare('第二次中断'),
  daysRestarted: compare('核实后重启'),
}
