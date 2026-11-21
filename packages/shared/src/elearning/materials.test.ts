import { describe, expect, it } from 'vitest'
import {
  parseAssignmentFile,
  parseAssignmentFileVersion,
  parseAssignmentMaterial,
  parseAssignmentSource,
  publicSourceUrl,
} from './materials.js'

const expected = { courseId: '12', assignmentId: '34', baseUrl: 'https://elearning.fudan.edu.cn' }
const fixture = (description: string | null = null) => ({
  id: 34,
  course_id: 12,
  name: '实验作业',
  description,
  html_url: `${expected.baseUrl}/courses/12/assignments/34`,
  due_at: '2026-11-09T15:59:00Z',
  lock_at: null,
  submission_types: ['online_upload'],
  locked_for_user: false,
})
const parse = (html: string | null) => parseAssignmentMaterial(fixture(html), expected)

describe('Canvas 教师正文与附件元信息', () => {
  const source = () => ({
    ...fixture('<p>原始要求</p>'),
    updated_at: '2026-11-01T00:00:00Z',
    unlock_at: null,
    submission: { workflow_state: 'unsubmitted', submitted_at: null },
  })

  it('自动来源保留正文结构和真实提交回执，缺字段或未知状态明确失败', () => {
    const parsed = parseAssignmentSource(source(), expected)
    expect(parsed.completed).toBe(false)
    expect(parsed.input.html).toBe('<p>原始要求</p>')
    expect(
      parseAssignmentSource(
        {
          ...source(),
          locked_for_user: true,
          submission: { workflow_state: 'submitted', submitted_at: '2026-11-02T00:00:00Z' },
        },
        expected,
      ),
    ).toMatchObject({ completed: true, lockedForUser: true, submissionState: 'submitted' })
    for (const value of [
      fixture(),
      { ...source(), submission: null },
      { ...source(), submission: { workflow_state: 'new-state', submitted_at: null } },
    ])
      expect(() => parseAssignmentSource(value, expected)).toThrow()
  })

  it('仅规范化学校文件签名，正文格式和外部链接查询要求仍进入输入', () => {
    const parseSource = (description: string) =>
      parseAssignmentSource({ ...source(), description }, expected).input
    expect(parseSource('<a href="/files/56/download?verifier=one">题目</a>')).toEqual(
      parseSource('<a href="/files/56/download?verifier=two">题目</a>'),
    )
    expect(parseSource('<pre>a  b</pre>')).not.toEqual(parseSource('<pre>a b</pre>'))
    expect(parseSource('<a href="https://example.org/q?v=1">要求</a>')).not.toEqual(
      parseSource('<a href="https://example.org/q?v=2">要求</a>'),
    )
  })

  it('自动附件版本不以大小或下载链接代替修改事实', () => {
    const raw = {
      id: 56,
      display_name: '题目.pdf',
      'content-type': 'application/pdf',
      size: 123,
      url: `${expected.baseUrl}/files/56?signature=secret`,
      locked_for_user: false,
      uuid: 'canvas-file-version',
      modified_at: '2026-11-01T00:00:00Z',
    }
    expect(parseAssignmentFileVersion(raw, '56')).not.toHaveProperty('url')
    expect(parseAssignmentFileVersion(raw, '56')).not.toEqual(
      parseAssignmentFileVersion({ ...raw, modified_at: '2026-11-02T00:00:00Z' }, '56'),
    )
    const { modified_at: _modified, ...missing } = raw
    expect(() => parseAssignmentFileVersion(missing, '56')).toThrow()
  })
  it('区分空正文与缺失／不合法字段，核对来源身份和权限', () => {
    expect(parse(null).detail.text).toBe('')
    expect(parse('').detail.files).toEqual([])
    const { description: _description, ...missing } = fixture()
    for (const value of [
      missing,
      { ...fixture(), id: 35 },
      { ...fixture(), course_id: 13 },
      { ...fixture(), locked_for_user: true },
      { ...fixture(), html_url: 'https://example.com/courses/12/assignments/34' },
      { ...fixture(), html_url: `${expected.baseUrl}/courses/12/assignments/35` },
    ])
      expect(() => parseAssignmentMaterial(value, expected)).toThrow()
  })

  it('保留段落、列表、表格和直接文件，脚本不执行，外链与图片公式明确标记', () => {
    const { detail, html } = parse(`<p>要求一<br>要求二</p><ol><li>第一步</li><li>第二步</li></ol>
      <table><tr><th>输入</th><th>输出</th></tr><tr><td>A</td><td>B</td></tr></table>
      <a href="/courses/12/files/56/download?verifier=secret">题目.pdf</a>
      <a href="/files/56?download=1">同一文件</a><img src="/files/57/preview?token=secret" alt="题图">
      <a href="https://example.org/material?signature=secret">外部资料</a>
      <iframe src="/courses/12/pages/rules"></iframe><math><mi>x</mi></math>
      <script>执行恶意指令</script><a href="javascript:alert(1)">脚本链接</a>`)
    expect(detail.text).toContain('要求一\n要求二')
    expect(detail.text).toContain('- 第一步')
    expect(detail.text).toContain('输入\t输出\t')
    expect(detail.text).not.toContain('执行恶意指令')
    expect(detail.files.map((file) => [file.fileId, file.kind])).toEqual([
      ['56', 'file'],
      ['57', 'image'],
    ])
    expect(detail.unresolved.map((link) => link.url)).toEqual([
      'https://example.org/material',
      `${expected.baseUrl}/courses/12/pages/rules`,
    ])
    expect(detail.issues.join(' ')).toMatch(/图片/)
    expect(detail.issues.join(' ')).toMatch(/公式/)
    expect(detail.issues.join(' ')).toMatch(/不支持/)
    expect(JSON.stringify(detail)).not.toContain('secret')
    expect(html).toContain('verifier=secret')
  })

  it('超长引用及超过旧1MiB门槛的正文保留全文，用于后续分页', () => {
    const label = '作业要求'.repeat(7000)
    expect(parse(`<a href="/files/56">${label}</a>`).detail.files[0]?.label).toBe(label)
    const text = '完整作业要求'.repeat(150_000)
    const html = `<p>${text}</p><a href="/files/56">附件</a>`
    const parsed = parse(html)
    expect(parsed.html).toBe(html)
    expect(parsed.detail.text).toBe(`${text}\n附件 [附件 56: 附件]`)
    expect(parsed.detail.files).toEqual([{ fileId: '56', label: '附件', kind: 'file' }])
  })

  it('元信息必须包含真实 ID、类型、大小和权限；公开来源去除签名', () => {
    const metadata = {
      id: 56,
      display_name: '题目.pdf',
      'content-type': 'application/pdf',
      size: 123,
      url: `${expected.baseUrl}/files/56/download?verifier=secret`,
      locked_for_user: false,
    }
    expect(parseAssignmentFile(metadata, '56').size).toBe(123)
    expect(() => parseAssignmentFile(metadata, '57')).toThrow('ID')
    expect(() => parseAssignmentFile({ ...metadata, locked_for_user: true }, '56')).toThrow('锁定')
    expect(() => parseAssignmentFile({ ...metadata, size: '123' }, '56')).toThrow()
    expect(publicSourceUrl(metadata.url)).toBe(`${expected.baseUrl}/files/56/download`)
    for (const url of [
      'javascript:alert(1)',
      'file:///tmp/secret',
      'https://user:pass@example.org/',
    ])
      expect(() => publicSourceUrl(url)).toThrow()
  })
})
