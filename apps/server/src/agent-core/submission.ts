import type { ElearningAssignment } from '@tm/shared/elearning'
import type { Matter } from './availability'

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
  const limit = due === null ? lock : lock === null ? due : Math.min(due, lock)
  return {
    ...item,
    due: limit,
    done: item.done || assignment?.completed === true,
    submission: {
      courseId,
      assignmentId,
      checked,
      submitted: assignment?.completed === true,
      unavailable,
      due,
      lock,
      assessment,
      intended,
    },
  }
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
