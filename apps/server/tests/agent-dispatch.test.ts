import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import sharp from 'sharp'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { and, eq, sql } from 'drizzle-orm'
import {
  agentRunnerClaimResponseSchema,
  type AgentLocalOperation,
  type AgentExecutionClaim,
} from '@tm/shared/contracts'
import { agentArtifacts, agentDevices, agentExecutions, agentTasks } from '../src/db/schema.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentToolDispatch } from '../src/services/agent/dispatch.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { CredentialsService } from '../src/services/credentials.js'
import { executeLocalTool } from '../src/runner/tools.js'
import { LocalAgentRunner, runnerConfigSchema } from '../src/runner/runtime.js'
import { createApp } from '../src/app.js'
import { AgentMaterialsService } from '../src/services/agent/materials.js'
import { createLocalTools } from '../src/services/agent/localTools.js'
import { AgentDeliveriesService } from '../src/services/agent/deliveries.js'
import { AgentUploadsService } from '../src/services/agent/uploads.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  flushBackground,
  type TestActor,
} from './helpers.js'
import { listenForFetch } from './http.js'

type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
const response = (content: Reply['content'], finish: 'stop' | 'tool-calls' = 'stop'): Reply => ({
  content,
  finishReason: { unified: finish, raw: finish },
  warnings: [],
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 7, text: 7, reasoning: 0 },
  },
})
const call = (operation: AgentLocalOperation) =>
  response(
    [
      {
        type: 'tool-call',
        toolCallId: randomUUID(),
        toolName: 'local_tool',
        input: JSON.stringify(operation),
      },
    ],
    'tool-calls',
  )
const final = () => response([{ type: 'text', text: '已根据实际工具结果完成。' }])
const actors: TestActor[] = []
const roots: string[] = []
afterEach(async () => {
  await flushBackground()
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function setup(replies: Reply[], approval: 'ask' | 'never' = 'ask') {
  const actor = await createTestActor()
  actors.push(actor)
  const root = await mkdtemp(join(await realpath(tmpdir()), 'tm-durable-tools-'))
  roots.push(root)
  await writeFile(join(root, 'test-owner.json'), JSON.stringify({ userId: actor.userId }))
  let requests = 0
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(options.prompt)
      const reply = replies[requests++]
      if (!reply) throw new Error('测试没有提供下一步模型响应')
      return reply
    },
  })
  const deps = makeTestDeps(testDb, { agentModel: model })
  deps.env = { ...deps.env, AGENT_STORAGE_ROOT: join(root, 'hosted-files') }
  await new CredentialsService(deps).putAi(actor.userId, {
    apiKey: 'durable-tools-test-not-a-real-key',
  })
  const policy = { fileAccess: 'workspace-write' as const, approval }
  const capabilities = {
    protocolVersion: 1 as const,
    platform: 'win32' as const,
    runnerVersion: 'fixture',
    programs: [{ name: 'node', version: process.version, path: process.execPath }],
    workspaces: [{ id: randomUUID(), path: root, available: true, reason: null }],
    tools: { ...policy, executor: 'windows-job' as const, enforcement: 'partial' as const },
  }
  const devices = new AgentDevicesService(deps)
  const binding = await devices.register(actor.userId, {
    name: '本轮测试设备',
    kind: 'local',
    capabilities,
  })
  const identity = await devices.authenticate(`Bearer ${binding.token}`)
  const tasks = new AgentTasksService(deps)
  const executions = new AgentExecutionsService(deps)
  const input = {
    requestId: randomUUID(),
    message: '请在我的目录处理文件',
    mode: 'execute' as const,
  }
  const start = async () => {
    const result = await tasks.start(actor.userId, input)
    await flushBackground()
    return result
  }
  const claim = async () => {
    const task = await tasks.get(actor.userId, input.requestId)
    // 本夹具显式批准原有命令用例，授权等待本身由下方独立用例验证。
    for (const permission of task.permissions ?? [])
      if (permission.status === 'pending')
        await tasks.permission(actor.userId, task.id, permission.id, true)
    const { claim } = await executions.claim(identity)
    if (!claim) {
      const steps = await testDb
        .select()
        .from(agentExecutions)
        .where(eq(agentExecutions.userId, actor.userId))
      throw new Error(`测试未取得工具步骤：${JSON.stringify({ task, steps, requests })}`)
    }
    return claim
  }
  const finish = async (
    claim: AgentExecutionClaim,
    failed = false,
    message = '真实工具执行完成',
    logBytes = { stdout: 0, stderr: 0 },
  ) => {
    const spec = claim.execution.spec
    if (spec.kind !== 'local_tool') throw new Error('期望本地工具步骤')
    const run = async () => {
      // 慢机器启动 PowerShell 可能用完首次租期。像 Runner 一样续租，交回结果前停掉心跳。
      const controller = new AbortController()
      let heartbeat: Promise<void> | undefined
      const timer = setInterval(() => {
        if (spec.operation.type !== 'run_command' || heartbeat || controller.signal.aborted) return
        heartbeat = executions
          .renew(identity, claim.execution.id, claim.attemptId)
          .then(({ control }) => {
            if (control !== 'continue') controller.abort(new Error('工具执行资格已失效'))
          })
          .catch((error: unknown) => controller.abort(error))
          .finally(() => {
            heartbeat = undefined
          })
      }, 5_000)
      let result
      try {
        result = await executeLocalTool(
          { workspace: root, stateDirectory: join(root, 'test-logs'), policy, skillRoots: [] },
          spec,
          controller.signal,
        )
      } finally {
        clearInterval(timer)
        await heartbeat
      }
      controller.signal.throwIfAborted()
      return result
    }
    const result = failed ? { type: spec.operation.type, value: { error: message } } : await run()
    return executions.result(identity, claim.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim.attemptId,
      outcome: failed ? 'failed' : 'succeeded',
      processesEnded: true,
      message,
      report: capabilities,
      toolResult: result,
      logBytes,
    })
  }
  const resume = async () => {
    await tasks.get(actor.userId, input.requestId)
    await flushBackground()
    return tasks.get(actor.userId, input.requestId)
  }
  return {
    actor,
    root,
    deps,
    tasks,
    executions,
    devices,
    identity,
    binding,
    capabilities,
    input,
    start,
    claim,
    finish,
    resume,
    prompts,
    requests: () => requests,
  }
}

