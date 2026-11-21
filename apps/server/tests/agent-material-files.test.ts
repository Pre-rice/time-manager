import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import {
  MaterialFileStore,
  publicAddresses,
  validateDownloadUrl,
  withFileResponse,
} from '../src/services/agent/materialFiles.js'

const pdf = Buffer.from('%PDF-1.7\nfixture\n%%EOF')
const expected = { size: pdf.length, contentType: 'application/pdf' }
const fakeSession = (fetchBinary: FudanSession['fetchBinary']): FudanSession => ({
  target: ELEARNING_TARGET,
  fetchBinary,
  fetchText: async () => {
    throw new Error('本测试不读文本')
  },
  fetchJson: async () => {
    throw new Error('本测试不读JSON')
  },
  fetchJsonPage: async () => {
    throw new Error('本测试不读分页')
  },
  cookieHeader: () => 'school=private-cookie',
})

describe('作业附件下载的网络边界', () => {
  it('授权首跳使用学校会话，外域跳转不带 cookie、鉴权头或 referrer', async () => {
    const source = `${ELEARNING_TARGET.baseUrl}/files/56/download`
    const school = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elearning.obs.fudan.edu.cn/a.pdf?signature=private' },
        }),
    )
    const external = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('cookie')).toBeNull()
      expect(headers.get('authorization')).toBeNull()
      expect(init?.referrer).toBeUndefined()
      expect(init?.redirect).toBe('manual')
      return new Response(pdf)
    })
    const result = await withFileResponse(
      fakeSession(school),
      source,
      new AbortController().signal,
      (response) => response.arrayBuffer(),
      external,
    )
    expect(Buffer.from(result)).toEqual(pdf)
    expect(school).toHaveBeenCalledTimes(1)
    expect(external).toHaveBeenCalledTimes(1)
  })

  it('逐跳拒绝内网、云元数据、非 HTTPS、用户信息和登录页，不触发外域请求', async () => {
    for (const url of [
      'http://example.com/a',
      'https://127.0.0.1/a',
      'https://[::1]/a',
      'https://169.254.169.254/a',
      'https://10.1.2.3/a',
      'https://[::ffff:127.0.0.1]/a',
      'https://localhost/a',
      'https://a.local/a',
      'https://user:pass@example.com/a',
      'https://example.com:8443/a',
    ])
      expect(() => validateDownloadUrl(url)).toThrow()
    for (const location of ['https://127.0.0.1/a', 'https://id.fudan.edu.cn/authserver/login']) {
      const external = vi.fn<typeof fetch>()
      await expect(
        withFileResponse(
          fakeSession(async () => new Response(null, { status: 302, headers: { location } })),
          `${ELEARNING_TARGET.baseUrl}/files/56/download`,
          new AbortController().signal,
          async () => undefined,
          external,
        ),
      ).rejects.toThrow()
      expect(external).not.toHaveBeenCalled()
    }
  })

  it('DNS 同次解析只将公网地址交连接器，混合校内地址不会被连接', async () => {
    const records = [
      { address: '1.1.1.1', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]
    const lookup = vi.fn(async () => records) as unknown as Parameters<typeof publicAddresses>[1]
    expect(await publicAddresses('files.example.org', lookup)).toEqual(records)
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(
      await publicAddresses('files.example.org', (async () => [
        ...records,
        { address: '192.168.1.1', family: 4 },
      ]) as typeof lookup),
    ).toEqual(records)
    await expect(
      publicAddresses('files.example.org', (async () => [
        { address: '192.168.1.1', family: 4 },
      ]) as typeof lookup),
    ).rejects.toThrow('内网')
  })

  it('学校校内附件仅放行核验过的域名、地址和业务原点组合', async () => {
    const records = [
      { address: '10.5.80.117', family: 4 },
      { address: '10.5.80.118', family: 4 },
      { address: '127.0.0.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]
    expect(await publicAddresses('elearning.obs.fudan.edu.cn', async () => records,
      ELEARNING_TARGET.baseUrl)).toEqual([records[0], records[1]])
    for (const [hostname, origin] of [
      ['elearning.obs.fudan.edu.cn', undefined],
      ['elearning.obs.fudan.edu.cn', 'https://example.org'],
      ['other.fudan.edu.cn', ELEARNING_TARGET.baseUrl],
      ['elearning.obs.fudan.edu.cn.example.org', ELEARNING_TARGET.baseUrl],
    ]) {
      await expect(publicAddresses(hostname!, async () => records, origin)).rejects.toThrow('内网')
    }
    expect(() => validateDownloadUrl('https://10.5.80.117/file')).toThrow('内网')
  })

  it('DNS 拒绝诊断保留地址及分类，连接错误不泄露下载签名', async () => {
    let rejected: unknown
    try {
      await publicAddresses('files.example.org', async () => [
        { address: '10.1.2.3', family: 4 },
        { address: '198.18.0.1', family: 4 },
      ])
    } catch (error) {
      rejected = error
    }
    expect(rejected).toBeInstanceOf(Error)
    const external = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed', { cause: rejected })
    })
    await expect(
      withFileResponse(
        fakeSession(async () => { throw new Error('不应请求学校原点') }),
        'https://files.example.org/a.pdf?signature=private',
        new AbortController().signal,
        async () => undefined,
        external,
      ),
    ).rejects.toMatchObject({
      message: '附件下载连接失败',
      details: {
        host: 'files.example.org',
        causes: [
          { name: 'TypeError', message: 'fetch failed' },
          {
            name: 'Error',
            message: '附件域名没有可用的公网地址，拒绝连接保留或内网地址；DNS 返回：10.1.2.3 (private), 198.18.0.1 (reserved)',
          },
        ],
      },
    })
    await expect(publicAddresses('files.example.org', async () => []))
      .rejects.toThrow('DNS 返回：无记录')
  })

  it('非成功响应保留片段并取消流，跳转预算与用户停止均终止下载', async () => {
    let canceled = false
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('access denied'))
      },
      cancel() {
        canceled = true
      },
    })
    await expect(
      withFileResponse(
        fakeSession(async () => new Response(body, { status: 403 })),
        ELEARNING_TARGET.baseUrl,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toMatchObject({ details: { actual: 'access denied' } })
    expect(canceled).toBe(true)
    const looping = fakeSession(
      async () => new Response(null, { status: 302, headers: { location: '/files/56/download' } }),
    )
    await expect(
      withFileResponse(
        looping,
        ELEARNING_TARGET.baseUrl,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow('5次')
    const abort = new AbortController()
    abort.abort(new Error('用户停止'))
    await expect(
      withFileResponse(looping, ELEARNING_TARGET.baseUrl, abort.signal, async () => undefined),
    ).rejects.toThrow('用户停止')
  })
})

