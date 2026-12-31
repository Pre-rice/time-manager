import { parseAssignments } from '@tm/shared/elearning'
import { z } from 'zod'
import {
  canDeferContact,
  matterId,
  withSubmission,
  reminderRevision,
  type Submission,
} from './submission'
export { matterId } from './submission'
import type { Book } from './durable'
import { refreshSignals } from './attribution'

// 版本仅在同一来源、同一对象内可比。只有明确引用能把教务时间写进课程事实。
const id = z.string().trim().min(1)
const revision = z.int().positive()
const target = { courseId: id, assignmentId: id }
const exam = z.strictObject({ term: id, section: id, examId: id })
const coverage = z.strictObject({
  kind: z.literal('coverage'),
  courseId: id,
  revision,
  read: z.strictObject({ grant: id, until: z.int(), reads: z.int().positive() }).nullable(),
  warn: z.string().trim().min(1).nullable(),
  reminder: z.strictObject({ original: id, lead: z.int().positive() }).optional(),
})
const assessment = z.strictObject({
  kind: z.literal('assessment'),
  exam,
  revision,
  at: z.int().nullable(),
  description: id.optional(),
})
const bulletin = z.strictObject({
  kind: z.literal('bulletin'),
  source: id.refine((s) => s !== '教务'),
  author: id.optional(),
  id,
  revision,
  publishedAt: z.int(),
  text: id,
})
const task = z.strictObject({
  kind: z.literal('task'),
  ...target,
  revision,
  course: id,
  title: id,
  exam: exam.optional(),
})
const sample = z.strictObject({
  kind: z.literal('sample'),
  ...target,
  revision,
  checked: z.int(),
  due: z.int().nullable(),
  lock: z.int().nullable(),
  submitted: z.boolean(),
})
const event = z.discriminatedUnion('kind', [assessment, task, sample, bulletin])
export type Evidence = z.infer<typeof event>
export type Coverage = z.infer<typeof coverage>
type Task = z.infer<typeof task>
type Sample = z.infer<typeof sample>
type Target = Pick<Task, 'courseId' | 'assignmentId'>
export type Query = Target & { owner: string; revision: number; purpose: 'submission' }
export type Answer = Target & { owner: string; revision: number; checked: number; data: unknown }
type Attempt = Query & {
  grant: string
  started: number
  expires: number
  result?: 'verified' | 'unavailable' | 'interrupted' | 'superseded'
  ended?: number
}
export type School = {
  asOf: number
  courses: Coverage[]
  exams: z.infer<typeof assessment>[]
  bulletins?: z.infer<typeof bulletin>[]
  tasks: (Task & { observedAt?: number })[]
  samples: (Sample & { reopened?: number; previous?: Pick<Sample, 'due' | 'lock'> })[]
  attempts: Attempt[]
}

const matches = (a: Target, b: Target) =>
  a.courseId === b.courseId && a.assignmentId === b.assignmentId
const sameExam = (a: Task['exam'], b: Task['exam']) =>
  !!a && !!b && a.term === b.term && a.section === b.section && a.examId === b.examId

// 不把错误、缺项或未知提交状态解释成「未交」。只接收本次对象的单条完整答复。
export function fromPlatform(query: Query, answer: Answer, started: number, now: number): Sample {
  if (
    query.owner !== answer.owner ||
    !matches(query, answer) ||
    answer.revision < query.revision ||
    answer.checked < started ||
    answer.checked > now
  )
    throw new Error('答复范围或时效不符')
  z.object({
    due_at: z.iso.datetime({ offset: true }).nullable(),
    lock_at: z.iso.datetime({ offset: true }).nullable(),
    submission: z.object({ workflow_state: z.enum(['submitted', 'graded', 'unsubmitted']) }),
  }).parse(answer.data)
  // 保留平台原始关联编号，交给与整批同步相同的归属检查。
  const [row] = parseAssignments([answer.data], { id: query.courseId, name: '课程' })
  if (!row || row.id !== query.assignmentId) throw new Error('作业标识不符')
  const minute = (t: Date | null) => (t ? Math.floor(t.getTime() / 60000) : null)
  return sample.parse({
    kind: 'sample',
    courseId: row.courseId,
    assignmentId: row.id,
    revision: answer.revision,
    checked: answer.checked,
    due: minute(row.dueAt),
    lock: minute(row.lockAt),
    submitted: row.completed,
  })
}

function replace<T extends { revision: number }>(list: T[], current: T | undefined, next: T) {
  if (current && current.revision >= next.revision) return false
  if (current) list[list.indexOf(current)] = next
  else list.push(next)
  return true
}