describe.skipIf(!hasDatabase)('本地工具持久对话：真实数据库与文件，模型为协议替身', () => {
  it('领取时只保留同设备有效运行的命令临时目录，结束后撤回', async () => {
    const command = () => call({ type: 'run_command', command: 'Write-Output $env:TEMP' })
    const f = await setup([command(), command(), final()])
    await f.start()
    const first = await f.claim()
    const app = createApp(f.deps)
    const retain = async (token: string, ...ids: string[]) => {
      const response = await app.request('/api/v1/agent/runner/claim', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ temporaryExecutions: ids }),
      })
      expect(response.status).toBe(200)
      return agentRunnerClaimResponseSchema.parse(await response.json()).retainTemporaryExecutions
    }
    const other = await f.devices.register(f.actor.userId, {
      name: '同账号另一台设备',
      kind: 'local',
      capabilities: f.capabilities,
    })
    expect(await retain(f.binding.token, first.execution.id)).toEqual([])
    expect((await f.finish(first, true, '夹具命令失败，仍可读取已有中间物')).accepted).toBe(true)
    expect(await retain(other.token, first.execution.id)).toEqual([])
    expect(await retain(f.binding.token, first.execution.id, randomUUID())).toEqual([
      first.execution.id,
    ])
    await f.resume()
    await f.tasks.stop(f.actor.userId, f.input.requestId)
    expect(await retain(f.binding.token, first.execution.id)).toEqual([])
  })

  it('收齐本批读图回执后续接模型，同字节图片只内联一次', async () => {
    const pages = [
      { name: '第一页.png', background: '#2187bc' },
      { name: '第二页.png', background: '#df8157' },
      { name: '第一页副本.png', background: '#2187bc' },
    ]
    const calls = pages.flatMap(({ name }) => call({ type: 'read_image', path: name }).content)
    const f = await setup([response(calls, 'tool-calls'), final()])
    await f.start()
    const imageData = []
    const imageReceipts = []
    for (const { name, background } of pages) {
      expect(f.requests()).toBe(1)
      const png = await sharp({ create: { width: 16, height: 8, channels: 3, background } })
        .png()
        .toBuffer()
      await writeFile(join(f.root, name), png)
      const claim = await f.claim()
      expect(claim.execution.spec).toMatchObject({ operation: { type: 'read_image', path: name } })
      await new AgentDeliveriesService(f.deps).receive(
        f.identity,
        claim.execution.id,
        {
          attemptId: claim.attemptId,
          name,
          contentType: 'image/png',
          size: png.length,
          sha256: createHash('sha256').update(png).digest('hex'),
        },
        new Response(png),
        new AbortController().signal,
      )
      expect((await f.finish(claim)).accepted).toBe(true)
      imageData.push(png.toString('base64'))
      imageReceipts.push(claim.execution.id)
      await f.resume()
    }
    expect(f.requests()).toBe(2)
    const systems = f.prompts.map((prompt) =>
      (prompt as Parameters<MockLanguageModelV4['doGenerate']>[0]['prompt']).find(
        (message) => message.role === 'system',
      ),
    )
    expect(systems[0]?.content).toContain('请求的日期上下文')
    expect(systems[1]).toEqual(systems[0])
    const prompt = JSON.stringify(f.prompts[1])
    expect(prompt.split(imageData[0]!).length - 1).toBe(1)
    expect(prompt.split(imageData[1]!).length - 1).toBe(1)
    expect(prompt).toContain(imageReceipts[2])
    expect(prompt).toContain('sameImageAs')
    expect(prompt).toContain(imageReceipts[0])
    expect(prompt.indexOf(imageData[0]!)).toBeLessThan(prompt.indexOf(imageData[1]!))
  })

  it('固定图片经真实回执续接为模型图片，持久历史仅存引用；恢复不重做，跨账号及篡改拒绝', async () => {
    const f = await setup([
      call({ type: 'read_image', path: '页.png' }),
      call({ type: 'publish_file', path: '页.png', contentType: 'image/png' }),
      final(),
    ])
    const png = await sharp({
      create: { width: 96, height: 48, channels: 3, background: '#2187bc' },
    })
      .png()
      .toBuffer()
    await writeFile(join(f.root, '页.png'), png)
    await f.start()
    const claim = await f.claim()
    const input = {
      attemptId: claim.attemptId,
      name: '页.png',
      contentType: 'image/png',
      size: png.length,
      sha256: createHash('sha256').update(png).digest('hex'),
    }
    const deliveries = new AgentDeliveriesService(f.deps)
    await deliveries.receive(
      f.identity,
      claim.execution.id,
      input,
      new Response(png),
      new AbortController().signal,
    )
    await expect(deliveries.modelImages(f.actor.userId, [claim.execution.id])).rejects.toThrow(
      '回执',
    )
    expect((await f.finish(claim)).accepted).toBe(true)
    // 回执响应丢失可复用同一版本，不再复制源文件。
    await deliveries.receive(
      f.identity,
      claim.execution.id,
      input,
      new Response(png),
      new AbortController().signal,
    )
    await writeFile(join(f.root, '页.png'), '工作文件后来变化')
    const task = await f.resume()
    expect(task.status).toBe('running')
    expect(f.requests()).toBe(2)
    const prompt = f.prompts[1] as Parameters<
      ReturnType<ReturnType<typeof createDeepSeek>>['doGenerate']
    >[0]['prompt']
    expect(
      prompt.some(
        (message) => message.role === 'tool' && JSON.stringify(message).includes('"type":"file"'),
      ),
    ).toBe(true)
    let requestBody: Record<string, unknown> | undefined
    const provider = createDeepSeek({
      apiKey: 'offline-vision-test',
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: 'offline',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '图片已收到' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      },
    })('deepseek-flash')
    await provider.doGenerate({ prompt })
    expect(JSON.stringify(requestBody)).toContain(`data:image/png;base64,${png.toString('base64')}`)
    expect(await new AgentUploadsService(f.deps).artifacts(f.actor.userId, task.id)).toEqual([])
    // 同名输入图不占成果版本；新版成果不能替换模型先前看到的固定图片。
    const published = await f.claim()
    const newer = await sharp({
      create: { width: 96, height: 48, channels: 3, background: '#df8157' },
    })
      .png()
      .toBuffer()
    await writeFile(join(f.root, '页.png'), newer)
    await deliveries.receive(
      f.identity,
      published.execution.id,
      {
        ...input,
        attemptId: published.attemptId,
        size: newer.length,
        sha256: createHash('sha256').update(newer).digest('hex'),
      },
      new Response(newer),
      new AbortController().signal,
    )
    expect((await f.finish(published)).accepted).toBe(true)
    const done = await f.resume()
    expect(done.status).toBe('needs_input')
    expect(done.artifacts).toHaveLength(1)
    expect(done.artifacts![0]).toMatchObject({ id: published.execution.id, version: 1 })
    const images = await deliveries.modelImages(f.actor.userId, [claim.execution.id])
    expect(images.get(claim.execution.id)?.data).toBe(png.toString('base64'))
    const [stored] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, task.id))
    expect(JSON.stringify(stored)).not.toContain(png.toString('base64'))
    await f.resume()
    expect(f.requests()).toBe(3)
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    const other = await createTestActor()
    actors.push(other)
    await expect(deliveries.modelImages(other.userId, [claim.execution.id])).rejects.toThrow('回执')
    await expect(
      deliveries.modelImages(f.actor.userId, [claim.execution.id, published.execution.id]),
    ).rejects.toThrow('回执')
    const [artifact] = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.id, claim.execution.id))
    expect(artifact!.fileId).toBe('image')
    await writeFile(
      join(f.root, 'hosted-files', f.actor.userId, artifact!.storageId!),
      Buffer.alloc(png.length),
    )
    await expect(deliveries.modelImages(f.actor.userId, [claim.execution.id])).rejects.toThrow()
  }, 90_000)

  it.each(['停止', '替代要求'] as const)(
    '图片上传后%s，旧成功回执不可供模型查看',
    async (action) => {
      const f = await setup([call({ type: 'read_image', path: '旧页.png' })])
      const png = await sharp({
        create: { width: 16, height: 16, channels: 3, background: '#fff' },
      })
        .png()
        .toBuffer()
      await writeFile(join(f.root, '旧页.png'), png)
      await f.start()
      const claim = await f.claim()
      const deliveries = new AgentDeliveriesService(f.deps)
      await deliveries.receive(
        f.identity,
        claim.execution.id,
        {
          attemptId: claim.attemptId,
          name: '旧页.png',
          contentType: 'image/png',
          size: png.length,
          sha256: createHash('sha256').update(png).digest('hex'),
        },
        new Response(png),
        new AbortController().signal,
      )
      if (action === '停止') await f.tasks.stop(f.actor.userId, f.input.requestId)
      else
        await testDb.execute(sql`update agent_work_items set revision = revision + 1
          where id = ${claim.execution.workItemId}::uuid and user_id = ${f.actor.userId}::uuid`)
      expect((await f.finish(claim)).accepted).toBe(false)
      await expect(deliveries.modelImages(f.actor.userId, [claim.execution.id])).rejects.toThrow(
        '回执',
      )
      expect(f.requests()).toBe(1)
    },
    60_000,
  )
  it.each(['停止', '替代要求'] as const)(
    '读取旧快照后收到%s，待审批步骤仍按最新事实结束',
    async (action) => {
      const f = await setup([call({ type: 'run_command', command: 'Write-Output 不应执行' })])
      await f.start()
      const [stale] = await testDb
        .select()
        .from(agentTasks)
        .where(eq(agentTasks.id, f.input.requestId))
      await testDb
        .update(agentTasks)
        .set(action === '停止' ? { stopRequestedAt: new Date() } : { superseded: true })
        .where(eq(agentTasks.id, stale!.id))
      const result = await new AgentToolDispatch(f.deps).advance(stale!, 30_000)
      expect(result.row.status).toBe('stopped')
      expect(result.row.error).toContain('已确认工具结束')
      expect(result.resumed).toBe(false)
      expect(f.requests()).toBe(1)
      expect((await f.executions.claim(f.identity)).claim).toBeNull()
    },
    60_000,
  )

  it.each(['短日志', '跨UTF8边界的长日志', '非UTF8日志'] as const)(
    '命令回执直接带真实%s，完整性及后续游标不被预览改写',
    async (kind) => {
      const f = await setup([
        call({ type: 'run_command', command: 'Write-Output 日志协议' }),
        final(),
      ])
      await f.start()
      const claim = await f.claim()
      const bytes =
        kind === '非UTF8日志'
          ? Buffer.from([0xff, 0xfe])
          : Buffer.from(kind === '短日志' ? '实际诊断\n' : '文'.repeat(2_000))
      await f.executions.appendOutput(f.identity, claim.execution.id, {
        attemptId: claim.attemptId,
        stream: 'stdout',
        offset: 0,
        data: bytes.toString('base64'),
      })
      // 此用例模拟失败回执，只验证服务端转交已存日志，不启动命令进程。
      await f.finish(claim, true, '协议夹具失败回执', { stdout: bytes.length, stderr: 0 })
      const done = await f.resume()
      expect(f.requests()).toBe(2)
      const output = done.result!.tools[0]!.output as {
        logs: {
          stdout: { text?: string; complete: boolean; nextOffset?: number; error?: string }
          stderr: { text: string; complete: boolean }
        }
      }
      expect(output.logs.stderr).toMatchObject({ text: '', complete: true })
      if (kind === '非UTF8日志') {
        expect(output.logs.stdout.error).toContain('非UTF-8')
        expect(output.logs.stdout.text).toBeUndefined()
        expect(output.logs.stdout.complete).toBe(false)
      } else {
        const first = output.logs.stdout
        expect(first.text).not.toContain('�')
        expect(first.nextOffset).toBe(Buffer.byteLength(first.text!))
        expect(first.complete).toBe(kind === '短日志')
        const rest = await f.executions.textOutput(
          f.actor.userId,
          claim.execution.id,
          'stdout',
          first.nextOffset!,
        )
        expect(rest.complete).toBe(true)
        expect(first.text! + rest.text).toBe(bytes.toString('utf8'))
        expect(JSON.stringify(f.prompts[1])).toContain('logs')
      }
    },
    60_000,
  )

  it.each([
    { names: ['etminus', 'box', 'subsetneq'], shouldResume: true, python: false },
    { names: ['etminus', 'box', 'etminus', 'etminus'], shouldResume: false, python: false },
    {
      names: [
        'ModuleNotFoundError: No module named sympy',
        'TypeError: invalid bound',
        'ValueError: empty data',
      ],
      shouldResume: true,
      python: true,
    },
    {
      names: [
        'TypeError: invalid bound',
        'ValueError: empty data',
        'TypeError: invalid bound',
        'TypeError: invalid bound',
      ],
      shouldResume: false,
      python: true,
    },
    {
      names: ['TypeError: invalid bound', 'TypeError: invalid bound', 'TypeError: invalid bound'],
      shouldResume: false,
      python: true,
      invalidInputAfterFirst: true,
    },
    {
      names: ['ModuleNotFoundError: No module named sympy', 'TypeError: invalid bound'],
      shouldResume: true,
      python: true,
      invalidInputAfterFirst: true,
    },
  ])(
    '命令诊断 $names 按同一错误是否复现计数',
    async ({ names, shouldResume, python, invalidInputAfterFirst }) => {
      const commands = names.map((_, index) =>
        call({ type: 'run_command', command: `fixture-command ${index}` }),
      )
      if (invalidInputAfterFirst)
        commands.splice(
          1,
          0,
          response(
            [
              {
                type: 'tool-call',
                toolCallId: randomUUID(),
                toolName: 'local_tool',
                input: '{"type":"unknown_operation"}',
              },
            ],
            'tool-calls',
          ),
        )
      const f = await setup([...commands, final()])
      await f.start()
      for (const [index, name] of names.entries()) {
        const claim = await f.claim()
        const diagnostic = python ? name : `unknown variable: ${name}`
        const log = Buffer.from(
          python
            ? `Traceback (most recent call last):\r\n  File "check.py", line ${index + 1}\r\n${diagnostic}\r\n`
            : `fixture.typ:${index + 1}:2: error: ${diagnostic}\r\n`,
        )
        await f.executions.appendOutput(f.identity, claim.execution.id, {
          attemptId: claim.attemptId,
          stream: 'stderr',
          offset: 0,
          data: log.toString('base64'),
        })
        await f.executions.result(f.identity, claim.execution.id, {
          receiptId: randomUUID(),
          attemptId: claim.attemptId,
          outcome: 'failed',
          processesEnded: true,
          message: '命令非零退出',
          report: f.capabilities,
          toolResult: { type: 'run_command', value: { exitCode: 1 } },
          logBytes: { stdout: 0, stderr: log.length },
        })
        const current = await f.resume()
        if (index < names.length - 1 || shouldResume) {
          const nextPrompt = index + 1 + Number(Boolean(invalidInputAfterFirst && index > 0))
          expect(
            f.prompts[nextPrompt],
            `第${index + 1}次回执：${current.status} ${current.error ?? ''}`,
          ).toBeDefined()
          expect(JSON.stringify(f.prompts[nextPrompt])).toContain(diagnostic)
          if (invalidInputAfterFirst && index === 0)
            expect(JSON.stringify(f.prompts[nextPrompt + 1])).toContain('参数校验失败')
        } else {
          expect(current.status).toBe('interrupted')
          expect(current.error).toBe(`同一命令诊断已出现3次，已停止本轮：${diagnostic}`)
          expect(current.activity.at(-1)?.details).toMatchObject({
            logs: { stderr: { text: log.toString() } },
          })
        }
      }
      expect(f.requests()).toBe(
        names.length + Number(shouldResume) + Number(Boolean(invalidInputAfterFirst)),
      )
    },
    90_000,
  )

  it('网页命令等待批准，刷新及重复批准不重复派发，拒绝反馈模型继续', async () => {
    const f = await setup([call({ type: 'run_command', command: 'Write-Output 审批' }), final()])
    await f.start()
    const pending = await f.tasks.get(f.actor.userId, f.input.requestId)
    const permission = pending.permissions![0]!
    expect(permission.status).toBe('pending')
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    expect((await f.tasks.get(f.actor.userId, pending.id)).permissions![0]!.id).toBe(permission.id)
    await f.tasks.permission(f.actor.userId, pending.id, permission.id, false)
    const done = await f.resume()
    expect(done.status).toBe('needs_input')
    expect(f.requests()).toBe(2)
    expect(JSON.stringify(f.prompts[1])).toContain('用户拒绝本次操作')
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    await f.tasks.permission(f.actor.userId, pending.id, permission.id, false)
    await expect(
      f.tasks.permission(f.actor.userId, pending.id, permission.id, true),
    ).rejects.toThrow('不同决定')
  })

  it('命令重复批准及完成后重试只回读，一次执行且不追加模型调用', async () => {
    const command = "Add-Content -LiteralPath './审批计数.txt' -Value '一次' -Encoding UTF8"
    const toolCallId = randomUUID()
    const f = await setup([
      response(
        [
          {
            type: 'tool-call',
            toolCallId,
            toolName: 'run_command',
            input: JSON.stringify({ command }),
          },
        ],
        'tool-calls',
      ),
      final(),
    ])
    await f.start()
    const waiting = await f.tasks.get(f.actor.userId, f.input.requestId)
    const permission = waiting.permissions![0]!
    await f.tasks.permission(f.actor.userId, waiting.id, permission.id, true)
    await f.tasks.permission(f.actor.userId, waiting.id, permission.id, true)
    expect(f.requests()).toBe(1)
    const claim = await f.claim()
    expect(claim.execution.spec).toMatchObject({
      kind: 'local_tool',
      operation: { type: 'run_command', command },
    })
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    expect((await f.finish(claim)).accepted).toBe(true)
    const done = await f.resume()
    expect(done.status).toBe('needs_input')
    expect(f.requests()).toBe(2)
    expect(f.prompts[1]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          content: [
            expect.objectContaining({ type: 'tool-result', toolCallId, toolName: 'run_command' }),
          ],
        }),
      ]),
    )
    await f.tasks.permission(f.actor.userId, waiting.id, permission.id, true)
    await flushBackground()
    expect(f.requests()).toBe(2)
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    expect((await readFile(join(f.root, '审批计数.txt'), 'utf8')).trim()).toBe('一次')
    const executions = await testDb
      .select({ id: agentExecutions.id })
      .from(agentExecutions)
      .where(eq(agentExecutions.userId, f.actor.userId))
    expect(executions).toHaveLength(1)
    expect(done.result!.tools).toHaveLength(1)
  }, 60_000)

  it('越界写入的一次授权只重派原操作，新路径仍须重新核对', async () => {
    const path = join(tmpdir(), randomUUID(), '审批.txt')
    const f = await setup([
      call({ type: 'write_file', path, content: '一次批准', expectedSha256: null, append: false }),
      final(),
    ])
    // 本例只验协议与路径不匹配拒绝，不实际写入工作区外。
    const outside = join(f.root, '..', `${f.input.requestId}.txt`)
    const op = {
      type: 'write_file' as const,
      path: outside,
      content: '一次批准',
      expectedSha256: null,
      append: false,
    }
    await f.start()
    const original = await f.claim()
    await f.executions.result(f.identity, original.execution.id, {
      receiptId: randomUUID(),
      attemptId: original.attemptId,
      outcome: 'failed',
      processesEnded: true,
      message: '超出原工作区',
      report: f.capabilities,
      toolResult: { type: 'write_file', value: { errorKind: 'permission', permissionScope: path } },
    })
    const waiting = await f.tasks.get(f.actor.userId, f.input.requestId)
    const permission = waiting.permissions![0]!
    expect(permission.scope).toBe(path)
    await f.tasks.permission(f.actor.userId, waiting.id, permission.id, true)
    await f.tasks.permission(f.actor.userId, waiting.id, permission.id, true)
    const claim = (await f.executions.claim(f.identity)).claim!
    expect(claim.execution.id).not.toBe(original.execution.id)
    expect(claim.execution.spec).toMatchObject({
      operation: { path },
      approval: { id: permission.id, scope: path },
    })
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    if (claim.execution.spec.kind !== 'local_tool') throw new Error('测试步骤类型错误')
    await expect(
      executeLocalTool(
        {
          workspace: f.root,
          stateDirectory: join(f.root, 'state'),
          policy: {
            fileAccess: f.capabilities.tools.fileAccess,
            approval: f.capabilities.tools.approval,
          },
          skillRoots: [],
        },
        { ...claim.execution.spec, operation: op },
        new AbortController().signal,
      ),
    ).rejects.toThrow('批准范围不同')
    await f.executions.result(f.identity, claim.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim.attemptId,
      outcome: 'stopped',
      processesEnded: true,
      message: '测试结束，未写入外部文件',
      report: null,
    })
  })
  it.each(['停止', '撤销设备', '修改权限'] as const)(
    '%s使待批准操作失效，其他账号不能决定',
    async (change) => {
      const f = await setup([
        call({ type: 'run_command', command: 'Write-Output 审批边界' }),
        final(),
      ])
      await f.start()
      const waiting = await f.tasks.get(f.actor.userId, f.input.requestId)
      const permission = waiting.permissions![0]!
      const other = await createTestActor()
      actors.push(other)
      await expect(
        f.tasks.permission(other.userId, waiting.id, permission.id, true),
      ).rejects.toThrow('不存在')
      if (change === '停止') await f.tasks.stop(f.actor.userId, waiting.id)
      else
        await testDb
          .update(agentDevices)
          .set(
            change === '撤销设备'
              ? { revokedAt: new Date() }
              : {
                  capabilities: {
                    ...f.capabilities,
                    tools: { ...f.capabilities.tools, fileAccess: 'read-only' },
                  },
                },
          )
          .where(eq(agentDevices.id, f.binding.device.id))
      await expect(
        f.tasks.permission(f.actor.userId, waiting.id, permission.id, true),
      ).rejects.toThrow()
      expect(
        await testDb
          .select()
          .from(agentExecutions)
          .where(eq(agentExecutions.userId, f.actor.userId)),
      ).toHaveLength(0)
    },
  )

  it.runIf(process.platform === 'win32')(
    'Runner将误填工作目录的真实诊断交回模型，并在原授权内恢复',
    async () => {
      const name = `fixed-cwd-${randomUUID()}.txt`
      const command = `Set-Content -LiteralPath ${name} -Value '已运行' -Encoding UTF8 -ErrorAction Stop`
      const f = await setup(
        [
          call({ type: 'run_command', command, cwd: tmpdir() }),
          call({ type: 'run_command', command }),
          final(),
        ],
        'never',
      )
      const { server, origin } = await listenForFetch(getRequestListener(createApp(f.deps).fetch))
      try {
        const runner = new LocalAgentRunner(
          runnerConfigSchema.parse({
            version: 1,
            server: origin,
            userId: f.actor.userId,
            deviceId: f.binding.device.id,
            workspaces: f.capabilities.workspaces.map(({ id, path }) => ({ id, path })),
            tools: { fileAccess: 'workspace-write', approval: 'never' },
            protectedCredential: '测试',
          }),
          f.binding.token,
          join(f.root, 'test-runner', 'runner.json'),
        )
        try {
          await f.start()
          expect(await runner.cycle()).toMatchObject({ state: 'executed', accepted: true })
          expect((await f.resume()).status).toBe('running')
          expect(JSON.stringify(f.prompts[1])).toContain('命令未启动，请省略cwd')
          await expect(readFile(join(tmpdir(), name))).rejects.toMatchObject({ code: 'ENOENT' })
          await expect(readFile(join(f.root, name))).rejects.toMatchObject({ code: 'ENOENT' })
          expect(await runner.cycle()).toMatchObject({ state: 'executed', accepted: true })
          const done = await f.resume()
          expect(done.result?.status).toBe('completed')
          expect(done.permissions ?? []).toHaveLength(0)
          expect((await readFile(join(f.root, name), 'utf8')).trim()).toBe('已运行')
        } finally {
          await runner.dispose()
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
    60_000,
  )

  it('命令已批准原权限后，越界范围需重新批准且只重派一次', async () => {
    const f = await setup([
      call({ type: 'run_command', command: 'Write-Output 新范围', cwd: tmpdir() }),
      final(),
    ])
    await f.start()
    const original = await f.claim()
    await f.executions.result(f.identity, original.execution.id, {
      receiptId: randomUUID(),
      attemptId: original.attemptId,
      outcome: 'failed',
      processesEnded: true,
      message: '工作目录超出原范围',
      report: f.capabilities,
      toolResult: {
        type: 'run_command',
        value: { errorKind: 'permission', permissionScope: 'command:full-access' },
      },
    })
    const waiting = await f.tasks.get(f.actor.userId, f.input.requestId)
    const permission = waiting.permissions![0]!
    expect(permission.scope).toBe('command:full-access')
    await f.tasks.permission(f.actor.userId, waiting.id, permission.id, true)
    const claim = (await f.executions.claim(f.identity)).claim!
    expect(claim.execution.id).not.toBe(original.execution.id)
    expect(claim.execution.spec).toMatchObject({
      approval: { id: permission.id, scope: 'command:full-access' },
    })
    await f.executions.result(f.identity, claim.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim.attemptId,
      outcome: 'failed',
      processesEnded: true,
      message: '同范围仍被拒绝，不重复审批',
      report: f.capabilities,
      toolResult: {
        type: 'run_command',
        value: { errorKind: 'permission', permissionScope: 'command:full-access' },
      },
    })
    expect((await f.tasks.get(f.actor.userId, waiting.id)).status).toBe('interrupted')
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
  })
  it('超过20MiB的交付经鉴权HTTP保存固定副本，回执前不可下载；改版保留旧版', async () => {
    const operation = {
      type: 'publish_file' as const,
      path: '输出.bin',
      contentType: 'application/octet-stream',
    }
    const f = await setup([call(operation), call(operation), final()])
    const app = createApp(f.deps)
    await f.start()
    const versions: { id: string; bytes: Buffer }[] = []
    for (let version = 0; version < 2; version++) {
      const claim = await f.claim()
      const bytes = Buffer.alloc(version === 0 ? 25 * 1024 * 1024 + 17 : 37, version + 1)
      await writeFile(join(f.root, '输出.bin'), bytes)
      const input = {
        attemptId: claim.attemptId,
        name: '输出.bin',
        contentType: operation.contentType,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
      const url = `/api/v1/agent/runner/executions/${claim.execution.id}/artifact`
      const upload = () =>
        app.request(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${f.binding.token}`,
            'x-tm-artifact': Buffer.from(JSON.stringify(input)).toString('base64'),
          },
          body: bytes,
        })
      expect(
        (
          await app.request(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${f.binding.token}`, 'x-tm-artifact': 'not-json' },
          })
        ).status,
      ).toBe(400)
      const saved = await upload()
      expect(await saved.text()).toContain('received')
      expect(saved.status).toBe(200)
      expect((await upload()).status).toBe(200)
      await expect(
        new AgentMaterialsService(f.deps).downloadSaved(f.actor.userId, claim.execution.id),
      ).rejects.toThrow('不存在')
      expect((await f.finish(claim)).accepted).toBe(true)
      versions.push({ id: claim.execution.id, bytes })
      const other = await createTestActor()
      actors.push(other)
      await expect(
        new AgentMaterialsService(f.deps).downloadSaved(other.userId, claim.execution.id),
      ).rejects.toThrow('不存在')
      const resumed = await f.resume()
      expect(resumed.artifacts?.map((artifact) => artifact.version)).toEqual(
        versions.map((_, index) => index + 1),
      )
    }
    await writeFile(join(f.root, '输出.bin'), '工作文件后来继续修改')
    for (const version of versions) {
      const download = await app.request(`/api/v1/agent/artifacts/${version.id}/download`, {
        headers: f.actor.headers,
      })
      expect(download.status).toBe(200)
      const actual = Buffer.from(await download.arrayBuffer())
      expect(actual.length).toBe(version.bytes.length)
      expect(createHash('sha256').update(actual).digest('hex')).toBe(
        createHash('sha256').update(version.bytes).digest('hex'),
      )
    }
    expect(JSON.stringify(f.prompts[1])).toContain(
      `/api/v1/agent/artifacts/${versions[0]!.id}/download`,
    )
  }, 90_000)

  it('固定原件只给当前账号已领取的指定步骤，停止或事项变化不能继续读取或发布', async () => {
    const artifactId = randomUUID()
    const f = await setup([
      call({ type: 'import_artifact', artifactId, path: '输入.pdf', expectedSha256: null }),
    ])
    const app = createApp(f.deps)
    await f.start()
    const claim = await f.claim()
    const url = `/api/v1/agent/runner/executions/${claim.execution.id}/input?attemptId=${claim.attemptId}`
    // 其他账号的文件标识即使准确也不可读取。
    const other = await createTestActor()
    actors.push(other)
    const otherDevice = await f.devices.register(other.userId, {
      name: '另一个测试设备',
      kind: 'local',
      capabilities: f.capabilities,
    })
    expect(
      (await app.request(url, { headers: { authorization: `Bearer ${otherDevice.token}` } }))
        .status,
    ).toBe(409)
    expect(
      (await app.request(url, { headers: { authorization: `Bearer ${f.binding.token}` } })).status,
    ).toBe(404)
    await f.tasks.stop(f.actor.userId, f.input.requestId)
    expect(
      (await app.request(url, { headers: { authorization: `Bearer ${f.binding.token}` } })).status,
    ).toBe(409)
    await f.executions.result(f.identity, claim.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim.attemptId,
      outcome: 'stopped',
      processesEnded: true,
      message: '仅协议验收，未运行本机命令',
      report: null,
    })
  }, 60_000)

  it('产物上传完成后遇到停止，成功回执也不能发布旧版本', async () => {
    const f = await setup([
      call({ type: 'publish_file', path: '停止.txt', contentType: 'text/plain' }),
    ])
    const app = createApp(f.deps)
    await f.start()
    const claim = await f.claim()
    const bytes = Buffer.from('停止前产生的文件')
    await writeFile(join(f.root, '停止.txt'), bytes)
    const input = {
      attemptId: claim.attemptId,
      name: '停止.txt',
      contentType: 'text/plain',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const upload = await app.request(
      `/api/v1/agent/runner/executions/${claim.execution.id}/artifact`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.binding.token}`,
          'x-tm-artifact': Buffer.from(JSON.stringify(input)).toString('base64'),
        },
        body: bytes,
      },
    )
    expect(upload.status).toBe(200)
    const [uploaded] = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.id, claim.execution.id))
    expect(
      await readFile(join(f.root, 'hosted-files', f.actor.userId, uploaded!.storageId!)),
    ).toEqual(bytes)
    await f.tasks.stop(f.actor.userId, f.input.requestId)
    expect((await f.finish(claim)).accepted).toBe(false)
    const [artifact] = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.id, claim.execution.id))
    expect(artifact!.state).toBe('failed')
    await expect(
      readFile(join(f.root, 'hosted-files', f.actor.userId, artifact!.storageId!)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      new AgentMaterialsService(f.deps).downloadSaved(f.actor.userId, claim.execution.id),
    ).rejects.toThrow('不存在')
    expect(f.requests()).toBe(1)
  }, 60_000)

  it('结束回执先到时日志未齐不报完整，迟到原字节可补齐但不能越过声明总量', async () => {
    const f = await setup([call({ type: 'list_files', path: '.', offset: 0 }), final()])
    await f.start()
    const claim = await f.claim()
    const bytes = Buffer.from('结束后补传的真实日志')
    await f.finish(claim, false, '日志保存在设备，传输尚未确认', {
      stdout: bytes.length,
      stderr: 0,
    })
    expect(
      (await f.executions.output(f.actor.userId, claim.execution.id, 'stdout', 0)).complete,
    ).toBe(false)
    await f.executions.appendOutput(f.identity, claim.execution.id, {
      attemptId: claim.attemptId,
      stream: 'stdout',
      offset: 0,
      data: bytes.toString('base64'),
    })
    const page = await f.executions.output(f.actor.userId, claim.execution.id, 'stdout', 0)
    expect(page.complete).toBe(true)
    expect(Buffer.from(page.data, 'base64')).toEqual(bytes)
    await expect(
      f.executions.appendOutput(f.identity, claim.execution.id, {
        attemptId: claim.attemptId,
        stream: 'stdout',
        offset: bytes.length,
        data: Buffer.from('越界').toString('base64'),
      }),
    ).rejects.toThrow('日志游标')
  }, 60_000)
  it('四字节字符拆成单字节日志块，未齐时等待，补齐后能继续读取到结束', async () => {
    const f = await setup([call({ type: 'list_files', path: '.', offset: 0 }), final()])
    await f.start()
    const claim = await f.claim()
    const bytes = Buffer.from('😀')
    const read = () =>
      createLocalTools(f.deps, f.actor.userId, null, () => {}).read_execution_output.execute!(
        { id: claim.execution.id, stream: 'stdout', offset: 0 },
        { toolCallId: randomUUID(), messages: [], context: {} },
      )
    for (let offset = 0; offset < bytes.length; offset++) {
      await f.executions.appendOutput(f.identity, claim.execution.id, {
        attemptId: claim.attemptId,
        stream: 'stdout',
        offset,
        data: bytes.subarray(offset, offset + 1).toString('base64'),
      })
      if (offset === 1)
        expect(await read()).toMatchObject({ text: '', nextOffset: 0, complete: false })
    }
    expect(await read()).toMatchObject({ text: '😀', nextOffset: 4, complete: false })
    await f.finish(claim, false, '四个字节均已传输', { stdout: bytes.length, stderr: 0 })
    expect(await read()).toMatchObject({ text: '😀', nextOffset: 4, complete: true })
    await f.resume()
  }, 60_000)

  it('保存完整调用后等待，跨旧240秒窗口及服务重建，重复轮询只续接一次且累计真实用量', async () => {
    const f = await setup([
      call({ type: 'read_file', path: '输入.txt', offset: 0, length: 12_000 }),
      final(),
    ])
    await writeFile(join(f.root, '输入.txt'), '本轮真实输入')
    const initial = await f.start()
    expect(initial.status).toBe('running')
    const [waiting] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, initial.id))
    expect(waiting!.modelState!.messages.at(-1)!.role).toBe('assistant')
    expect(waiting!.runExpiresAt).toBeNull()
    // 模拟设备长时间离线，而非延长或伪造模型租约。
    await testDb
      .update(agentTasks)
      .set({ createdAt: new Date(Date.now() - 900_000) })
      .where(eq(agentTasks.id, initial.id))
    expect((await new AgentTasksService(f.deps).get(f.actor.userId, initial.id)).status).toBe(
      'running',
    )
    const claim = await f.claim()
    expect((await f.finish(claim)).accepted).toBe(true)
    await Promise.all(
      Array.from({ length: 3 }, () =>
        new AgentTasksService(f.deps).get(f.actor.userId, initial.id),
      ),
    )
    await flushBackground()
    const done = await f.tasks.get(f.actor.userId, initial.id)
    expect(done.status).toBe('needs_input')
    expect(done.result!.text).toContain('实际工具结果')
    expect(done.result!.usage).toEqual({ inputTokens: 10, outputTokens: 14, totalTokens: 24 })
    expect(JSON.stringify(f.prompts[1])).toContain('本轮真实输入')
    expect(JSON.stringify(f.prompts[1])).toContain(claim.execution.toolCallId)
    expect(f.requests()).toBe(2)
    const executions = await testDb
      .select()
      .from(agentExecutions)
      .where(eq(agentExecutions.userId, f.actor.userId))
    expect(executions).toHaveLength(1)
    expect(await readFile(join(f.root, '输入.txt'), 'utf8')).toBe('本轮真实输入')
  }, 60_000)

  it('工具错误按原tool-result反馈，跨恢复连续3次失败停止，不把失败当成功', async () => {
    const operation: AgentLocalOperation = {
      type: 'read_file',
      path: '不存在.txt',
      offset: 0,
      length: 12_000,
    }
    const f = await setup([call(operation), call(operation), call(operation)])
    await f.start()
    for (let i = 0; i < 3; i++) {
      const claim = await f.claim()
      await f.finish(claim, true, `ENOENT 第${i + 1}次真实诊断`)
      const task = await f.resume()
      expect(task.status).toBe(i === 2 ? 'interrupted' : 'running')
      if (i === 2) expect(task.error).toContain('连续失败3次')
    }
    expect(JSON.stringify(f.prompts[1])).toContain('error-json')
    expect(JSON.stringify(f.prompts[1])).toContain('ENOENT 第1次')
    expect(f.requests()).toBe(3)
  }, 60_000)

  it('同批三张图找不到时，回传全部错误并允许模型纠正路径', async () => {
    const failedPaths = ['错目录/第1页.png', '错目录/第2页.png', '错目录/第3页.png']
    const calls = failedPaths.flatMap((path) => call({ type: 'read_image', path }).content)
    const f = await setup([
      response(calls, 'tool-calls'),
      call({ type: 'list_files', path: '.', offset: 0 }),
      final(),
    ])
    await f.start()
    for (const path of failedPaths) {
      expect(f.requests()).toBe(1)
      await f.finish(await f.claim(), true, `ENOENT ${path}`)
      await f.resume()
    }
    expect(f.requests()).toBe(2)
    const feedback = JSON.stringify(f.prompts[1])
    for (const path of failedPaths) expect(feedback).toContain(`ENOENT ${path}`)
    await f.finish(await f.claim())
    const done = await f.resume()
    expect(done.result?.status).toBe('completed')
    expect(done.activity.filter((item) => item.kind === 'tool_failed')).toHaveLength(3)
    expect(f.requests()).toBe(3)
  }, 60_000)

  it('成功重置跨步骤的错误计数，仍可继续完成文件修改', async () => {
    const operation: AgentLocalOperation = { type: 'list_files', path: '.', offset: 0 }
    const f = await setup([call(operation), call(operation), call(operation), final()])
    await f.start()
    await f.finish(await f.claim(), true, '第一次可恢复错误')
    await f.resume()
    await f.finish(await f.claim())
    await f.resume()
    await f.finish(await f.claim(), true, '成功之后的一次错误')
    const done = await f.resume()
    expect(done.status).toBe('needs_input')
    expect(f.requests()).toBe(4)
  }, 60_000)

  it.each([false, true])(
    '未知命令保留原始诊断且不续接模型，租约过期=%s',
    async (expired) => {
      const f = await setup([call({ type: 'run_command', command: 'Write-Output 测试命令' })])
      await f.start()
      const claim = await f.claim()
      if (expired)
        await testDb
          .update(agentExecutions)
          .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
          .where(eq(agentExecutions.id, claim.execution.id))
      const message = 'runner 重启后发现未完成步骤；未重放，已发生的影响与结果待核对'
      expect(
        await f.executions.result(f.identity, claim.execution.id, {
          receiptId: randomUUID(),
          attemptId: claim.attemptId,
          outcome: 'unknown',
          processesEnded: true,
          message,
          report: null,
        }),
      ).toEqual({ received: true, accepted: false })
      const task = await f.resume()
      expect(task.status).toBe('interrupted')
      expect(task.error).toContain(message)
      expect(f.requests()).toBe(1)
      expect((await f.executions.claim(f.identity)).claim).toBeNull()
      const execution = await f.executions.get(f.actor.userId, claim.execution.id)
      expect(execution.status).toBe('unknown')
      expect(execution.result).toBeNull()
      expect(execution.endedAt).not.toBeNull()
    },
    60_000,
  )

  it('停止先撤资格，已领取工具确认结束前保持待确认，回执后不再调用模型', async () => {
    const f = await setup([call({ type: 'run_command', command: 'Start-Sleep 600' })])
    await f.start()
    const claim = await f.claim()
    const stopping = await f.tasks.stop(f.actor.userId, f.input.requestId)
    expect(stopping.status).toBe('running')
    expect(stopping.error).toContain('等待设备确认')
    expect((await f.executions.get(f.actor.userId, claim.execution.id)).status).toBe(
      'stop_requested',
    )
    await f.executions.result(f.identity, claim.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim.attemptId,
      outcome: 'stopped',
      processesEnded: true,
      message: '本例为协议停止确认夹具，不冒充真实进程验收',
      report: null,
    })
    expect((await f.resume()).status).toBe('stopped')
    expect(f.requests()).toBe(1)
  }, 60_000)

  it('权限变化不得提升旧调用授权；模型不能用工具参数指定其他工作区', async () => {
    const f = await setup([call({ type: 'list_files', path: '.', offset: 0 }), final()])
    await f.start()
    await f.finish(await f.claim())
    await testDb
      .update(agentDevices)
      .set({
        capabilities: {
          ...f.capabilities,
          tools: {
            ...f.capabilities.tools,
            fileAccess: 'full-access',
            enforcement: 'unrestricted',
          },
        },
      })
      .where(eq(agentDevices.id, f.binding.device.id))
    const done = await f.resume()
    expect(done.status).toBe('failed')
    expect(done.error).toContain('权限已变化')
    expect(f.requests()).toBe(1)
  }, 60_000)

  // 完整分页与重复上传实测137次HTTP请求，单独容纳远端库的延迟变化。
  it('日志按原字节幂等、拒绝跳游标及其他账号，结束后仍可完整续读', async () => {
    const f = await setup([call({ type: 'list_files', path: '.', offset: 0 }), final()])
    await f.start()
    const claim = await f.claim()
    const bytes = Buffer.from('真实输出行\n'.repeat(9_000))
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
      const input = {
        attemptId: claim.attemptId,
        stream: 'stdout' as const,
        offset,
        data: bytes.subarray(offset, offset + 32_768).toString('base64'),
      }
      await f.executions.appendOutput(f.identity, claim.execution.id, input)
      await f.executions.appendOutput(f.identity, claim.execution.id, input)
    }
    await expect(
      f.executions.appendOutput(f.identity, claim.execution.id, {
        attemptId: claim.attemptId,
        stream: 'stderr',
        offset: 1,
        data: Buffer.from('x').toString('base64'),
      }),
    ).rejects.toThrow('日志游标')
    const other = await createTestActor()
    actors.push(other)
    await expect(
      f.executions.output(other.userId, claim.execution.id, 'stdout', 0),
    ).rejects.toThrow('不存在')
    await f.finish(claim, false, '真实日志已产生', { stdout: bytes.length, stderr: 0 })
    const parts: Buffer[] = []
    let offset = 0
    while (true) {
      const page = await f.executions.output(f.actor.userId, claim.execution.id, 'stdout', offset)
      parts.push(Buffer.from(page.data, 'base64'))
      offset = page.nextOffset
      if (page.complete) break
    }
    expect(Buffer.concat(parts)).toEqual(bytes)
    await f.resume()
    const [row] = await testDb
      .select({ count: sql<number>`count(*)::int` })
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, other.userId)))
    expect(row!.count).toBe(0)
  }, 120_000)
})
