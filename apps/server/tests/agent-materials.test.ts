import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import { createApp } from '../src/app.js'
import { agentArtifacts, agentMaterials, agentTasks, tasks } from '../src/db/schema.js'
import { AgentMaterialsService } from '../src/services/agent/materials.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { CredentialsService } from '../src/services/credentials.js'
import { ACCOUNT_LIMIT } from '../src/services/agent/materialFiles.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

const pdf = Buffer.from('%PDF-1.7\nfixture original\n%%EOF')
const sourceId = 'elearning|527|12|34'
const detail = (
  html = '<p>先完成实验</p><a href="/files/56/download?verifier=private-signature">题目.pdf</a>',
) => ({
  id: 34,
  course_id: 12,
  name: '实验作业',
  description: html,
  html_url: `${ELEARNING_TARGET.baseUrl}/courses/12/assignments/34`,
  due_at: '2026-11-09T15:59:00Z',
  lock_at: null,
  unlock_at: null,
  updated_at: '2026-11-01T00:00:00Z',
  submission_types: ['online_upload'],
  locked_for_user: false,
  submission: { workflow_state: 'unsubmitted', submitted_at: null },
})
const metadata = {
  id: 56,
  display_name: '题目.pdf',
  'content-type': 'application/pdf',
  size: pdf.length,
  uuid: 'fixture-material',
  modified_at: '2026-11-01T00:00:00Z',
  url: `${ELEARNING_TARGET.baseUrl}/files/56/download?verifier=private-signature`,
  locked_for_user: false,
}