function initialize(book: Book, now: number): School {
  if (!Number.isSafeInteger(now)) throw new Error('无效的记录时间')
  return (book.school ??= {
    asOf: now,
    courses: [],
    exams: [],
    tasks: [],
    samples: [],
    attempts: [],
  })
}

export function authorize(book: Book, input: Coverage, now: number) {
  const row = coverage.parse(input)
  const { courses, attempts } = initialize(book, now)
  const old = courses.find((c) => c.courseId === row.courseId)
  if (old && old.revision >= row.revision) return false
  if (
    row.read &&
    (courses.some((c) => c !== old && c.read?.grant === row.read!.grant) ||
      (old?.read?.grant !== row.read.grant && attempts.some((a) => a.grant === row.read!.grant)))
  )
    throw new Error('不能复用其他范围或已停用的查证授权')
  replace(courses, old, row)
  project(book, now)
  return true
}

export function ingest(book: Book, input: Evidence, now: number) {
  const row = event.parse(input)
  const { exams, tasks, samples } = initialize(book, now)
  if (row.kind === 'bulletin') {
    if (row.publishedAt > now) throw new Error('消息发布时间晚于当前时间')
    const list = (book.school!.bulletins ??= [])
    if (
      !replace(
        list,
        list.find((b) => b.source === row.source && b.id === row.id),
        row,
      )
    )
      return false
  } else if (row.kind === 'assessment') {
    if (
      !replace(
        exams,
        exams.find((e) => sameExam(e.exam, row.exam)),
        row,
      )
    )
      return false
  } else if (row.kind === 'task') {
    if (row.exam && tasks.some((t) => !matches(t, row) && sameExam(t.exam, row.exam)))
      throw new Error('考核关联有歧义')
    if (
      !replace(
        tasks,
        tasks.find((t) => matches(t, row)),
        { ...row, observedAt: now },
      )
    )
      return false
  } else {
    if (row.checked > now) throw new Error('核对时间晚于当前时间')
    const prior = samples.find((s) => matches(s, row))
    if (prior && (row.checked < prior.checked || row.revision <= prior.revision)) return false
    if (tasks.some((t) => matches(t, row) && t.revision > row.revision)) return false
    const moved = prior && (prior.due !== row.due || prior.lock !== row.lock)
    const reopened = row.submitted ? undefined : prior?.submitted ? row.revision : prior?.reopened
    const previous = row.submitted
      ? undefined
      : moved
        ? { due: prior.due, lock: prior.lock }
        : prior?.previous
    replace(samples, prior, {
      ...row,
      ...(reopened && { reopened }),
      ...(previous && { previous }),
    })
    if (prior?.submitted && !row.submitted) {
      // 上一轮的自报仍可在原消息回执中追溯，不能再扣减这一轮的工作量。
      book.facts.progress =
        book.facts.progress?.filter((p) => p.matterId !== matterId(row) || p.at > row.checked) ?? []
    }
  }
  project(book, now)
  return true
}

// 交给调度器的可读范围和本人能看到的缺口使用同一份判定。
function needFor(school: School, t: Task, now: number) {
  const baseline = school.samples.find((s) => matches(s, t))
  if (baseline && baseline.revision >= t.revision) return
  const read = school.courses.find((c) => c.courseId === t.courseId)?.read
  if (!read) return '没有查阅授权'
  if (read.until <= now) return '查阅授权已到期'
  const used = school.attempts.filter((a) => a.grant === read.grant)
  const prior = used.find((a) => matches(a, t) && a.revision === t.revision)
  if (prior?.result)
    return prior.result === 'unavailable'
      ? '未能核实'
      : prior.result === 'interrupted'
        ? '上次查阅中断'
        : '上次查阅已失效'
  if (!prior && used.length >= read.reads) return '查阅次数已用完'
  return { read, prior }
}

function gap(school: School, t: Task, now: number) {
  const need = needFor(school, t, now)
  return typeof need === 'string' ? undefined : need
}

// coverage 是约定，不是课程作业清单。单条样本也可能先于带名称的任务到达。
export function submissionScope(book: Book, now: number) {
  const school = book.school
  if (!school) return { withoutTasks: [], unmatched: [], gaps: [] }
  const { tasks } = school
  const courses = new Set(tasks.map((t) => t.courseId))
  const known = new Set(tasks.map(matterId))
  const gaps: { matterId: string; reason: string }[] = []
  for (const task of tasks) {
    const need = needFor(school, task, now)
    if (!need) continue
    let reason = book.inbox.length ? '等待处理收件' : '待核实'
    if (typeof need === 'string') reason = need
    else if (need.prior) reason = need.prior.expires <= now ? '查阅已超时' : '等待查阅结果'
    gaps.push({ matterId: matterId(task), reason })
  }
  const withoutTasks = school.courses.filter((c) => !courses.has(c.courseId)).map((c) => c.courseId)
  const unmatched = school.samples
    .filter((s) => !known.has(matterId(s)))
    .map(({ courseId, assignmentId, checked, submitted, due, lock }) => ({
      courseId,
      assignmentId,
      checked,
      submitted,
      due,
      lock,
    }))
  return { withoutTasks, unmatched, gaps }
}

