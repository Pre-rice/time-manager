import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { MockLanguageModelV4 } from 'ai/test'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import { agentArtifacts, agentTasks, tasks } from '../src/db/schema.js'
import { AgentMaterialsService } from '../src/services/agent/materials.js'
import { AgentMemoryService } from '../src/services/agent/memory.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { CredentialsService } from '../src/services/credentials.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
} from './helpers.js'

type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function setup(size = 128, firstFileId = '56', invalidSibling = false) {
  const actor = await createTestActor()
  const root = await mkdtemp(join(tmpdir(), 'tm-durable-download-'))
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let downloadSignal: AbortSignal | undefined
  let downloads = 0
  let requests = 0
  let releaseStarted!: () => void
  const started = new Promise<void>((resolve) => {
    releaseStarted = resolve
  })
  const input = {
    requestId: randomUUID(),
    message: '下载指定作业的原附件',
    mode: 'execute' as const,
  }
  const bytes = Buffer.alloc(size, 65)
  const body = Buffer.from('<p>教师要求</p><a href="/files/56/download">材料.bin</a>')
  const sourceTask = randomUUID()
  let materialId: string
  const reply = (content: Reply['content'], finish: 'stop' | 'tool-calls'): Reply => ({
    content,
    finishReason: { unified: finish, raw: finish },
    warnings: [],
    usage: {
      inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 7, text: 7, reasoning: 0 },
    },
  })
  const prompts: Parameters<MockLanguageModelV4['doGenerate']>[0]['prompt'][] = []
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(options.prompt)
      requests++
      return requests === 1 || (requests === 2 && firstFileId !== '56')
        ? reply(
            [
              ...(invalidSibling && requests === 1
                ? [
                    {
                      type: 'tool-call' as const,
                      toolCallId: 'invalid-download',
                      toolName: 'download_assignment_file',
                      input: JSON.stringify({ materialId }),
                    },
                  ]
                : []),
              {
                type: 'tool-call',
                toolCallId: 'download-original',
                toolName: 'download_assignment_file',
                input: JSON.stringify({ materialId, fileId: requests === 1 ? firstFileId : '56' }),
              },
            ],
            'tool-calls',
          )
        : reply([{ type: 'text', text: '已保存并核验原附件。' }], 'stop')
    },
  })
  const session: FudanSession = {
    target: ELEARNING_TARGET,
    cookieHeader: () => 'school=fixture-only-cookie',
    fetchText: async () => {
      throw new Error('本测试不请求文本接口')
    },
    fetchJsonPage: async () => {
      throw new Error('本测试不请求分页接口')
    },
    fetchJson: async (url) =>
      url.includes('/assignments/')
        ? {
            id: 34,
            course_id: 12,
            name: '持续下载测试',
            description: body.toString(),
            html_url: `${ELEARNING_TARGET.baseUrl}/courses/12/assignments/34`,
            due_at: null,
            lock_at: null,
            unlock_at: null,
            updated_at: '2026-11-01T00:00:00Z',
            submission_types: ['online_upload'],
            locked_for_user: false,
            submission: { workflow_state: 'unsubmitted', submitted_at: null },
          }
        : {
            id: 56,
            display_name: '材料.bin',
            'content-type': 'application/octet-stream',
            size,
            uuid: 'fixture-material',
            modified_at: '2026-11-01T00:00:00Z',
            url: `${ELEARNING_TARGET.baseUrl}/files/56/download`,
            locked_for_user: false,
          },
    fetchBinary: async (_url, signal) => {
      downloadSignal = signal
      downloads++
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller
            const abort = () => controller.error(signal.reason)
            signal.addEventListener('abort', abort, { once: true })
            controller.enqueue(bytes.subarray(0, 16))
            releaseStarted()
          },
        }),
        { headers: { 'content-length': String(size) } },
      )
    },
  }
  const deps = makeTestDeps(testDb, {
    env: { ...makeTestDeps().env, AGENT_STORAGE_ROOT: root },
    agentModel: model,
    elearningAuthenticate: async () => session,
  })
  const service = new AgentTasksService(deps)
  cleanups.push(async () => {
    try {
      stream?.error(new Error('本测试结束'))
      await flushBackground()
    } finally {
      await deleteTestActor(actor)
      await rm(root, { recursive: true, force: true })
    }
  })
  await new CredentialsService(deps).putAi(actor.userId, { apiKey: 'fixture-download-key' })
  await new CredentialsService(deps).putFudan(actor.userId, {
    username: 'fixture-download-user',
    password: 'fixture-download-password',
  })
  await testDb.insert(tasks).values({
    id: sourceTask,
    userId: actor.userId,
    title: '持续下载测试',
    source: 'elearning',
    externalId: 'elearning|527|12|34',
  })
  const token = randomUUID()
  const setupId = randomUUID()
  const memoryMessage = '以后记住，下载资料须采用最新约定。'
  await testDb.insert(agentTasks).values({
    id: setupId,
    userId: actor.userId,
    status: 'running',
    mode: 'execute',
    messages: [{ requestId: setupId, role: 'user', text: memoryMessage }],
    runToken: token,
    runExpiresAt: new Date(Date.now() + 120_000),
  })
  const materials = new AgentMaterialsService(deps)
  const material = await materials.acquire(actor.userId, sourceTask, {
    taskId: setupId,
    token,
    signal: new AbortController().signal,
    assertActive: () => {},
  })
  materialId = material.id
  const stored = async () => {
    const [row] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, input.requestId))
    return row!
  }
  return {
    actor,
    deps,
    service,
    materials,
    input,
    started,
    stored,
    bytes,
    prompts,
    materialId,
    memorySource: { taskId: setupId, requestId: setupId, token, message: memoryMessage },
    downloads: () => downloads,
    requests: () => requests,
    signal: () => downloadSignal!,
    finish: () => {
      for (let offset = 16; offset < bytes.length; offset += 65536)
        stream!.enqueue(bytes.subarray(offset, offset + 65536))
      stream!.close()
    },
  }
}