describe.skipIf(!hasDatabase)('作业资料：真实数据库、鉴权与任务集成', () => {
  let actor: TestActor
  let other: TestActor
  let root: string
  let taskId: string
  const school = (overrides: Partial<FudanSession> = {}): FudanSession => ({
    target: ELEARNING_TARGET,
    fetchJson: async (url) => (url.includes('/assignments/') ? detail() : metadata),
    fetchText: async () => {
      throw new Error('本测试不读文本')
    },
    fetchJsonPage: async () => {
      throw new Error('本测试不读分页')
    },
    fetchBinary: async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://files.example.org/fixture.pdf?signature=private-signature' },
      }),
    cookieHeader: () => 'school=private-school-cookie',
    ...overrides,
  })
  const deps = (session = school(), fetchFile: typeof fetch = async () => new Response(pdf)) =>
    makeTestDeps(testDb, {
      env: { ...makeTestDeps().env, AGENT_STORAGE_ROOT: root },
      elearningAuthenticate: async () => session,
      materialExternalFetch: fetchFile,
    })
  const service = (session = school(), fetchFile?: typeof fetch) =>
    new AgentMaterialsService(deps(session, fetchFile))
  const bytesOf = async (instance: AgentMaterialsService, id: string) =>
    Buffer.from(
      await new Response((await instance.downloadSaved(actor.userId, id)).stream).arrayBuffer(),
    )
  const run = async () => {
    const taskId = randomUUID(),
      token = randomUUID()
    const signal = new AbortController().signal
    await testDb.insert(agentTasks).values({
      id: taskId,
      userId: actor.userId,
      status: 'running',
      mode: 'execute',
      messages: [],
      runToken: token,
      runExpiresAt: new Date(Date.now() + 120000),
    })
    return { taskId, token, signal, assertActive: () => signal.throwIfAborted() }
  }
  const acquire = async (instance = service()) => {
    const execution = await run()
    const material = await instance.acquire(actor.userId, taskId, execution)
    return { execution, material }
  }
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'tm-materials-db-'))
    actor = await createTestActor(testDb)
    other = await createTestActor(testDb)
    const creds = new CredentialsService(deps())
    await creds.putFudan(actor.userId, {
      username: 'fixture-school-user',
      password: 'fixture-school-password',
    })
    await creds.putAi(actor.userId, { apiKey: 'fixture-ai-key' })
    const [task] = await testDb
      .insert(tasks)
      .values({
        userId: actor.userId,
        title: '实验作业',
        source: 'elearning',
        externalId: sourceId,
      })
      .returning()
    taskId = task!.id
  })
  afterAll(async () => {
    for (const user of [actor, other]) if (user) await deleteTestActor(user)
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('tm-materials-db-'))
      throw new Error('清理路径越界')
    await rm(root, { recursive: true, force: true })
  })

  it('按自己的真实来源定位，原正文和附件可回读；重复获取不新增、不重新下载', async () => {
    const fetchJson = vi.fn(school().fetchJson),
      external = vi.fn<typeof fetch>(async () => new Response(pdf))
    const instance = service(school({ fetchJson }), external)
    const { execution, material } = await acquire(instance)
    expect(material['sourceId']).toBe(sourceId)
    expect(material['attachmentsRead']).toBe(false)
    const body = (material['artifacts'] as { id: string }[])[0]!
    expect((await bytesOf(instance, body.id)).toString()).toContain('verifier=private-signature')
    expect(JSON.stringify(material)).not.toContain('private-signature')
    expect((await instance.acquire(actor.userId, sourceId, execution))['id']).toBe(material['id'])
    const saved = await instance.download(actor.userId, material['id'] as string, '56', execution)
    expect(saved.state).toBe('saved')
    expect(await bytesOf(instance, saved.id)).toEqual(pdf)
    expect(
      (await instance.download(actor.userId, material['id'] as string, '56', execution)).id,
    ).toBe(saved.id)
    expect(external).toHaveBeenCalledTimes(1)
    expect(fetchJson).toHaveBeenCalledTimes(4)
    expect(material).not.toHaveProperty('inputSnapshot')
    expect((await testDb.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.status).toBe('todo')
    const artifacts = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.materialId, material['id'] as string))
    expect(artifacts).toHaveLength(2)
  })

  it('附件下载期间版本发生变化，旧传输不会登记为已保存', async () => {
    let changed = false
    const instance = service(
      school({
        fetchJson: async (url) =>
          url.includes('/assignments/')
            ? detail()
            : { ...metadata, modified_at: changed ? '2026-11-02T00:00:00Z' : metadata.modified_at },
      }),
      async () => {
        changed = true
        return new Response(pdf)
      },
    )
    const { execution, material } = await acquire(instance)
    await expect(instance.download(actor.userId, material.id, '56', execution)).rejects.toThrow(
      '作业要求或附件版本已变化',
    )
    const rows = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.materialId, material.id))
    const file = rows.find((row) => row.fileId === '56')!
    expect(file.state).toBe('failed')
    await expect(instance.downloadSaved(actor.userId, file.id)).rejects.toThrow()
  })

  // 完整续读包含48次数据库请求，保留全部原始长度及分页断言。
  it('长正文、单个超长引用与控制字符都能有界完整续读；凭据跨页先脱敏', async () => {
    const label = '长引用'.repeat(15000)
    const body = '前文'.repeat(5000) + 'fixture-school-password' + '\u0001'.repeat(10000)
    const instance = service(
      school({
        fetchJson: async () =>
          detail(
            `<p>${body}</p><a href="https://example.org/source?token=private-signature">${label}</a>`,
          ),
      }),
    )
    const { material } = await acquire(instance)
    expect(material['manifestOmitted']).toBe(true)
    let offset = 0,
      text = ''
    do {
      const page = await instance.read(actor.userId, material['id'] as string, offset)
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(24000)
      text += page.text
      offset = page.nextOffset ?? -1
    } while (offset >= 0)
    expect(text).toContain('［已隐去］')
    expect(text).not.toContain('fixture-school-password')
    let json = ''
    offset = 0
    do {
      const page = await instance.references(actor.userId, material['id'] as string, offset)
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(24000)
      json += page.text
      offset = page.nextOffset ?? -1
    } while (offset >= 0)
    expect(JSON.parse(json).unresolved[0].label).toBe(label)
    expect(json).not.toContain('private-signature')
  }, 120_000)

  it('下载接口要求登录并隔离账号，返回安全附件头；损坏原件不能假报成功', async () => {
    const instance = service(),
      { execution, material } = await acquire(instance)
    const file = await instance.download(actor.userId, material['id'] as string, '56', execution)
    const app = createApp(deps()),
      url = `/api/v1/agent/artifacts/${file.id}/download`
    expect((await app.request(url)).status).toBe(401)
    expect((await app.request(url, { headers: other.headers })).status).toBe(404)
    await expect(instance.read(other.userId, material['id'] as string)).rejects.toThrow('无权')
    const response = await app.request(url, { headers: actor.headers })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toContain('attachment;')
    expect(response.headers.get('content-security-policy')).toContain('sandbox')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(pdf)
    await writeFile(join(root, actor.userId, file.id), 'broken')
    expect((await app.request(url, { headers: actor.headers })).status).toBe(400)
    await expect(
      instance.download(actor.userId, material['id'] as string, '999', execution),
    ).rejects.toThrow('无权')
  })

  it('停止后拒绝迟到登记，清除未完成文件，已有核验结果仍可访问', async () => {
    let started!: () => void, release!: (response: Response) => void
    const waiting = new Promise<void>((resolve) => {
      started = resolve
    })
    const instance = service(school(), async () => {
      started()
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    })
    const { execution, material } = await acquire(instance)
    const pending = instance.download(actor.userId, material['id'] as string, '56', execution)
    await waiting
    await testDb
      .update(agentTasks)
      .set({ status: 'stopped', stopRequestedAt: new Date() })
      .where(eq(agentTasks.id, execution.taskId))
    release(new Response(pdf))
    await expect(pending).rejects.toThrow('停止')
    const records = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.materialId, material['id'] as string))
    expect(records.find((file) => file.fileId === '56')?.state).toBe('failed')
    expect(await readdir(join(root, actor.userId))).not.toContain(
      records.find((file) => file.fileId === '56')!.id,
    )
    const body = records.find((file) => file.fileId === 'body')!
    expect((await bytesOf(instance, body.id)).length).toBeGreaterThan(0)
    await expect(instance.acquire(actor.userId, taskId, execution)).rejects.toThrow('停止')
  })

  it('大文件按真实长度核验；取消每份10文件限制，数据库仍拒绝无摘要成功记录', async () => {
    const instance = service(
      school({
        fetchJson: async (url) =>
          url.includes('/assignments/') ? detail() : { ...metadata, size: 25 * 1_048_576 },
      }),
    )
    const { execution, material } = await acquire(instance)
    await expect(
      instance.download(actor.userId, material['id'] as string, '56', execution),
    ).rejects.toThrow('长度')
    await expect(
      testDb.insert(agentArtifacts).values({
        id: randomUUID(),
        userId: actor.userId,
        materialId: material['id'] as string,
        fileId: 'bad',
        name: 'bad',
        contentType: 'text/plain',
        size: 1,
        state: 'saved',
        runToken: execution.token,
      }),
    ).rejects.toThrow()
    const normal = await acquire()
    await testDb.insert(agentArtifacts).values(
      Array.from({ length: 10 }, (_, index) => ({
        id: randomUUID(),
        userId: actor.userId,
        materialId: normal.material.id,
        fileId: `reserved-${index}`,
        name: 'quota fixture',
        contentType: 'application/pdf',
        size: 1,
        state: 'pending' as const,
        runToken: normal.execution.token,
      })),
    )
    expect(
      (await service().download(actor.userId, normal.material.id, '56', normal.execution)).state,
    ).toBe('saved')
  })

  it('删除仅清指定本应用副本，旧下载失效且对话／学校待办保留', async () => {
    const instance = service(),
      { execution, material } = await acquire(instance)
    const file = await instance.download(actor.userId, material['id'] as string, '56', execution)
    const removed = await instance.remove(actor.userId, material['id'] as string, execution)
    expect(removed.affectedFiles).toBe(2)
    expect(await readdir(join(root, actor.userId))).not.toContain(file.id)
    await expect(instance.downloadSaved(actor.userId, file.id)).rejects.toThrow('无权')
    expect(
      await testDb.select().from(agentTasks).where(eq(agentTasks.id, execution.taskId)),
    ).toHaveLength(1)
    expect((await testDb.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.status).toBe('todo')
  })

  it('取消每份100MiB限制；账号1GiB托管额度按真实总量核验，超额不下载', async () => {
    const instance = service(),
      { execution, material } = await acquire(instance)
    const otherMaterial = await acquire(instance)
    const materialId = material.id
    const reserve = (count: number) =>
      testDb.insert(agentArtifacts).values(
        Array.from({ length: count }, (_, index) => ({
          id: randomUUID(),
          userId: actor.userId,
          materialId,
          fileId: `quota-${index}`,
          name: 'quota fixture',
          contentType: 'application/pdf',
          size: Math.ceil(ACCOUNT_LIMIT / 50),
          state: 'pending' as const,
          runToken: execution.token,
        })),
      )
    const clear = () =>
      testDb
        .delete(agentArtifacts)
        .where(and(eq(agentArtifacts.materialId, materialId), eq(agentArtifacts.state, 'pending')))
    const external = vi.fn<typeof fetch>(async () => new Response(pdf))
    try {
      await reserve(6)
      expect(
        (await service(school(), external).download(actor.userId, materialId, '56', execution))
          .state,
      ).toBe('saved')
      expect(external).toHaveBeenCalledTimes(1)
      external.mockClear()
      await clear()
      await reserve(52)
      await expect(
        service(school(), external).download(
          actor.userId,
          otherMaterial.material.id,
          '56',
          otherMaterial.execution,
        ),
      ).rejects.toThrow('额度')
      expect(external).not.toHaveBeenCalled()
    } finally {
      await clear()
    }
  }, 40_000)

  it('重启后将过期领取的附件标记失败，清理该次残片并允许重新获取', async () => {
    const { execution, material } = await acquire()
    const id = randomUUID()
    await testDb.insert(agentArtifacts).values({
      id,
      userId: actor.userId,
      materialId: material.id,
      fileId: '56',
      name: '题目.pdf',
      contentType: 'application/pdf',
      size: pdf.length,
      state: 'pending',
      runToken: execution.token,
    })
    const partial = `${id}.${randomUUID()}.partial`
    await writeFile(join(root, actor.userId, partial), 'incomplete')
    await testDb
      .update(agentTasks)
      .set({ status: 'interrupted', runExpiresAt: new Date(0) })
      .where(eq(agentTasks.id, execution.taskId))
    const instance = service()
    const page = await instance.read(actor.userId, material.id)
    expect(page.artifacts.find((file) => file.id === id)?.state).toBe('failed')
    expect(await readdir(join(root, actor.userId))).not.toContain(partial)
    const saved = await instance.download(actor.userId, material.id, '56', await run())
    expect(saved.state).toBe('saved')
    expect(saved.id).not.toBe(id)
    expect(await bytesOf(instance, saved.id)).toEqual(pdf)
  })

  it('外部异常保留脱敏原文，学校凭据、cookie与源地址签名不进入工具结果', async () => {
    const instance = service(
      school(),
      async () =>
        new Response(
          'fixture-school-password fixture-school-user private-school-cookie https://files.example.org/file?signature=private-signature',
          { status: 403 },
        ),
    )
    const { execution, material } = await acquire(instance)
    try {
      await instance.download(actor.userId, material.id, '56', execution)
      expect.fail('异常响应不能保存成功')
    } catch (cause) {
      expect(String(cause)).toContain('403')
      const error = cause as Error & { details: unknown }
      const text = JSON.stringify(error.details)
      expect(text).toContain('https://files.example.org/file')
      expect(text).toContain('［已隐去］')
      for (const secret of [
        'fixture-school-password',
        'fixture-school-user',
        'private-school-cookie',
        'private-signature',
      ])
        expect(text).not.toContain(secret)
    }
  })

  it('任务工具错误反馈模型后继续：读正文、下载原件并保存可追溯真实链接', async () => {
    type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
    const reply = (content: Reply['content'], finish: 'stop' | 'tool-calls'): Reply => ({
      content,
      finishReason: { unified: finish, raw: finish },
      warnings: [],
      usage: {
        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 7, text: 7, reasoning: 0 },
      },
    })
    const call = (toolName: string, input: unknown) =>
      reply(
        [{ type: 'tool-call', toolCallId: randomUUID(), toolName, input: JSON.stringify(input) }],
        'tool-calls',
      )
    let step = 0,
      materialId: string
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        step++
        if (step === 1) return call('get_assignment', { target: 'invalid-source' })
        if (step === 2) return call('get_assignment', { target: taskId })
        const [material] = await testDb
          .select()
          .from(agentMaterials)
          .where(and(eq(agentMaterials.userId, actor.userId), eq(agentMaterials.taskId, requestId)))
        materialId = material!.id
        if (step === 3) return call('download_assignment_file', { materialId, fileId: '56' })
        const [file] = await testDb
          .select()
          .from(agentArtifacts)
          .where(and(eq(agentArtifacts.materialId, materialId), eq(agentArtifacts.fileId, '56')))
        return reply(
          [
            {
              type: 'text',
              text: `[题目.pdf](/api/v1/agent/artifacts/${file!.id}/download) 已保存，附件内部尚未读取。`,
            },
          ],
          'stop',
        )
      },
    })
    const requestId = randomUUID()
    const service = new AgentTasksService({
      ...deps(
        school({
          fetchJson: async (url) =>
            url.includes('/assignments/')
              ? { ...detail(), due_at: '2026-11-09T21:15:00Z' }
              : metadata,
        }),
      ),
      agentModel: model,
    })
    await service.start(actor.userId, {
      requestId,
      message: '获取实验作业正文与附件',
      mode: 'execute',
    })
    await flushBackground()
    const result = await service.get(actor.userId, requestId)
    expect(result.status).toBe('needs_input')
    expect(result.activity.some((entry) => entry.kind === 'tool_failed')).toBe(true)
    expect(result.result?.tools.findLast((entry) => entry.name === 'get_assignment')).toMatchObject(
      {
        output: {
          id: materialId!,
          materialId: materialId!,
          dueAt: '2026-11-09T21:15:00Z',
          dueAtLocal: '2026-11-10 05:15',
          lockAtLocal: null,
          timezone: 'Asia/Shanghai',
        },
      },
    )
    expect(result.result?.text).toContain('/api/v1/agent/artifacts/')
    expect(result.result?.text).toContain('尚未读取')
    expect(JSON.stringify(result)).not.toContain('private-signature')
    expect(step).toBe(4)
  })
})