describe('资料原件的流式保存与回读核验', () => {
  let root: string
  let store: MaterialFileStore
  const userId = randomUUID()
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'tm-materials-files-'))
    store = new MaterialFileStore(root)
  })
  afterAll(async () => {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('tm-materials-files-'))
      throw new Error('清理路径越界')
    await rm(root, { recursive: true, force: true })
  })
  it('核验 PDF 原件、实际字节与 SHA；篡改或缺失原件必须报错', async () => {
    const id = randomUUID()
    const saved = await store.save(userId, id, new Response(pdf), expected, () => undefined)
    expect(saved).toEqual({
      size: pdf.length,
      sha256: createHash('sha256').update(pdf).digest('hex'),
    })
    expect(Buffer.from(await new Response(await store.read(userId, id, saved)).arrayBuffer())).toEqual(pdf)
    await writeFile(join(root, userId, id), 'tampered')
    await expect(store.read(userId, id, saved)).rejects.toThrow('摘要')
    await store.remove(userId, id)
    await expect(store.read(userId, id, saved)).rejects.toHaveProperty('details', {
      id,
      code: 'ENOENT',
    })
  })
  it('拒绝假登录页、格式错误、声明／实际长度不符和超限，不留下残片', async () => {
    for (const [bytes, info, headers] of [
      [
        Buffer.from('<html><input type="password"></html>'),
        { contentType: 'text/html', size: 36 },
        {},
      ],
      [Buffer.from('not a PDF'), { ...expected, size: 9 }, {}],
      [pdf, expected, { 'content-length': '2' }],
      [pdf, { ...expected, size: pdf.length + 1 }, {}],
      [pdf, { ...expected, size: pdf.length - 1 }, {}],
    ] as const) {
      const normalized = info.contentType === 'text/html' ? { ...info, size: bytes.length } : info
      await expect(
        store.save(
          userId,
          randomUUID(),
          new Response(bytes, { headers }),
          normalized,
          () => undefined,
        ),
      ).rejects.toThrow()
    }
    expect(await readdir(join(root, userId))).toEqual([])
  })
  it('合法 HTML 中讨论 login 不误报登录页；停止清临时文件', async () => {
    const html = '<html><body>请实现 login 页面，含登录与退出功能</body></html>'
    const id = randomUUID()
    const saved = await store.save(
      userId,
      id,
      new Response(html),
      { contentType: 'text/html', size: Buffer.byteLength(html) },
      () => undefined,
    )
    expect(await new Response(await store.read(userId, id, saved)).text()).toBe(html)
    await store.remove(userId, id)
    let checks = 0
    await expect(
      store.save(userId, randomUUID(), new Response(pdf), expected, () => {
        if (++checks > 1) throw new Error('本轮停止')
      }),
    ).rejects.toThrow('本轮停止')
    expect(await readdir(join(root, userId))).toEqual([])
  })
  it('超过旧20MiB的原件流式保存、核验和下载，不要求整文件进入内存', async () => {
    const id = randomUUID()
    const size = 25 * 1_048_576 + 17
    const hash = createHash('sha256')
    let emitted = 0
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (emitted === size) { controller.close(); return }
      const chunk = Buffer.alloc(Math.min(65_536, size - emitted), 97)
      hash.update(chunk)
      emitted += chunk.length
      controller.enqueue(chunk)
    } })
    const saved = await store.save(userId, id, new Response(body), { size, contentType: 'text/plain' }, () => undefined)
    const expectedHash = hash.digest('hex')
    expect(saved).toEqual({ size, sha256: expectedHash })
    await store.verify(userId, id, saved)
    const received = createHash('sha256')
    let total = 0
    const reader = (await store.read(userId, id, saved)).getReader()
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.length
      received.update(part.value)
    }
    expect(total).toBe(size)
    expect(received.digest('hex')).toBe(expectedHash)
    await store.remove(userId, id)
  })
})
