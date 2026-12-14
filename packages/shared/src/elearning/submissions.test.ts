import { describe, expect, it } from 'vitest'
import {
  assertSchoolSubmissionAllowed,
  parseSchoolAssignment,
  parseSchoolFile,
  parseSchoolSubmission,
} from './submissions.js'

const assignment = () => ({
  id: 34,
  course_id: 12,
  name: '实验',
  submission_types: ['online_upload'],
  allowed_extensions: ['pdf'],
  allowed_attempts: 2,
  published: true,
  locked_for_user: false,
  unlock_at: null,
  lock_at: null,
})
const receipt = () => ({
  id: 77,
  assignment_id: 34,
  user_id: 8,
  submission_type: null,
  workflow_state: 'unsubmitted',
  attempt: null,
  submitted_at: null,
  extra_attempts: null,
})

describe('学校文件提交协议严格解析', () => {
  it('核对作业、学校账号，不能接受缺失附件或提交时刻', () => {
    expect(parseSchoolSubmission(receipt(), '34', '8')).toMatchObject({ id: '77', files: [] })
    expect(() => parseSchoolSubmission(receipt(), '35')).toThrow('不属于')
    expect(() => parseSchoolSubmission(receipt(), '34', '9')).toThrow('不属于')
    expect(() =>
      parseSchoolSubmission({ ...receipt(), submission_type: 'online_upload' }, '34'),
    ).toThrow('附件')
    expect(() =>
      parseSchoolSubmission({ ...receipt(), workflow_state: 'submitted' }, '34'),
    ).toThrow('时刻')
  })
  it('按 Canvas 协议处理省略的扩展名限制，校验锁定、开放时刻、次数和重交', () => {
    const check = (patch: Record<string, unknown>, resubmit = false, names = ['成果.pdf']) =>
      assertSchoolSubmissionAllowed(
        parseSchoolAssignment({ ...assignment(), ...patch }, '12', '34'),
        parseSchoolSubmission(receipt(), '34'),
        names,
        resubmit,
      )
    expect(() => check({})).not.toThrow()
    expect(() => check({ allowed_extensions: undefined }, false, ['成果.docx'])).not.toThrow()
    expect(() => check({ allowed_extensions: 'pdf' })).toThrow()
    expect(() => check({ locked_for_user: true })).toThrow('锁定')
    expect(() => check({ unlock_at: '2099-01-01T00:00:00Z' })).toThrow('未开放')
    expect(() => check({ lock_at: '2000-01-01T00:00:00Z' })).toThrow('锁定')
    expect(() => check({ allowed_attempts: 0 })).toThrow('次数')
    expect(() => check({}, false, ['成果.docx'])).toThrow('扩展名')
    expect(() => check({}, false, ['成果.PDF'])).not.toThrow()
    expect(() => check({ submission_types: ['online_text_entry'] })).toThrow('online_upload')
    const submitted = {
      ...parseSchoolSubmission(receipt(), '34'),
      state: 'submitted' as const,
      attempt: 1,
    }
    expect(() =>
      assertSchoolSubmissionAllowed(
        parseSchoolAssignment(assignment(), '12', '34'),
        submitted,
        ['成果.pdf'],
        false,
      ),
    ).toThrow('重交')
    expect(() =>
      assertSchoolSubmissionAllowed(
        parseSchoolAssignment(assignment(), '12', '34'),
        submitted,
        ['成果.pdf'],
        true,
      ),
    ).not.toThrow()
  })
  it('文件身份严格取平台数据，锁定文件不可冒充可用成果', () => {
    const raw = {
      id: 91,
      display_name: '成果.pdf',
      size: 3,
      'content-type': 'application/pdf',
      uuid: 'real-uuid',
      locked_for_user: false,
      url: 'https://elearning.fudan.edu.cn/files/91/download',
    }
    expect(parseSchoolFile(raw)).toMatchObject({ id: '91', name: '成果.pdf', uuid: 'real-uuid' })
    expect(() => parseSchoolFile({ ...raw, locked_for_user: true })).toThrow('锁定')
    expect(() => parseSchoolFile({ ...raw, uuid: undefined })).toThrow()
  })
})