export function nextCheck(book: Book, now: number) {
  const school = book.school
  if (!school) return
  const running = school.attempts.find((a) => !a.result)
  if (running) {
    const t = school.tasks.find((t) => matches(t, running))
    const need = t && gap(school, t, now)
    return {
      at: need?.prior === running ? Math.min(need.read.until, running.expires) : now,
      running,
    }
  }
  if (book.inbox.length) return
  for (const t of school.tasks) {
    const need = gap(school, t, now)
    if (!need) continue
    const query: Query = {
      owner: book.facts.owner,
      courseId: t.courseId,
      assignmentId: t.assignmentId,
      revision: t.revision,
      purpose: 'submission',
    }
    return { at: now, query, read: need.read }
  }
  return
}

function advice(s: Submission, baseline: School['samples'][number] | undefined) {
  if (s.unavailable)
    return s.checked === null
      ? (s.assessment === null ? '' : '考核日期不能代替应交时间。') + '你有这项作业的提交说明吗？'
      : '课程有更新，这份记录可能已经过时。能确认最新的提交要求吗？'
  const parts = []
  if (baseline?.reopened) parts.push('之前显示已交，现在平台显示未提交，请核对是否需要重交。')
  if (s.due === null)
    parts.push(
      s.lock === null ? '这项作业另有应交时间吗？' : '关闭时间只说明入口何时关闭。另有应交时间吗？',
    )
  else if (s.assessment !== null && s.assessment !== s.due)
    parts.push('两个日期不同。按时提交要看应交时间，考核时间另算。')
  if (s.due !== null && s.lock !== null && s.lock < s.due)
    parts.push('先按较早的关闭时间留出提交余量。')
  return parts.join('')
}

// 每次从最新成功记录推导，保留本人的安排。没有来源证明时不捏造用时，也不把考试本身变成论文。
export function project(book: Book, now: number) {
  const { facts, school } = book
  if (!school) return
  school.asOf = Math.max(now, school.asOf)
  for (const t of school.tasks) {
    const id = matterId(t)
    const current = facts.matters.find((m) => m.id === id)
    const baseline = school.samples.find((s) => matches(s, t))
    const s: Submission = {
      courseId: t.courseId,
      assignmentId: t.assignmentId,
      due: baseline?.due ?? null,
      lock: baseline?.lock ?? null,
      checked: baseline?.checked ?? null,
      submitted: baseline?.submitted ?? false,
      unavailable: !baseline || baseline.revision < t.revision,
      assessment: school.exams.find((e) => sameExam(e.exam, t.exam))?.at ?? null,
      intended: current?.submission?.intended ?? null,
    }
    const item = withSubmission(
      {
        id,
        title: t.course + ' · ' + t.title,
        remaining: current?.remaining ?? null,
        done: !!current?.done && !current.submission?.submitted,
      },
      s,
    )
    const course = school.courses.find((c) => c.courseId === t.courseId)
    if (course && !item.done && !gap(school, t, school.asOf)) {
      const text = course.warn ? advice(s, baseline) : ''
      const previous = s.unavailable || !course.warn ? undefined : baseline?.previous
      const remindAt =
        course.reminder && item.due !== null && !s.unavailable
          ? item.due - course.reminder.lead
          : undefined
      if (text || previous || remindAt !== undefined) {
        const key = JSON.stringify([
          id,
          s.due,
          s.lock,
          course.warn && s.assessment,
          s.unavailable,
          baseline?.reopened,
        ])
        s.alert = {
          timeZone: book.prefs.timeZone,
          advice: text,
          reopened: !!(course.warn && baseline?.reopened),
          key,
          ...(previous && { previous }),
          ...(remindAt !== undefined && { remindAt }),
        }
      }
    }
    if (current) Object.assign(current, item)
    else facts.matters.push(item)
  }
  if (facts.reminderQuestions?.length)
    facts.reminderQuestions = facts.reminderQuestions.filter((q) => {
      const item = facts.matters.find((m) => m.id === q.matterId)
      if (q.until !== undefined && !canDeferContact(item, q.until)) return false
      const course = school.courses.find((c) => c.courseId === item?.submission?.courseId)
      return item?.title === q.title && reminderRevision(facts, course) === q.revision
    })
  refreshSignals(book, now)
  facts.version++
}
