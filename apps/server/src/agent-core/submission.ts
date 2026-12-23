import { createHash } from 'node:crypto'
import type { Coverage } from './evidence'
import type { ElearningAssignment } from '@tm/shared/elearning'
import { createBusinessTimeZone } from '@tm/shared'
import type { Matter } from './availability'
import type { Snapshot } from './actions'

// 一份作业可能只有群消息里的时限差异需要提醒。使用约定内容识别版本，改期或新增材料不换版。
export function signalRule(facts: Snapshot) {
  const rule = facts.signalRule
  if (
    rule?.sources.length &&
    rule.original.trim() &&
    rule.conversation.trim() &&
    Number.isSafeInteger(rule.lead) &&
    rule.lead > 0
  )
    return rule
  return undefined
}

export function reminderRevision(facts: Snapshot, course: Coverage | undefined) {
  const source = signalRule(facts)
  if (!source) return course?.warn || course?.reminder ? course.revision : undefined
  return createHash('sha256')
    .update(
      JSON.stringify([
        course?.revision,
        source.original,
        source.conversation,
        source.lead,
        [...source.sources].sort(),
      ]),
    )
    .digest('hex')
}

// 停的是这份作业的提交提醒和改期警示。换一个消息来源不能绕开同一项约定。
export function submissionContactAt(facts: Snapshot, id: string) {
  if (
    facts.reminderQuestions?.some((q) => q.matterId === id) ||
    facts.awaitingSubmissions?.includes(id)
  )
    return
  const stop = facts.stoppedSubmissions?.find((s) => s.matterId === id)
  return stop ? stop.until : 0
}

export function matterId(t: Pick<Submission, 'courseId' | 'assignmentId'>) {
  return JSON.stringify(['elearning', t.courseId, t.assignmentId])
}

// 已由调用方按账号、课程、任务标识关联。业务时钟精度为分钟，试排向前取整。
export type Submission = {
  courseId: string
  assignmentId: string
  checked: number | null
  submitted: boolean
  unavailable: boolean
  due: number | null
  lock: number | null
  assessment: number | null
  intended: number | null
  alert?: {
    key: string
    timeZone: string
    advice: string
    previous?: Pick<Submission, 'due' | 'lock'>
    remindAt?: number
  }
}

type Evidence = {
  courseId: string
  assignmentId: string
  assessment: number | null
  intended: number | null
} & (
  | { unavailable: boolean; checked: number; assignment: ElearningAssignment }
  | { unavailable: true; checked: null; assignment: null }
)

export function coursework(item: Omit<Matter, 'due' | 'submission'>, evidence: Evidence): Matter {
  const { assignment, courseId, assignmentId, assessment, intended, checked, unavailable } =
    evidence
  if (assignment && (assignment.id !== assignmentId || assignment.courseId !== courseId))
    throw new Error('提交记录与关联的课程或作业不符')
  const minute = (at: Date | null | undefined) => (at ? Math.floor(at.getTime() / 60000) : null)
  const due = minute(assignment?.dueAt)
  const lock = minute(assignment?.lockAt)
  if (
    [due, lock, assessment, intended, checked].some((t) => t !== null && !Number.isSafeInteger(t))
  )
    throw new Error('无效的作业时间')
  // 应交与关门是两种限制。考核和打算动手的时间都不能代替其中任何一种。
  return withSubmission(item, {
    courseId,
    assignmentId,
    checked,
    submitted: assignment?.completed === true,
    unavailable,
    due,
    lock,
    assessment,
    intended,
  })
}

export function withSubmission(
  item: Omit<Matter, 'due' | 'submission'>,
  submission: Submission,
): Matter {
  const { due, lock, submitted } = submission
  const limit = due === null ? lock : lock === null ? due : Math.min(due, lock)
  return { ...item, due: limit, done: item.done || submitted, submission }
}

export function describeSubmission(item: Matter, time: (minute: number) => string) {
  const s = item.submission
  if (!s) return ''
  const parts = []
  if (s.unavailable)
    parts.push(
      s.checked === null
        ? '未能核实 eLearning 提交要求'
        : `eLearning 暂时无法查新，以下提交信息来自 ${time(s.checked)} 的记录`,
    )
  if (s.checked !== null) {
    parts.push(s.due === null ? 'eLearning 未列应交时间' : `eLearning 应交时间为 ${time(s.due)}`)
    if (s.lock !== null) parts.push(`提交入口于 ${time(s.lock)} 关闭`)
    if (s.due !== null && s.lock !== null && s.lock < s.due)
      parts.push('入口比应交时间更早关闭，请先核实')
  }
  if (s.assessment !== null) parts.push(`教务考核时间为 ${time(s.assessment)}`)
  if (s.intended !== null) parts.push(`你原想 ${time(s.intended)} 开始`)
  return `「${item.title}」${parts.join('，')}。`
}

export function describeAlert(
  item: Matter,
  { fresh, included, remind }: { fresh: boolean; included: boolean; remind: boolean },
) {
  const alert = item.submission!.alert!
  const zone = createBusinessTimeZone(alert.timeZone)
  const time = (t: number) => zone.format(new Date(t * 60000)).slice(0, 16)
  const changed = []
  if (fresh && alert.previous) {
    for (const [key, name] of [
      ['due', '应交'],
      ['lock', '入口关闭'],
    ] as const) {
      const old = alert.previous[key]
      if (old !== item.submission![key])
        changed.push(
          old === null ? '原先未列' + name + '时间' : '原定' + name + '时间为 ' + time(old),
        )
    }
  }
  return (
    (included ? '「' + item.title + '」' : describeSubmission(item, time)) +
    (changed.length ? '提交要求有变，' + changed.join('，') + '。' : '') +
    (fresh ? alert.advice : '') +
    (remind ? '快到提交时限了，记得留出上传的时间。' : '')
  )
}
