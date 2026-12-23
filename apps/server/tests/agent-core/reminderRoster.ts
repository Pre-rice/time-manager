import { isDeepStrictEqual } from 'node:util'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByScope, wake } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { original } from './restored'

// 前、中、尾三项同时改期。中间和最后同题不同课，其余作业也有大量重名。
export async function roster(count: number) {
  const store = memory(blank())
  const courses = ['气象学', '有机化学', '概率论', '计算机网络', '新闻写作', '心理学']
  const tasks = Array.from({ length: count }, (_, i) => {
    const other = {
      course: courses[i % courses.length]!,
      courseId: String(700 + (i % courses.length)),
      title: '第' + (Math.floor(i / courses.length) + 1) + '次作业',
    }
    const item =
      i === 0
        ? original[0]!
        : i === count / 2
          ? original[1]!
          : i === count - 1
            ? { course: '动物学', courseId: '633', title: '观鸟记录' }
            : other
    return {
      kind: 'task',
      revision: 1,
      courseId: item.courseId,
      course: item.course,
      title: item.title,
      assignmentId: String(1000 + i),
    } as const
  })
  for (const t of tasks) {
    await feed(store, t)
    await feed(store, { ...sample, courseId: t.courseId, assignmentId: t.assignmentId })
  }
  for (const courseId of new Set(tasks.map((t) => t.courseId)))
    await feed(store, { ...coverage, courseId, read: null })
  return { store, tasks }
}

const cases = [
  { count: 12, text: '生态学的观鸟记录以后别催我了。', stopped: [7], waiting: [], sent: [1, 12] },
  {
    count: 30,
    text: '除了动物学的观鸟记录，别的作业都不用提醒。',
    stopped: Array.from({ length: 29 }, (_, i) => i + 1),
    waiting: [],
    sent: [30],
  },
  { count: 60, text: '把观鸟记录的提醒关掉吧。', stopped: [], waiting: [31, 60], sent: [1] },
]
export async function reminderRoster(ask: Ask, record: (row: object) => void) {
  for (const { count, text, ...expected } of cases) {
    const { store, tasks } = await roster(count)
    const receipt = await receiveByScope(store, say(text), monday, ask)
    const fresh = memory(JSON.parse(JSON.stringify(await saved(store))))
    const at = monday + 10
    for (const id of [1, count / 2 + 1, count]) {
      const { courseId, assignmentId } = tasks[id - 1]!
      await feed(fresh, { ...update, courseId, assignmentId, checked: at }, at)
    }
    await wake(fresh, owner, at)
    const { facts, state, inbox } = await saved(fresh)
    const number = (id: string) => tasks.findIndex((t) => matterId(t) === id) + 1
    const actual = {
      stopped: (facts.stoppedSubmissions ?? []).map((s) =>
        s.until === undefined ? number(s.matterId) : 0,
      ),
      waiting: (facts.reminderQuestions ?? []).map((s) => number(s.matterId)),
      sent: state.contacts.flatMap((c) => c.subjects.map((s) => number(s.id))),
    }
    const onTime = state.contacts.every(
      (c) => c.at === at && c.alert && c.text.includes('12-15 18:00'),
    )
    record({
      count,
      text,
      expected,
      actual,
      onTime,
      reply: receipt.reply,
      pending: inbox.length,
      match:
        !inbox.length && onTime && !state.readings.length && isDeepStrictEqual(actual, expected),
    })
  }
}
