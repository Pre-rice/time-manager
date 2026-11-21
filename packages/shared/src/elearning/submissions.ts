import { z } from 'zod'
import { schoolSubmissionReceiptSchema } from '../contracts/agentSchool.js'

const id = z
  .union([z.number().int().positive().safe(), z.string().regex(/^\d+$/)])
  .transform(String)
const instant = z.iso.datetime({ offset: true })
const file = z.object({
  id,
  display_name: z.string().min(1),
  size: z.number().int().nonnegative().safe(),
  'content-type': z.string().min(1),
  uuid: z.string().min(1),
  locked_for_user: z.boolean(),
})

/** 提交与附件身份只接受平台字段；短期签名不进入持久记录。 */
export function parseSchoolFile(raw: unknown) {
  const value = file.extend({ url: z.url() }).parse(raw)
  if (value.locked_for_user) throw new Error('学校上传文件对当前账号锁定')
  return {
    id: value.id,
    name: value.display_name,
    size: value.size,
    contentType: value['content-type'],
    uuid: value.uuid,
    url: value.url,
  }
}

export function parseSchoolSubmission(raw: unknown, assignmentId: string, userId?: string) {
  const value = z
    .object({
      id,
      assignment_id: id,
      user_id: id,
      submission_type: z.string().nullable(),
      workflow_state: z.enum(['unsubmitted', 'submitted', 'pending_review', 'graded']),
      attempt: z.number().int().nonnegative().nullable(),
      submitted_at: instant.nullable(),
      attachments: z.array(file).optional(),
      extra_attempts: z.number().int().nonnegative().nullable(),
    })
    .parse(raw)
  if (value.assignment_id !== assignmentId || (userId && value.user_id !== userId))
    throw new Error('学校提交回执不属于指定作业或当前学校账号')
  if (value.submission_type === 'online_upload' && !value.attachments)
    throw new Error('文件提交回执缺少附件清单')
  if (value.workflow_state !== 'unsubmitted' && (!value.submitted_at || !value.attempt))
    throw new Error('学校提交回执缺少提交时刻或次数')
  return schoolSubmissionReceiptSchema.parse({
    id: value.id,
    assignmentId: value.assignment_id,
    userId: value.user_id,
    type: value.submission_type,
    state: value.workflow_state,
    attempt: value.attempt,
    submittedAt: value.submitted_at,
    extraAttempts: value.extra_attempts,
    files:
      value.attachments?.map((item) => ({
        id: item.id,
        name: item.display_name,
        size: item.size,
        contentType: item['content-type'],
        uuid: item.uuid,
      })) ?? [],
  })
}
export type SchoolSubmissionReceipt = ReturnType<typeof parseSchoolSubmission>

export function parseSchoolAssignment(raw: unknown, courseId: string, assignmentId: string) {
  const value = z
    .object({
      id,
      course_id: id,
      name: z.string().min(1),
      submission_types: z.array(z.string()),
      allowed_extensions: z.array(z.string()).nullable().optional(),
      allowed_attempts: z.number().int().min(-1),
      published: z.boolean(),
      locked_for_user: z.boolean(),
      unlock_at: instant.nullable(),
      lock_at: instant.nullable(),
    })
    .parse(raw)
  if (value.id !== assignmentId || value.course_id !== courseId)
    throw new Error('学校返回的作业与指定课程或作业不一致')
  return value
}

export function assertSchoolSubmissionAllowed(
  assignment: ReturnType<typeof parseSchoolAssignment>,
  submission: SchoolSubmissionReceipt,
  names: string[],
  resubmit: boolean,
  now = Date.now(),
) {
  if (
    !assignment.published ||
    assignment.locked_for_user ||
    (assignment.unlock_at && Date.parse(assignment.unlock_at) > now) ||
    (assignment.lock_at && Date.parse(assignment.lock_at) <= now)
  )
    throw new Error('学校作业未开放或已锁定，未提交')
  if (!assignment.submission_types.includes('online_upload'))
    throw new Error('本批只支持学校原生文件提交 online_upload')
  if (assignment.allowed_extensions === undefined)
    throw new Error('学校未返回允许的文件扩展名条件，需核对后再提交')
  if (submission.state !== 'unsubmitted' && !resubmit)
    throw new Error('学校已有提交，须明确批准重交当前成果版本')
  if (
    assignment.allowed_attempts !== -1 &&
    (submission.attempt ?? 0) >= assignment.allowed_attempts + (submission.extraAttempts ?? 0)
  )
    throw new Error('学校允许的提交次数已用完')
  if (!names.length) throw new Error('没有获准提交的成果文件')
  if (
    assignment.allowed_extensions?.length &&
    names.some(
      (name) =>
        !assignment.allowed_extensions!.some((extension) =>
          name.toLowerCase().endsWith('.' + extension.toLowerCase()),
        ),
    )
  )
    throw new Error('成果文件扩展名不符合学校作业要求')
}

/** 不猜上传字段；每个预签名字段须原样传输，file 在 multipart 最后。 */
export function parseSchoolUploadPreparation(raw: unknown) {
  return z
    .object({
      upload_url: z.url(),
      upload_params: z.record(z.string(), z.string()),
    })
    .parse(raw)
}
