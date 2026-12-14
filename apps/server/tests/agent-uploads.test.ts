import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, basename } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { agentArtifactResponseSchema } from '@tm/shared/contracts'
import { and, eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { agentArtifacts } from '../src/db/schema.js'
import { AgentUploadsService } from '../src/services/agent/uploads.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { CredentialsService } from '../src/services/credentials.js'
import { resolveToolTarget } from '../src/services/agent/localTools.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

const actors: TestActor[] = []
const roots: string[] = []
afterEach(async () => {
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('tm-web-uploads-')
    )
      throw new Error('上传夹具清理路径越界')
    await rm(root, { recursive: true, force: true })
  }
})
async function fixture() {
  const actor = await createTestActor()
  actors.push(actor)
  const root = await mkdtemp(join(tmpdir(), 'tm-web-uploads-'))
  roots.push(root)
  const deps = makeTestDeps(testDb)
  deps.env = { ...deps.env, AGENT_STORAGE_ROOT: root }
  return { actor, root, deps, app: createApp(deps), uploads: new AgentUploadsService(deps) }
}

describe.skipIf(!hasDatabase)('网页原件的真实HTTP、配额与消息绑定', () => {
  it('25MiB原件流式保存、核对SHA，响应未知的重试不替换版本，账号相互隔离', async () => {
    const f = await fixture()
    const bytes = Buffer.alloc(25 * 1024 * 1024 + 13, 5)
    const metadata = {
      id: randomUUID(),
      name: '输入资料.bin',
      contentType: 'application/octet-stream',
      size: bytes.length,
    }
    const init = () =>
      f.app.request('/api/v1/agent/uploads', {
        method: 'POST',
        headers: f.actor.headers,
        body: JSON.stringify(metadata),
      })
    expect((await init()).status).toBe(200)
    expect((await init()).status).toBe(200)
    const put = () =>
      f.app.request(`/api/v1/agent/uploads/${metadata.id}/content`, {
        method: 'PUT',
        headers: { ...f.actor.headers, 'content-type': metadata.contentType },
        body: bytes,
      })
    const response = await put()
    expect(response.status, await response.clone().text()).toBe(200)
    const { artifact } = agentArtifactResponseSchema.parse(await response.json())
    if (!artifact.downloadUrl) throw new Error('保存成功没有下载链接')
    expect(artifact).toMatchObject({
      state: 'saved',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    expect((await put()).status).toBe(200)
    const download = await f.app.request(artifact.downloadUrl, { headers: f.actor.headers })
    expect(download.status).toBe(200)
    const downloaded = Buffer.from(await download.arrayBuffer())
    expect(downloaded.length).toBe(bytes.length)
    expect(createHash('sha256').update(downloaded).digest('hex')).toBe(artifact.sha256)
    const row = await f.uploads.get(f.actor.userId, metadata.id)
    expect(row.storageId).not.toBeNull()
    expect(
      createHash('sha256')
        .update(await readFile(join(f.root, f.actor.userId, row.storageId!)))
        .digest('hex'),
    ).toBe(artifact.sha256)
    const other = await createTestActor()
    actors.push(other)
    expect((await f.app.request(artifact.downloadUrl, { headers: other.headers })).status).toBe(404)
    expect(
      (await f.app.request(`/api/v1/agent/uploads/${metadata.id}`, { headers: other.headers }))
        .status,
    ).toBe(404)
    await expect(f.uploads.attachments(other.userId, [metadata.id])).rejects.toThrow('不属于')
    expect(
      (
        await f.app.request('/api/v1/agent/uploads', {
          method: 'POST',
          headers: f.actor.headers,
          body: JSON.stringify({ ...metadata, name: '不能替换.bin' }),
        })
      ).status,
    ).toBe(409)
  })

  it('传输停顿期间独立续租，中止后保留失败并释放配额', async () => {
    const f = await fixture()
    const metadata = { id: randomUUID(), name: '慢速输入.txt', size: 1, contentType: 'text/plain' }
    await f.uploads.register(f.actor.userId, metadata)
    const controller = new AbortController()
    let streamController: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        streamController = value
      },
    })
    const transfer = f.uploads.receive(
      f.actor.userId,
      metadata.id,
      new Response(stream),
      controller.signal,
    )
    // 立即接住拒绝，避免中止与断言之间产生未处理的Promise。
    const outcome = transfer.then(
      () => null,
      (cause: unknown) => cause,
    )
    let initial = await f.uploads.get(f.actor.userId, metadata.id)
    while (initial.state !== 'pending') initial = await f.uploads.get(f.actor.userId, metadata.id)
    await new Promise((resolve) => setTimeout(resolve, 11_000))
    const renewed = await f.uploads.get(f.actor.userId, metadata.id)
    expect(renewed.uploadExpiresAt!.getTime()).toBeGreaterThan(initial.uploadExpiresAt!.getTime())
    streamController!.enqueue(new Uint8Array([97]))
    controller.abort(new Error('用户主动取消本次上传'))
    expect(await outcome).toMatchObject({ message: '用户主动取消本次上传' })
    expect(await f.uploads.get(f.actor.userId, metadata.id)).toMatchObject({
      state: 'failed',
      uploadExpiresAt: null,
      error: '用户主动取消本次上传',
    })
    expect(
      (
        await f.uploads.receive(
          f.actor.userId,
          metadata.id,
          new Response('b'),
          new AbortController().signal,
        )
      ).state,
    ).toBe('saved')
  }, 40_000)

  it('长度不符保留失败原文并可重试，租约过期恢复，额度按账号总量检查', async () => {
    const f = await fixture()
    const input = { id: randomUUID(), name: '材料.txt', size: 6, contentType: 'text/plain' }
    await f.uploads.register(f.actor.userId, input)
    await expect(
      f.uploads.receive(f.actor.userId, input.id, new Response('短'), new AbortController().signal),
    ).rejects.toThrow('不完整')
    expect(await f.uploads.get(f.actor.userId, input.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('不完整'),
    })
    await testDb
      .update(agentArtifacts)
      .set({ state: 'pending', uploadExpiresAt: sql`now() - interval '1 second'` })
      .where(eq(agentArtifacts.id, input.id))
    const saved = await f.uploads.receive(
      f.actor.userId,
      input.id,
      new Response('abcdef'),
      new AbortController().signal,
    )
    expect(saved.state).toBe('saved')
    const large = { ...input, id: randomUUID(), size: 1_073_741_824 }
    await f.uploads.register(f.actor.userId, large)
    await expect(
      f.uploads.receive(f.actor.userId, large.id, new Response(''), new AbortController().signal),
    ).rejects.toThrow('额度不足')
    expect(
      (
        await testDb
          .select()
          .from(agentArtifacts)
          .where(and(eq(agentArtifacts.userId, f.actor.userId), eq(agentArtifacts.state, 'saved')))
      ).length,
    ).toBe(1)
  })

  it('上传引用绑定本轮消息，显式不使用设备，旧请求重复发送不产生新工作', async () => {
    const f = await fixture()
    const metadata = { id: randomUUID(), name: '要求.txt', size: 6, contentType: 'text/plain' }
    await f.uploads.register(f.actor.userId, metadata)
    const file = await f.uploads.receive(
      f.actor.userId,
      metadata.id,
      new Response('abcdef'),
      new AbortController().signal,
    )
    let prompt: unknown
    const deps = {
      ...f.deps,
      agentModel: new MockLanguageModelV4({
        doGenerate: async (options) => {
          prompt = options.prompt
          return {
            content: [{ type: 'text', text: '已取得原件引用，当前没有设备。' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            warnings: [],
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          }
        },
      }),
    }
    await new CredentialsService(deps).putAi(f.actor.userId, {
      apiKey: 'upload-test-not-a-real-key',
    })
    const tasks = new AgentTasksService(deps)
    await new AgentDevicesService(deps).register(f.actor.userId, {
      name: '唯一可用设备',
      kind: 'local',
      capabilities: {
        protocolVersion: 1,
        platform: 'win32',
        runnerVersion: 'fixture',
        programs: [],
        workspaces: [{ id: randomUUID(), path: f.root, available: true, reason: null }],
        tools: {
          fileAccess: 'workspace-write',
          approval: 'ask',
          executor: 'windows-job',
          enforcement: 'partial',
        },
      },
    })
    const input = {
      requestId: randomUUID(),
      message: '把这周概率论作业做了，我审核后自己交。',
      mode: 'execute' as const,
      executionTarget: null,
      attachments: [file.id],
    }
    const task = await tasks.start(f.actor.userId, input)
    expect(task.messages[0]).toMatchObject({
      executionTarget: null,
      attachments: [{ id: file.id, sha256: file.sha256 }],
    })
    expect(JSON.stringify(prompt)).toContain(file.id)
    expect(JSON.stringify(prompt)).toContain(file.sha256!)
    expect((await tasks.start(f.actor.userId, input)).id).toBe(task.id)
    await expect(tasks.start(f.actor.userId, { ...input, attachments: [] })).rejects.toThrow(
      '其他内容',
    )
    expect(await resolveToolTarget(deps, f.actor.userId, null)).toBeNull()
    expect(await resolveToolTarget(deps, f.actor.userId)).not.toBeNull()
  })
})
