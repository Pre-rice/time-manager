import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import { parseSchoolSubmission } from '@tm/shared/elearning/submissions'
import {
  assertSchoolReceipt,
  prepareSchoolUpload,
  schoolMultipart,
  submitSchoolFiles,
  uploadSchoolFile,
  verifySchoolFile,
} from '../src/services/agent/schoolTransport.js'

const bytes = Buffer.from('真实成果内容')
const version = {
  name: '成果.pdf',
  contentType: 'application/pdf',
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
}
const signal = () => new AbortController().signal
const stream = () => new Response(bytes).body!
const remote = () => ({
  id: 91,
  display_name: '成果.pdf',
  size: bytes.length,
  'content-type': 'application/pdf',
  uuid: 'file-uuid',
  locked_for_user: false,
  url: ELEARNING_TARGET.baseUrl + '/files/91/download',
})
const baseline = () => ({
  id: 77,
  assignment_id: 34,
  user_id: 8,
  submission_type: null,
  workflow_state: 'unsubmitted',
  attempt: null,
  submitted_at: null,
  extra_attempts: null,
})
const submitted = () => ({
  ...baseline(),
  submission_type: 'online_upload',
  workflow_state: 'submitted',
  attempt: 1,
  submitted_at: '2026-11-16T00:00:00Z',
  attachments: [remote()],
})
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
function session(overrides: Partial<FudanSession> = {}): FudanSession {
  return {
    target: ELEARNING_TARGET,
    cookieHeader: () => 'school=never-forward',
    fetchJson: vi.fn(async () => {
      throw new Error('本测试不应调用JSON')
    }),
    fetchText: vi.fn(async () => {
      throw new Error('本测试不应读取页面')
    }),
    fetchJsonPage: vi.fn(async () => {
      throw new Error('本测试不应分页')
    }),
    fetchBinary: vi.fn(async () => {
      throw new Error('本测试不应读取文件')
    }),
    ...overrides,
  }
}

describe('学校受控传输，无真实学校写入', () => {
  it('multipart参数原样保留、文件最后、字节长度及SHA精确核对', async () => {
    const form = schoolMultipart({ key: '学校参数', policy: 'a+b=' }, version, stream())
    const chunks = []
    for await (const chunk of form.body) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    expect(body.length).toBe(form.length)
    expect(body.toString()).toContain('a+b=')
    expect(body.indexOf('name="file"')).toBeGreaterThan(body.indexOf('name="policy"'))
    expect(body.includes(bytes)).toBe(true)
    const bad = schoolMultipart({}, { ...version, sha256: '0'.repeat(64) }, stream())
    await expect(async () => {
      for await (const _ of bad.body) {
      }
    }).rejects.toThrow('批准版本')
    expect(() => schoolMultipart({ file: '不可覆盖' }, version, stream())).toThrow('保留')
    expect(() => schoolMultipart({}, { ...version, name: 'a\r\nInjected: yes' }, stream())).toThrow(
      '换行',
    )
  })
  it('上传预备使用精确学校账号；外域只收表单，无cookie或CSRF', async () => {
    const post = vi.fn(async (_url: string, _init: RequestInit, _signal: AbortSignal) =>
      json({ upload_url: 'https://uploads.example.test/put', upload_params: { policy: 'signed' } }),
    )
    const school = session({ schoolRequest: post })
    const preparation = await prepareSchoolUpload(school, '12', '34', '8', version, signal())
    expect(post.mock.calls[0]![0]).toContain('/submissions/8/files')
    const external = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(new Headers(init?.headers).has('cookie')).toBe(false)
      expect(new Headers(init?.headers).has('x-csrf-token')).toBe(false)
      expect(init?.redirect).toBe('manual')
      for await (const _ of init?.body as unknown as AsyncIterable<Uint8Array>) {
      }
      return json(remote())
    })
    expect(
      await uploadSchoolFile(
        school,
        preparation,
        version,
        stream(),
        signal(),
        external as typeof fetch,
      ),
    ).toMatchObject({ id: '91' })
    expect(post).toHaveBeenCalledTimes(1)
    expect(external).toHaveBeenCalledTimes(1)
  })
  it('302只GET同校create_success，恶意跳转与307不重放POST', async () => {
    const read = vi.fn(async () => json(remote()))
    const school = session({ fetchBinary: read })
    const preparation = { upload_url: 'https://uploads.example.test/put', upload_params: {} }
    const external = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: ELEARNING_TARGET.baseUrl + '/api/v1/files/91/create_success' },
        }),
    )
    expect(
      await uploadSchoolFile(
        school,
        preparation,
        version,
        stream(),
        signal(),
        external as typeof fetch,
      ),
    ).toMatchObject({ id: '91' })
    expect(read).toHaveBeenCalledTimes(1)
    for (const [status, location] of [
      [302, 'https://evil.test/api/v1/files/91/create_success'],
      [307, preparation.upload_url],
    ] as const) {
      const redirect = vi.fn(async () => new Response(null, { status, headers: { location } }))
      await expect(
        uploadSchoolFile(
          school,
          preparation,
          version,
          stream(),
          signal(),
          redirect as typeof fetch,
        ),
      ).rejects.toThrow()
      expect(redirect).toHaveBeenCalledTimes(1)
    }
    expect(read).toHaveBeenCalledTimes(1)
  })
  it('全量鉴权回读核验SHA，不以同名同大小代替内容', async () => {
    const school = session({
      fetchJson: async () => remote(),
      fetchBinary: async () => new Response(bytes),
    })
    expect(await verifySchoolFile(school, '91', version, signal())).toMatchObject({
      id: '91',
      uuid: 'file-uuid',
    })
    school.fetchBinary = async () => new Response(Buffer.alloc(bytes.length))
    await expect(verifySchoolFile(school, '91', version, signal())).rejects.toThrow('SHA')
  })
  it('提交保存原始回执，严格检查文件、学校账号、次数，断线只发送一次', async () => {
    const received = vi.fn(async () => {})
    const post = vi.fn(async () => json(submitted()))
    const value = await submitSchoolFiles(
      session({ schoolRequest: post }),
      '12',
      '34',
      '8',
      ['91'],
      signal(),
      received,
    )
    expect(received).toHaveBeenCalledWith(submitted())
    const base = parseSchoolSubmission(baseline(), '34', '8')
    expect(() => assertSchoolReceipt(value, base, ['91'])).not.toThrow()
    for (const bad of [
      { ...value, userId: '9' },
      { ...value, attempt: 2 },
      { ...value, files: [] },
    ])
      expect(() => assertSchoolReceipt(bad, base, ['91'])).toThrow('精确提交')
    const broken = vi.fn(async () => {
      throw new Error('连接在POST后中断')
    })
    await expect(
      submitSchoolFiles(session({ schoolRequest: broken }), '12', '34', '8', ['91'], signal()),
    ).rejects.toThrow('中断')
    expect(broken).toHaveBeenCalledTimes(1)
  })
})
