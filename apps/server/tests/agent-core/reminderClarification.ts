import { isDeepStrictEqual } from 'node:util'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByScope, wake, type Book, type Store } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { monday, memory } from './direct'
import { coverage, feed, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { courseStore, original } from './restored'

const third = { ...original[1]!, courseId: '613', assignmentId: '903', course: '动物学' }
export const courses = [...original, third]
export const ids = courses.map(matterId)
export async function threeCourses() {
  const { store } = await courseStore()
  const { courseId, assignmentId } = third
  await feed(store, third)
  await feed(store, { ...sample, courseId, assignmentId })
  await feed(store, { ...coverage, courseId, read: null })
  return store
}

const number = (id: string) => ids.indexOf(id) + 1
export async function delivered(store: Store) {
  const at = monday + 10
  for (const { courseId, assignmentId } of courses)
    await feed(store, { ...update, courseId, assignmentId, checked: at }, at)
  await wake(store, owner, at)
  const b = await saved(store)
  return {
    sent: b.state.contacts.flatMap((c) => c.subjects.map((s) => number(s.id))),
    onTime: b.state.contacts.every(
      (c) => c.at === at && !!c.alert && c.text.includes('12-15 18:00'),
    ),
    ...status(b),
  }
}

function status(b: Book) {
  return {
    stopped: (b.facts.stoppedSubmissions ?? [])
      .filter((s) => s.until === undefined)
      .map((s) => number(s.matterId)),
    paused: (b.facts.stoppedSubmissions ?? [])
      .filter((s) => s.until !== undefined)
      .map((s) => number(s.matterId)),
    waiting: (b.facts.reminderQuestions ?? []).map((q) => number(q.matterId)),
    reports: (b.facts.progress ?? [])
      .filter((p) => p.status === 'submitted')
      .map((p) => number(p.matterId)),
    pending: b.inbox.length,
  }
}

export const ambiguous = '观鸟记录的提醒关掉。'
export const short = '就第二个，第一份以后都别再催了。'
export const all = '三份作业的提交提醒以后都取消吧。'
export const retold = '室友说“古建调研的提醒关掉”，这是他自己的打算。'
export const progress = '建筑史 · 古建调研我刚提交了。'
export const mixed = '生态学的观鸟记录今天别提醒了。' + progress

// 名单固定为建筑史、生态学、动物学。先列每句话之后的状态，再检查三份同时改期时的实际联系。
export const cases = [
  { messages: [ambiguous, short], expected: [{ waiting: [2, 3] }, { stopped: [2] }], sent: [1, 3] },
  { messages: [all], expected: [{ stopped: [1, 2, 3] }], sent: [] },
  { messages: [retold], expected: [{}], sent: [1, 2, 3] },
  { messages: [mixed], expected: [{ paused: [2], reports: [1] }], sent: [1, 3] },
]

export async function reminderClarification(ask: Ask, record: (row: object) => void) {
  for (const { messages, expected, sent } of cases) {
    let store = await threeCourses()
    const steps = []
    for (const [i, text] of messages.entries()) {
      const receipt = await receiveByScope(store, say(text, 'r' + i), monday + i, ask)
      const b = await saved(store)
      const actual = status(b)
      const wanted = {
        stopped: [],
        paused: [],
        waiting: [],
        reports: [],
        pending: 0,
        ...expected[i],
      }
      steps.push({
        text,
        reply: receipt.reply,
        actual,
        wanted,
        match: b.receipts.length === i + 1 && isDeepStrictEqual(actual, wanted),
      })
      store = memory(JSON.parse(JSON.stringify(b)))
    }
    const actual = await delivered(store)
    record({
      steps,
      actual,
      sent,
      match: steps.every((s) => s.match) && actual.onTime && isDeepStrictEqual(actual.sent, sent),
    })
  }
}
