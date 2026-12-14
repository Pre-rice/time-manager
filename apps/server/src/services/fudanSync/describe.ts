/**
 * 落库时写进 `description` 的补充信息（教务/eLearning 给了，而表里没有专门列）。
 *
 * 为什么单独一个文件（2026-09-18 整理）：这几个函数各自只依赖**解析产物类型**，
 * 与数据库、运行状态完全无关 —— 纯函数应该跟纯函数待在一起。
 */
import type { BusinessTimeZone } from '@tm/shared'
import type { ElearningAssignment, ElearningTerm } from '@tm/shared/elearning'
import type { FudanCourse, FudanCourseActivity, FudanExam } from '@tm/shared/fudan'

// ─────────────────────────────────────────────────────────────────────────────
// 描述文本：教务给了、而 events 没有专门列的信息
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 课程的补充信息（教师、周次原文、学分…）。
 *
 * 为什么写进 `description`：`events` 表里没有「教师 / 学分 / 课程性质」这些列，
 * 而**丢字段是不允许的**（铁律）。description 是唯一能承载它们的地方。
 *
 * 为什么连**周次原文**也存：RRULE 是它的等价表达，但「原文」是将来重新推算的
 * 依据（节次 → 时刻的对照表哪天改了，只有原文还在才能重算）。
 */
export function courseDescription(
  course: FudanCourse,
  activity: FudanCourseActivity,
): string | null {
  const lines: string[] = []

  const teachers = activity.teachers.length > 0 ? activity.teachers : course.teachers
  if (teachers.length > 0) lines.push(`教师：${teachers.join('、')}`)

  lines.push(`周次：${activity.weekIndexesRaw}`)

  const meta: string[] = []
  if (course.credits !== null) meta.push(`学分 ${course.credits}`)
  if (course.courseCode !== null) meta.push(`课程代码 ${course.courseCode}`)
  if (course.courseType !== null) meta.push(course.courseType)
  if (meta.length > 0) lines.push(meta.join(' · '))

  return lines.length === 0 ? null : lines.join('\n')
}

/**
 * eLearning 作业的补充信息 —— **只写 `tasks` 表里没有对应列的东西**。
 *
 * 截止时间由 `tasks.deadline` 承担（= `due_at ?? lock_at`），所以这里**不重复它**，
 * 只补两样：
 *   - `unlock_at`（什么时候可以开始交）
 *   - `lock_at`（最后可交时间）—— 仅当它与截止时间**不是同一个时刻**时才有信息量
 *     （数据结构 Lab 2：应交 09-22、最后可交 09-29）
 *
 * 时间按**业务时区**格式化：用户在界面上看到的是北京时间，
 * 而不是 UTC 的 `2026-09-21T15:59:59Z`。
 */
export function assignmentDescription(
  tz: BusinessTimeZone,
  assignment: ElearningAssignment,
): string | null {
  // 第一条永远是**含教学班号的完整课程名**：标题里只留了课程名，
  // 班号（`CS99901.04`）与教务那边的 `lessonCode` 是同一个东西，
  // 丢掉它就没法把作业和课表上的那门课对上。
  const lines: string[] = [`课程：${assignment.courseName}`]

  if (assignment.unlockAt !== null) {
    lines.push(`可开始提交：${formatBusinessStamp(tz, assignment.unlockAt)}`)
  }
  if (
    assignment.lockAt !== null &&
    (assignment.deadline === null || assignment.lockAt.getTime() !== assignment.deadline.getTime())
  ) {
    lines.push(`最后可交：${formatBusinessStamp(tz, assignment.lockAt)}`)
  }

  const meta: string[] = []
  if (assignment.submissionTypes.length > 0) meta.push(assignment.submissionTypes.join('/'))
  if (assignment.pointsPossible !== null) meta.push(`满分 ${String(assignment.pointsPossible)}`)
  if (meta.length > 0) lines.push(meta.join(' · '))

  if (assignment.htmlUrl !== null) lines.push(assignment.htmlUrl)

  return lines.length === 0 ? null : lines.join('\n')
}

/** 业务时区下的一条时刻，形如 `2026-09-22 23:59` */
export function formatBusinessStamp(tz: BusinessTimeZone, at: Date): string {
  const dt = tz.toBusinessDateTime(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(dt.year)}-${pad(dt.month)}-${pad(dt.day)} ${pad(dt.hour)}:${pad(dt.minute)}`
}

/** 学期在失败条目里的展示：`2026-08-23 ~ 2027-01-17`（业务时区日期） */
export function formatTermRange(term: ElearningTerm): string {
  const day = (at: Date | null): string => (at === null ? '?' : at.toISOString().slice(0, 10))
  return `${day(term.startAt)} ~ ${day(term.endAt)}`
}

/** 考试的补充信息（座位号、监考教师、原始时间文本）—— 理由同 `courseDescription` */
export function examDescription(exam: FudanExam): string | null {
  const parts: string[] = []
  if (exam.seat !== null) parts.push(`座位号：${exam.seat}`)
  if (exam.teachers.length > 0) parts.push(`监考：${exam.teachers.join('、')}`)
  if (exam.dateRaw.length > 0 || exam.timeRangeRaw.length > 0) {
    parts.push(`原始时间：${exam.dateRaw} ${exam.timeRangeRaw}`.trim())
  }
  return parts.length === 0 ? null : parts.join('；')
}
