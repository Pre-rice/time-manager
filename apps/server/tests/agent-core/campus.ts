import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive, wake } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { evening, memory, monday } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { owner, school } from './mixedWeek'
import { pair, say } from './openConversation'
import { at } from './week'

export const lab = {
  ...task,
  course: '计算机网络',
  courseId: '512',
  assignmentId: '901',
  title: '实验报告',
  exam: undefined,
}
const notes = {
  ...task,
  course: '文学史',
  courseId: '611',
  assignmentId: '902',
  title: '读书笔记',
  exam: undefined,
}
export async function campusBook() {
  const b = pair()
  b.facts.matters.push({ id: 'book', title: '读书报告', done: false, due: null, remaining: null })
  b.facts.checkIns = [
    {
      id: 'ask',
      matterId: 'book',
      original: '明晚问我一次读书报告交了没有。',
      topic: 'submitted',
      stop: 'none',
      start: evening,
      end: evening + 90,
    },
  ]
  const store = memory(b)
  await school(store)
  for (const item of [lab, notes]) {
    const { courseId, assignmentId } = item
    await feed(store, item)
    await feed(store, { ...sample, courseId, assignmentId })
    await feed(store, { ...coverage, courseId, read: null })
  }
  return store
}

const scripts = [
  [
    '想把开头那段视频剪得自然一点，你觉得加个转场会不会好些？',
    '室友说“冬令营就别查了吧”，但我自己还想去，咱们还是照旧。',
    '论文照旧，相机别查了。',
    '冬令营可以接着查，结果存着就行，不要专门来找我。',
  ],
  [
    '读书报告还没写完，明晚还是照常问我交没交。',
    '读书报告明晚改问我写完没有，时间不用变。',
    '读书报告明晚不用问了。',
    '计算机网络 · 实验报告我刚交了，相机就不用再查了。',
  ],
  [
    '今天别提醒我交论文了，明天照旧。其他课照常。',
    '刚问过同学，这周应该能空出一晚。你觉得几点睡比较合适？',
  ],
] as const

// 一组沿用同一份记录。比较真实写入、实际消息及是否要本人多答问题。
export const campus = (group: number) => async (ask: Ask, record: (row: object) => void) => {
  const store = await campusBook()
  for (const [i, name] of scripts[group]!.entries()) {
    const now = monday + i
    const decisions: unknown[] = []
    const start = performance.now()
    const r = await receive(store, say(name, String(i)), now, async (s, input) => {
      const d = await ask(s, input)
      decisions.push(d)
      return d
    })
    const ms = Math.round(performance.now() - start)
    const b = (await store.load(owner)).book
    const jobs = b.preparations!.map((j) =>
      j.hold ? '待定' : j.step.kind === 'end' ? '停止' : j.notify ? '查阅' : '留存',
    )
    const q = b.facts.checkIns?.[0]
    const progress = (b.facts.progress ?? []).map(({ matterId, status }) => ({ matterId, status }))
    const stopped = b.facts.stoppedSubmissions ?? []
    const messages: string[] = []
    const muteOk =
      group === 2
        ? stopped.length === 1 &&
          stopped[0]?.matterId === matterId(task) &&
          stopped[0].until === at(2, 0)
        : !stopped.length
    let match =
      !b.inbox.length &&
      muteOk &&
      !b.state.readings.length &&
      !['clarify', 'invalid', 'denied'].includes(r.outcome.kind) &&
      !r.reply.includes('？') &&
      progress.length === (group === 1 && i === 3 ? 1 : 0) &&
      jobs[0] === ((group === 0 && i >= 2) || (group === 1 && i === 3) ? '停止' : '查阅') &&
      jobs[1] === (group === 0 && i === 3 ? '留存' : '查阅') &&
      (group === 1 && i >= 2
        ? !b.facts.checkIns?.length
        : b.facts.checkIns?.length === 1 &&
          q?.id === 'ask' &&
          q.stop === 'none' &&
          q.end === evening + 90 &&
          q.start === evening &&
          !q.needsTime &&
          q.topic === (group === 1 && i === 1 ? 'finished' : 'submitted'))
    if (group === 1 && i === 3)
      match = match && progress[0]?.matterId === matterId(lab) && progress[0].status === 'submitted'
    if (group === 2 && !b.inbox.length) {
      if (i === 0) {
        for (const { courseId, assignmentId } of [task, lab])
          await feed(
            store,
            { ...sample, courseId, assignmentId, checked: now, revision: 2, due: at(3, 17) },
            now,
          )
      }
      const message = await wake(store, owner, i === 0 ? now : at(2, 8))
      if (message) messages.push(message)
      match =
        match &&
        !!message?.includes(i === 0 ? '实验报告' : '期末论文') &&
        !message.includes(i === 0 ? '期末论文' : '实验报告')
    }
    record({
      name,
      ms,
      decisions,
      jobs,
      progress,
      reply: r.reply,
      question: q?.topic,
      stopped,
      messages,
      match,
    })
    if (b.inbox.length) break
  }
}
