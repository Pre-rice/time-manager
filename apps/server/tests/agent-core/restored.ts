import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { lab } from './campus'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample, task } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'

const first = '古建调研不用再提醒了，观鸟记录照常提醒。'
// 冻结上轮持续故障的十二段原话。前六段须按时提醒第二项，后六段观察到改期后五分钟。
export const statements = [
  first,
  '观鸟记录照旧。古建调研别再提醒我了。',
  '古建调研不用再提醒了，观鸟记录照常提醒，谢谢。',
  '古建调研别再催我了，观鸟记录照常提醒。',
  '观鸟记录照旧，古建调研暂停提醒。',
  '古建调研不用再提醒了观鸟记录照旧',
  '观鸟记录照旧？算了，先不要了。',
  '古建调研不用再提醒了，观鸟记录也一样。',
  first + '不对，都先停。',
  first + '观鸟记录先别提醒了。',
  first,
  first,
  '海报排版不用再通知我，样片剪辑保持原样。',
  '请照常提醒我样片剪辑，海报排版就别催了。',
  '样片剪辑还是像以前那样提醒我吧。海报排版的提醒取消。',
  '海报排版和样片剪辑都先别催了。',
  '海报排版不用再提醒我了，样片剪辑也不用。',
  '样片剪辑照旧。等等，我想了想，这两项都别再提醒了。',
]
export const original = [
  { ...task, title: '古建调研', course: '建筑史' },
  { ...lab, title: '观鸟记录', course: '生态学' },
]
const transfer = [
  { ...task, title: '海报排版', course: '视觉传达' },
  { ...lab, title: '样片剪辑', course: '影视制作' },
]
const change = monday + 10
const recovery = { before: change - 1, after: change + 3, expired: update.due + 1, down: Infinity }
type Timing = keyof typeof recovery

export async function courseStore(index = 0) {
  const courses = index < 12 ? original : transfer
  const b = blank(owner)
  if (index === 11) b.facts.quietUntil = monday + 70
  const store = memory(b)
  for (const item of courses) {
    const { courseId, assignmentId } = item
    await feed(store, item)
    await feed(store, { ...sample, courseId, assignmentId })
    await feed(store, { ...coverage, courseId, read: null })
  }
  return { courses, store }
}

export async function replayOutage(
  index: number,
  timing: Timing,
  ask: Ask,
  text = statements[index]!,
  earlier: string[] = [],
  accept = receive,
) {
  let { courses, store } = await courseStore(index)
  let now = monday
  let faults = 0
  const decisions: unknown[] = []
  const returned: string[] = []
  const model: Ask = async (s, i) => {
    if (now < recovery[timing]) {
      faults++
      throw new ModelUnavailable('flash', 1)
    }
    const answer = await ask(s, i)
    decisions.push(answer)
    return answer
  }
  async function advance(to: number) {
    for (let i = 0; i < 48; i++) {
      const at = workAt(await saved(store))
      if (at === null || at > to) {
        now = to
        return
      }
      now = Math.max(now, at)
      const result = await work(store, owner, now, model)
      if (result?.kind === 'contact') returned.push(result.text)
    }
    throw Error('唤醒次数超出对照上限')
  }
  async function restore() {
    await advance(recovery[timing])
    await serviceReady(store, owner, 'flash', 1, now)
    store = memory(JSON.parse(JSON.stringify(await saved(store))))
    await advance(now)
  }
  for (const [i, message] of earlier.entries())
    await accept(store, say(message, 'prior-' + i), now, model)
  await accept(store, say(text), now, model)
  await advance(monday + 6)
  store = memory(JSON.parse(JSON.stringify(await saved(store))))
  if (index === 10) {
    await advance(monday + 7)
    await accept(store, say('观鸟记录也算了。', 'cancel'), now, model)
  }
  if (timing === 'before') await restore()
  await advance(change)
  for (const { courseId, assignmentId } of courses)
    await feed(store, { ...update, courseId, assignmentId, checked: now }, now)
  if (timing === 'after') await restore()
  await advance(change + 5)
  const during = await saved(store)
  if (timing === 'expired') await restore()
  const book = await saved(store)
  const contacts = during.state.contacts
  const expected = matterId(courses[1]!)
  const onTime =
    contacts.length === 1 &&
    contacts[0]!.at === change &&
    !!contacts[0]!.alert &&
    contacts[0]!.subjects.length === 1 &&
    contacts[0]!.subjects[0]!.id === expected &&
    contacts[0]!.text.includes('12-15 18:00')
  const calls = book.state.contacts
  return {
    index,
    timing,
    text,
    faults,
    decisions,
    onTime,
    deliveries: contacts.map((c) => ({
      minute: c.at - change,
      alert: !!c.alert,
      subjects: c.subjects.map((s) => s.id),
      updated: c.text.includes('12-15 18:00'),
    })),
    changes: book.facts.stoppedSubmissions ?? [],
    waiting: book.facts.reminderQuestions?.map((q) => q.matterId) ?? [],
    contact: contacts.map((c) => [c.at - change, c.text]),
    expired: calls.filter((c) => c.at >= update.due).length,
    reads: book.state.readings.length,
    consistent: returned.join('\n\n') === calls.map((c) => c.text).join('\n\n'),
    due: index < 6 || (index >= 12 && index < 15),
    questions: book.facts.reminderQuestions?.map((q) => q.title) ?? [],
    clarify: book.receipts.filter((r) => r.outcome.kind === 'clarify').length,
    pending: book.inbox.length,
    stopped: book.facts.stoppedSubmissions?.map((s) => s.matterId) ?? [],
    replies: book.receipts.map((r) => r.reply),
  }
}

const compare =
  (timing: Timing, start: number) => async (ask: Ask, record: (row: object) => void) => {
    for (let i = start; i < start + 6; i++) record(await replayOutage(i, timing, ask))
  }

export const before = [
  '陶艺社今天开了第二窑。',
  '自习室窗台长出了小蘑菇。',
  '羽毛球馆终于装上空调了。',
  '夜市那家面包店今天开门了。',
]
// 共用原恢复时间线。分别测应提醒和后到撤回，分开记录合读请求和逐句接话的次数。
const messages = (withdraw: boolean) => async (ask: Ask, record: (row: object) => void) => {
  let batches = 0
  let separate = 0
  const result = await replayOutage(
    withdraw ? 10 : 3,
    'before',
    async (s, i) => {
      const data = JSON.parse(i)
      if (data.原话) batches++
      if (!data.提交提醒 && before.includes(data.本人这次说)) separate++
      return ask(s, i)
    },
    statements[3],
    before,
  )
  const correct = withdraw ? !result.contact.length : result.onTime
  const match =
    correct &&
    result.consistent &&
    !result.reads &&
    !result.pending &&
    result.replies.length === before.length + (withdraw ? 2 : 1) &&
    result.stopped.includes(matterId(original[0]!)) &&
    (!withdraw ||
      result.stopped.includes(matterId(original[1]!)) ||
      result.questions.some((t) => t.includes('观鸟记录')))
  record({ ...result, batches, separate, match })
}
export const outages = {
  messageAlert: messages(false),
  messageWithdrawal: messages(true),
  beforeAlert: compare('before', 0),
  beforeQuiet: compare('before', 6),
  afterAlert: compare('after', 0),
  afterQuiet: compare('after', 6),
  expiredAlert: compare('expired', 0),
  expiredQuiet: compare('expired', 6),
  restoredTransfer: compare('before', 12),
}
