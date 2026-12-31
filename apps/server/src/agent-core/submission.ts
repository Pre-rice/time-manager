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

// 只有本人在晨报选择的条件暂缓允许提前恢复。普通暂停和永久停联始终优先。
export function submissionStop(facts: Snapshot, id: string) {
  const stop = facts.stoppedSubmissions?.find((s) => s.matterId === id)
  if (!stop?.morning || stop.until === undefined) return stop
  const item = facts.matters.find((m) => m.id === id)
  if ((item?.due ?? Infinity) <= stop.until) return
  const reminder = item?.submission?.alert?.remindAt
  return reminder !== undefined && reminder < stop.until ? { ...stop, until: reminder } : stop
}

// 仅用于第二遍单独提出的疑点。应交和入口关闭取较早者，不能用一次猜测耗尽履约机会。
export function canDeferContact(item: Matter | undefined, until: number) {
  return !!item?.submission && !item.submission.unavailable && item.due !== null && item.due > until
}

// 停的是这份作业的提交提醒和改期警示。换一个消息来源不能绕开同一项约定。
export function submissionContactAt(facts: Snapshot, id: string) {
  const question = facts.reminderQuestions?.find((q) => q.matterId === id)
  if ((question && question.until === undefined) || facts.awaitingSubmissions?.includes(id)) return
  const stop = submissionStop(facts, id)
  if (stop && stop.until === undefined) return
  return Math.max(stop?.until ?? 0, question?.until ?? 0)
}

export function matterId(t: Pick<Submission, 'courseId' | 'assignmentId'>) {
  return JSON.stringify(['elearning', t.courseId, t.assignmentId])
}

// 同一分钟内无法确定先后。来源晚于自报也只代表记录不一致，不能据此撤回自报。
export type Mismatch = { turn: string; latest: string; reported: number; checked: number }
export function submissionMismatch(facts: Snapshot, item: Matter): Mismatch | undefined {
  const s = item.submission
  if (!s || s.unavailable || s.submitted || s.checked === null) return
  const report = facts.progress?.find((p) => p.matterId === item.id)
  if (report?.status === 'submitted' && report.at < s.checked)
    return {
      turn: report.firstSubmissionTurn ?? report.turn,
      latest: report.turn,
      reported: report.at,
      checked: s.checked,
    }
  return
}

export function describeMismatch(mismatch: Mismatch, time: (minute: number) => string) {
  return (
    '你在 ' +
    time(mismatch.reported) +
    ' 说已经交了，' +
    time(mismatch.checked) +
    ' 核对时 eLearning 仍显示未提交。可能是同步有延迟，建议确认一下提交回执。'
  )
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
    reopened?: boolean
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

function describeChange(s: Submission, time: (minute: number) => string) {
  const previous = s.alert?.previous
  if (!previous) return ''
  const changed = []
  for (const [key, name] of [
    ['due', '应交'],
    ['lock', '入口关闭'],
  ] as const) {
    const old = previous[key]
    if (old === s[key]) continue
    changed.push(old === null ? '原先未列' + name + '时间' : '原定' + name + '时间为 ' + time(old))
    if (key === 'lock' && s.lock === null) changed.push('现在未列入口关闭时间')
  }
  return changed.length ? '提交要求有变，' + changed.join('，') + '。' : ''
}

export function submissionDeadline(item: Matter) {
  const { lock, due } = item.submission!
  return lock !== null && lock === item.due && lock !== due ? '入口关闭' : '应交'
}

// 本人回看受阻的约定时，分开给出实际受限的时间、两项来源事实和核实时间。
// 没有查新时只展示旧记录，不把上次改期说成刚刚发现的变化。
export function submissionRecord(item: Matter, time: (minute: number) => string) {
  const s = item.submission!
  const { checked, unavailable, due, lock, assessment } = s
  const deadline = submissionDeadline(item)
  const evidence = {
    source: 'eLearning',
    checked,
    unavailable,
    due,
    lock,
    assessment,
    ...(s.alert?.previous && { previous: s.alert.previous }),
  }
  if (unavailable || checked === null)
    return { deadline, evidence, detail: describeSubmission(item, time) }
  const details = ['eLearning（' + time(checked) + ' 核实）']
  if (deadline === '入口关闭') details.push('当前入口关闭时间为 ' + time(lock!))
  details.push(
    due === null ? '未列应交时间' : (deadline === '应交' ? '当前' : '') + '应交时间为 ' + time(due),
  )
  if (lock !== null && deadline !== '入口关闭') details.push('入口关闭时间为 ' + time(lock))
  if (assessment !== null) details.push('教务考核时间为 ' + time(assessment))
  return { deadline, evidence, detail: details.join('，') + '。' + describeChange(s, time) }
}

// 约定和时限版本由原批次核对。只补上同一版中仍可能变化的核实时间与本人自报。
export type AlertEvidence = { checked: number; report?: string; reopened: boolean | null }

// 到点提醒只能说明查阅当时的平台记录。入口先关时先说关门，不能拿应交时间当作还有的余量。
function describeReminder(
  item: Matter,
  time: (minute: number) => string,
  evidence: AlertEvidence,
  fresh: boolean,
  mismatch?: Mismatch,
) {
  const s = item.submission!
  const alert = s.alert!
  const parts = ['「' + item.title + '」']
  if (s.due === null) {
    if (s.lock !== null) parts.push('提交入口于 ' + time(s.lock) + ' 关闭。')
    parts.push(s.lock === null ? '未列应交和入口关闭时间。' : '未列应交时间。')
  } else if (s.lock !== null && s.lock < s.due) {
    parts.push('提交入口于 ' + time(s.lock) + ' 关闭，早于应交时间 ' + time(s.due) + '。')
  } else {
    parts.push('应交时间为 ' + time(s.due) + (s.lock === s.due ? '，入口同时关闭。' : '。'))
    if (s.lock !== null && s.lock > s.due) parts.push('提交入口于 ' + time(s.lock) + ' 关闭。')
  }
  if (s.assessment !== null && s.assessment !== s.due)
    parts.push('教务考核时间另算，为 ' + time(s.assessment) + '。')
  if (fresh) {
    parts.push(describeChange(s, time))
    // 旧存档没有单列重开信息，保留原警示。
    if (evidence.reopened === null) parts.push(alert.advice)
    else if (evidence.reopened) parts.push('此前平台曾显示已提交。')
  }
  parts.push(
    mismatch
      ? describeMismatch(mismatch, time)
      : time(evidence.checked) + ' 查阅 eLearning 时，提交状态为「未提交」。',
  )
  return parts.join('')
}

export function describeAlert(
  item: Matter,
  {
    fresh,
    remind,
    evidence,
  }: { fresh: boolean; remind: boolean; evidence: AlertEvidence | undefined },
  mismatch?: Mismatch,
) {
  const alert = item.submission!.alert!
  const zone = createBusinessTimeZone(alert.timeZone)
  const time = (t: number) => zone.format(new Date(t * 60000)).slice(0, 16)
  if (evidence) return describeReminder(item, time, evidence, fresh, mismatch)
  // 还原旧批次时须逐字核对登记的原文。
  return (
    describeSubmission(item, time) +
    (fresh ? describeChange(item.submission!, time) : '') +
    (fresh ? alert.advice : '') +
    (mismatch ? describeMismatch(mismatch, time) : '') +
    (remind ? '快到提交时限了，记得留出上传的时间。' : '')
  )
}