describe.skipIf(!hasDatabase)('附件持久等待：真实数据库和文件，学校与模型为协议替身', () => {
  it('同轮非法附件调用反馈模型，有效调用独立下载并续接，非法调用不进入持久队列', async () => {
    const f = await setup(128, '56', true)
    const initial = await f.service.start(f.actor.userId, f.input)
    expect(initial.status, initial.error ?? '').toBe('running')
    await f.started
    const waiting = await f.stored()
    expect(waiting.modelState!.pending).toHaveLength(1)
    expect(waiting.modelState!.pending[0]!.toolCallId).toBe('download-original')
    f.finish()
    await flushBackground()
    const result = await f.service.get(f.actor.userId, f.input.requestId)
    expect(result.status, result.error ?? '').toBe('needs_input')
    expect(f.requests()).toBe(2)
    expect(f.downloads()).toBe(1)
    expect(JSON.stringify(f.prompts[1])).toContain('invalid-download')
    expect(result.activity.filter((entry) => entry.kind === 'tool_failed')).toHaveLength(1)
    expect(result.activity.filter((entry) => entry.kind === 'tool_completed')).toHaveLength(1)
    const toolParts = f.prompts[1]!.flatMap((message) =>
      message.role === 'tool' ? message.content : [],
    )
    const receipt = toolParts
      .filter((part) => part.type === 'tool-result')
      .find((part) => part.toolCallId === 'download-original')
    expect(receipt?.output.type).toBe('json')
    if (receipt?.output.type !== 'json') throw new Error('模型缺少附件下载回执')
    const output = receipt.output.value as { artifactId: string }
    expect(output).not.toHaveProperty('id')
    expect(output).not.toHaveProperty('materialId')
    expect(output.artifactId).not.toBe(f.materialId)
    const saved = await f.materials.downloadSaved(f.actor.userId, output.artifactId)
    expect(Buffer.from(await new Response(saved.stream).arrayBuffer())).toEqual(f.bytes)
  }, 60_000)

  it('错误附件标识反馈模型纠正，成功后重置连续失败并保留完整过程', async () => {
    const f = await setup(128, '99')
    await f.service.start(f.actor.userId, f.input)
    await f.started
    f.finish()
    await flushBackground()
    const result = await f.service.get(f.actor.userId, f.input.requestId)
    expect(result.status, result.error ?? '').toBe('needs_input')
    expect(f.requests()).toBe(3)
    expect(f.downloads()).toBe(1)
    expect(
      result.result!.tools.filter((entry) => entry.name === 'download_assignment_file'),
    ).toHaveLength(2)
    expect(JSON.stringify(f.prompts[1])).toContain('NotFoundError')
    expect(result.activity.filter((entry) => entry.kind === 'tool_failed')).toHaveLength(1)
    expect(result.activity.filter((entry) => entry.kind === 'tool_completed')).toHaveLength(1)
  }, 60_000)

  it('未绑定runner仍能持续下载25MiB，旧模型中止、心跳与重复轮询不打断或重发', async () => {
    const f = await setup(25 * 1024 * 1024 + 17)
    const oldRound = new AbortController()
    const initial = await f.service.start(f.actor.userId, f.input, oldRound.signal)
    expect(initial.status).toBe('running')
    await f.started
    const waiting = await f.stored()
    expect(waiting.runExpiresAt).toBeNull()
    expect(waiting.modelState?.target).toBeNull()
    const expiry = waiting.modelState!.pending[0]!.download!.expiresAt
    oldRound.abort(new DOMException('旧模型窗口结束', 'TimeoutError'))
    await new Promise((resolve) => setTimeout(resolve, 5500))
    expect(f.signal().aborted).toBe(false)
    const renewed = (await f.stored()).modelState!.pending[0]!.download!
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(expiry))
    await new AgentMaterialsService(f.deps).read(f.actor.userId, f.materialId, 0)
    await Promise.all([
      f.service.get(f.actor.userId, f.input.requestId),
      f.service.get(f.actor.userId, f.input.requestId),
    ])
    expect(f.requests()).toBe(1)
    expect(f.downloads()).toBe(1)
    f.finish()
    await flushBackground()
    const result = await f.service.get(f.actor.userId, f.input.requestId)
    expect(result.status).toBe('needs_input')
    expect(f.requests()).toBe(2)
    expect(f.downloads()).toBe(1)
    expect(result.result?.usage.totalTokens).toBe(24)
    const artifact = result.result!.tools.find(
      (entry) => entry.name === 'download_assignment_file',
    )!.output as { id: string; sha256: string }
    expect(artifact.sha256).toBe(createHash('sha256').update(f.bytes).digest('hex'))
    const saved = await f.materials.downloadSaved(f.actor.userId, artifact.id)
    const downloaded = Buffer.from(await new Response(saved.stream).arrayBuffer())
    expect(downloaded.byteLength).toBe(f.bytes.byteLength)
    expect(createHash('sha256').update(downloaded).digest('hex')).toBe(artifact.sha256)
    expect(JSON.stringify(f.prompts[1])).toContain('/api/v1/agent/artifacts/')
    expect(JSON.stringify(result)).not.toContain('fixture-download-password')
  }, 60_000)

  it('停止取消正文流，不发布迟到附件，不再续接模型', async () => {
    const f = await setup()
    await f.service.start(f.actor.userId, f.input)
    await f.started
    await f.service.stop(f.actor.userId, f.input.requestId)
    await flushBackground()
    expect((await f.service.get(f.actor.userId, f.input.requestId)).status).toBe('stopped')
    expect(f.signal().aborted).toBe(true)
    expect(f.requests()).toBe(1)
    const files = await testDb
      .select()
      .from(agentArtifacts)
      .where(and(eq(agentArtifacts.materialId, f.materialId), eq(agentArtifacts.fileId, '56')))
    expect(files).toHaveLength(1)
    expect(files[0]!.state).toBe('failed')
    await expect(f.materials.downloadSaved(f.actor.userId, files[0]!.id)).rejects.toThrow('不存在')
  }, 40_000)

  it('下载期间共同约定变化使旧领取失效，拒绝迟到发布及模型续接', async () => {
    const f = await setup()
    await f.service.start(f.actor.userId, f.input)
    await f.started
    await new AgentMemoryService(f.deps).save(
      f.actor.userId,
      {
        scope: { kind: 'account', key: '' },
        topic: '下载约定',
        content: '下载资料须采用最新约定。',
        sourceQuote: f.memorySource.message,
      },
      f.memorySource,
    )
    // 完整字节仍不能代替实时发布资格，不依赖恰好等到下一次心跳。
    f.finish()
    await flushBackground()
    const result = await f.service.get(f.actor.userId, f.input.requestId)
    expect(result.status).toBe('interrupted')
    expect(f.requests()).toBe(1)
    const files = await testDb
      .select()
      .from(agentArtifacts)
      .where(and(eq(agentArtifacts.materialId, f.materialId), eq(agentArtifacts.fileId, '56')))
    expect(files).toHaveLength(1)
    expect(files[0]!.state).toBe('failed')
  }, 40_000)

  it('服务失联的过期领取记为中断，不重发未知下载', async () => {
    const f = await setup()
    await f.service.start(f.actor.userId, f.input)
    await f.started
    await testDb
      .update(agentTasks)
      .set({
        modelState: sql`jsonb_set(jsonb_set(${agentTasks.modelState}, '{pending,0,download,expiresAt}',
          to_jsonb((now() - interval '1 minute')::text)), '{pending,0,download,token}', to_jsonb(${randomUUID()}::text))`,
      })
      .where(eq(agentTasks.id, f.input.requestId))
    await f.service.wakeSchoolTools()
    await flushBackground()
    const result = await f.service.get(f.actor.userId, f.input.requestId)
    expect(result.status).toBe('interrupted')
    expect(result.error).toContain('未自动重发')
    expect(f.downloads()).toBe(1)
    expect(f.requests()).toBe(1)
  }, 40_000)
})
