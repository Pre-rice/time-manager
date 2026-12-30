import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive, wake } from '../../src/agent-core/durable'
import { evening, fresh, memory, monday } from './direct'
import { at } from './week'

export const morning = at(3, 9)
export function courses(owner?: string) {
  const book = fresh(owner)
  book.prefs.periods.push({ part: 'morning', start: morning, end: morning + 60 })
  const essay = book.facts.matters[0]!
  book.facts.matters[1] = {
    id: 'lab',
    title: '统计实验',
    done: false,
    remaining: null,
    due: at(4, 18),
    submission: {
      ...essay.submission!,
      courseId: 'stats',
      assignmentId: 'data',
      due: at(4, 18),
      assessment: null,
      intended: null,
      lock: null,
    },
  }
  return book
}

// 每句只给原话，不注入话题或上一步的正确答案。每一步核对履约状态，最后再实际唤醒。
const scenes = [
  {
    turns: [
      ['期末论文哪天交？', 'date', '', '18 09:00'],
      ['明晚来问我一次写完没，之前我说交了就不用问了。', 'add', '晚问完成'],
      ['等等，改到后天早上吧。', 'move', '早问完成'],
      ['我写完了，还没交。', 'answered', ''],
    ],
    messages: [],
  },
  {
    turns: [
      ['过阵子问我一次期末论文交没交。', 'clarify', ''],
      ['明晚吧。', 'add', '晚问提交'],
      ['明晚别问了，换个时间吧。', 'clarify', '暂停'],
      ['那就后天早上。', 'move', '早问提交'],
    ],
    messages: [[morning, '「期末论文」提交了吗？']],
  },
  {
    turns: [
      ['期末论文明晚再问一下我交没交。', 'add', '晚问提交'],
      ['统计实验的截止日期呢？', 'date', '晚问提交', '17 18:00', 'lab'],
      ['这份我交过了。', 'report', '晚问提交', '', 'lab'],
      ['期末论文写完了，但还没交。', 'report', '晚问提交'],
    ],
    messages: [[evening, '「期末论文」提交了吗？']],
  },
  {
    turns: [
      ['期末论文明晚问我一次进展。', 'add', '晚问进展'],
      ['室友说“改到后天早上”，他指的是自己的事。', 'none', '晚问进展'],
    ],
    messages: [[evening, '「期末论文」现在进展怎么样了？']],
  },
] as const

export async function dialogue(ask: Ask, record: (row: object) => void) {
  for (const scene of scenes) {
    const data = courses()
    const store = memory(data)
    const owner = 'student'
    const start = performance.now()
    const steps = []
    for (const [i, step] of scene.turns.entries()) {
      const [text, kind, expected, date, target = 'report'] = step
      const turn = { id: String(i), owner, text, conversation: 'main' }
      let decision: unknown
      const { reply, outcome, matterId } = await receive(
        store,
        turn,
        monday + i,
        async (system, input) => {
          decision = await ask(system, input)
          return decision
        },
      )
      const { book } = await store.load(owner)
      const actual =
        book.facts.checkIns
          ?.map((q) => {
            if (q.matterId !== 'report') return '问错对象'
            if (q.stop !== (q.topic === 'finished' ? 'submitted' : 'none')) return '停止条件不符'
            if (q.awaiting || q.needsTime)
              return q.awaiting && q.needsTime && q.topic === 'submitted' ? '暂停' : '暂停异常'
            const when = q.start === evening ? '晚' : q.start === morning ? '早' : '错时'
            return when + '问' + { finished: '完成', submitted: '提交', progress: '进展' }[q.topic]
          })
          .join() ?? ''
      const match =
        outcome.kind === kind &&
        (!(outcome.kind === 'report' || outcome.kind === 'answered') ||
          outcome.basis === (target === 'lab' ? 'submitted' : 'finished')) &&
        actual === expected &&
        (!date || reply.includes(date)) &&
        (kind === 'none' || matterId === target)
      steps.push({ text, decision, reply, matterId, actual, match })
      if (outcome.kind === 'invalid') break
    }
    for (const t of [evening, evening + 1, morning, morning + 1]) await wake(store, owner, t)
    const { book } = await store.load(owner)
    const messages = book.state.contacts.map((c) => [c.at, c.text])
    const match =
      steps.length === scene.turns.length &&
      steps.every((r) => r.match) &&
      JSON.stringify(messages) === JSON.stringify(scene.messages) &&
      !book.state.readings.length &&
      JSON.stringify(book.facts.matters) === JSON.stringify(data.facts.matters)
    record({
      steps,
      skipped: scene.turns.length - steps.length,
      messages,
      match,
      ms: Math.round(performance.now() - start),
    })
  }
}
