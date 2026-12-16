import type { Evidence, Query, Coverage } from '../../src/agent-core/evidence'
import type { Store } from '../../src/agent-core/durable'
import { observe, configure } from '../../src/agent-core/inquiry'
import { fresh, monday } from './direct'
import { at } from './week'

export const exam = { term: '2026秋', section: 'LT101.01', examId: '考核-2' }
export const task = {
  kind: 'task',
  courseId: '412',
  assignmentId: '344',
  course: '学术写作',
  title: '期末论文',
  revision: 1,
  exam,
} as const
export const assessment = { kind: 'assessment', exam, revision: 1, at: at(5, 18) } as const
export const coverage = {
  kind: 'coverage',
  courseId: task.courseId,
  revision: 1,
  read: { grant: '仅核实写作课的提交要求', until: at(7, 12), reads: 3 },
  warn: '这门课的提交要求有问题及时告诉我。',
} as const
export function blank(owner = 'student') {
  const book = fresh(owner)
  book.facts.matters = []
  return book
}

export function feed(store: Store, event: Evidence | Coverage, now = monday, owner = 'student') {
  if (event.kind === 'coverage') return configure(store, owner, now, event)
  return observe(store, owner, now, { owner, event })
}

export function response(
  q: Query,
  checked = monday,
  due: number | null = at(4, 18),
  lock: number | null = at(6, 18),
  submitted = false,
) {
  const date = (t: number | null) => (t === null ? null : new Date(t * 60000).toISOString())
  return {
    ...q,
    checked,
    data: {
      id: q.assignmentId,
      name: '期末论文',
      due_at: date(due),
      lock_at: date(lock),
      submission: { workflow_state: submitted ? 'submitted' : 'unsubmitted' },
    },
  }
}
export const sample = {
  kind: 'sample',
  courseId: task.courseId,
  assignmentId: task.assignmentId,
  due: at(4, 18),
  lock: at(6, 18),
  checked: monday,
  submitted: false,
  revision: 1,
} as const
