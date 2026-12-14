import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, sql } from 'drizzle-orm'
import { agentQueryResponseSchema, reviseAgentAutomationDraftSchema } from '@tm/shared/contracts'
import type {
  AgentAutomationDefinition,
  CreateAgentAutomation,
  AgentLocalOperation,
} from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import {
  agentArtifacts,
  agentAutomationRules,
  agentAutomationRuns,
  agentDevices,
  agentExecutions,
  agentTasks,
  agentWorkItems,
} from '../src/db/schema.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentUploadsService } from '../src/services/agent/uploads.js'
import { CredentialsService } from '../src/services/credentials.js'
import { createReadTools } from '../src/services/agent/readTools.js'
import { AgentMemoryService } from '../src/services/agent/memory.js'
import { AgentAutomationDraftsService } from '../src/services/agent/automationDrafts.js'
import { automaticTools } from '../src/services/agent/automationPolicy.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

type Options = Parameters<MockLanguageModelV4['doGenerate']>[0]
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
const final = () => response([{ type: 'text', text: '本轮读取结束，需要用户补充下一步要求。' }])
const localCall = (operation: AgentLocalOperation = { type: 'list_files', path: '.', offset: 0 }) =>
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
const actors: TestActor[] = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(async () => {
  await flushBackground()
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
}, 60_000)

async function setup(generate: (options: Options) => Promise<Reply> = async () => final()) {
  const actor = await createTestActor()
  actors.push(actor)
  const requests: Options[] = []
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      requests.push(options)
      return generate(options)
    },
  })
  const deps = makeTestDeps(testDb, { agentModel: model })
  await new CredentialsService(deps).putAi(actor.userId, {
    apiKey: 'automation-test-not-a-real-key',
  })
  const capabilities = {
    protocolVersion: 1 as const,
    platform: 'win32' as const,
    runnerVersion: 'automation-protocol-fixture',
    programs: [{ name: 'node', version: process.version, path: process.execPath }],
    workspaces: [
      {
        id: randomUUID(),
        path: 'D:\\tm-automation-protocol-fixture',
        available: true,
        reason: null,
      },
    ],
    tools: {
      fileAccess: 'workspace-write' as const,
      approval: 'ask' as const,
      executor: 'windows-job' as const,
      enforcement: 'partial' as const,
    },
  }
  const devices = new AgentDevicesService(deps)
  const binding = await devices.register(actor.userId, {
    name: '自动任务协议测试设备',
    kind: 'local',
    capabilities,
  })
  const identity = await devices.authenticate(`Bearer ${binding.token}`)
  const automations = new AgentAutomationsService(deps)
  const tasks = new AgentTasksService(deps)
  const executions = new AgentExecutionsService(deps)
  const input = (overrides: Partial<AgentAutomationDefinition> = {}): CreateAgentAutomation => ({
    id: randomUUID(),
    definition: {
      sourceText: '在指定设备上线后读取我的资料，先不要上传或提交。',
      instruction: '读取我的资料，需要更多要求时直接说明。',
      startAt: new Date(Date.now() - 60_000).toISOString(),
      startBefore: null,
      executionTarget: { deviceId: binding.device.id, workspaceId: capabilities.workspaces[0]!.id },
      allowedAction: 'prepare_local',
      modelSteps: 8,
      ...overrides,
    },
  })
  const tick = async () => {
    await automations.tick({ userId: actor.userId })
    await flushBackground()
    await automations.tick({ userId: actor.userId })
  }
  return {
    actor,
    deps,
    requests,
    capabilities,
    devices,
    binding,
    identity,
    automations,
    tasks,
    executions,
    input,
    tick,
  }
}

describe.skipIf(!hasDatabase)('对话自动规则草稿', () => {
  async function draftFixture(memoryContent?: string) {
    const proposal = {
      instruction: '读取材料并生成报告',
      outputPath: '报告.docx',
      startAt: new Date(Date.now() + 86_400_000).toISOString(),
      startBefore: null,
      modelSteps: 32,
    }
    let step = 0
    const f = await setup(async () =>
      step++ === 0
        ? response(
            [
              {
                type: 'tool-call',
                toolCallId: randomUUID(),
                toolName: 'set_automation_draft',
                input: JSON.stringify(proposal),
              },
            ],
            'tool-calls',
          )
        : final(),
    )
    if (memoryContent) await accountMemory(f, memoryContent)
    const message = '明天开始，读取材料并生成报告.docx，最多32轮'
    const task = await f.tasks.start(f.actor.userId, {
      requestId: randomUUID(),
      message,
      mode: 'execute',
      executionTarget: f.input().definition.executionTarget,
    })
    expect(task.error).toBeNull()
    expect(task.automation?.draft.definition.sourceText).toBe(message)
    expect(task.automation?.draft.definition.modelSteps).toBe(32)
    expect(task.automation?.draft.target.workspace.path).toBe(f.capabilities.workspaces[0]!.path)
    return { ...f, task, drafts: new AgentAutomationDraftsService(f.deps) }
  }

  it('草稿刷新可读且不调度；开启及响应丢失重试复用同一规则，无新增模型调用', async () => {
    const f = await draftFixture()
    const draft = f.task.automation!.draft
    expect((await f.automations.list(f.actor.userId)).rules).toHaveLength(0)
    expect((await f.tasks.get(f.actor.userId, f.task.id)).automation!.draft).toEqual(draft)
    const calls = f.requests.length
    await f.drafts.confirm(f.actor.userId, f.task.id, draft.id)
    await f.drafts.confirm(f.actor.userId, f.task.id, draft.id)
    const current = await f.tasks.get(f.actor.userId, f.task.id)
    expect(current.automation!.saved!.rule.id).toBe(draft.id)
    expect(current.automation!.saved!.runs).toHaveLength(1)
    expect(f.requests).toHaveLength(calls)
    expect((await f.automations.list(f.actor.userId)).rules).toHaveLength(1)
    await f.tasks.start(f.actor.userId, {
      requestId: randomUUID(),
      message: '刚才那条自动规则，先看看当前情况',
      mode: 'preview',
      executionTarget: null,
    })
    const prompt = JSON.stringify(f.requests.at(-1)!.prompt)
    expect(prompt).toContain(JSON.stringify(`"draftId":"${draft.id}"`).slice(1, -1))
    expect(prompt).toContain(JSON.stringify(`"ruleId":"${draft.id}"`).slice(1, -1))
  })

  it('在新回复显示已有规则，用户从该处撤销并刷新看到回执', async () => {
    let ruleId: string
    let step = 0
    const f = await setup(async () =>
      step++ === 0
        ? response(
            [
              {
                type: 'tool-call',
                toolCallId: randomUUID(),
                toolName: 'show_automation_controls',
                input: JSON.stringify({ ruleId }),
              },
            ],
            'tool-calls',
          )
        : final(),
    )
    const input = f.input({ startAt: new Date(Date.now() + 3_600_000).toISOString() })
    ruleId = input.id
    await f.automations.create(f.actor.userId, input)
    const task = await f.tasks.start(f.actor.userId, {
      requestId: randomUUID(),
      message: '以后不用自动写那份报告了。',
      mode: 'preview',
    })
    expect(task.error).toBeNull()
    expect(task.automation?.saved?.rule).toMatchObject({ id: ruleId, revokedAt: null })
    expect((await f.automations.list(f.actor.userId)).rules).toHaveLength(1)
    expect((await f.tasks.get(f.actor.userId, task.id)).automation?.draft.id).toBe(ruleId)
    const app = createApp(f.deps)
    const revoke = () => app.request(`/api/v1/agent/automations/${ruleId}/revoke`, {
      method: 'POST',
      headers: f.actor.headers,
    })
    expect((await revoke()).status).toBe(200)
    expect((await revoke()).status).toBe(200)
    const refreshed = await f.tasks.get(f.actor.userId, task.id)
    expect(refreshed.automation?.saved?.rule.revokedAt).toEqual(expect.any(String))
    expect(refreshed.automation?.saved?.runs[0]?.status).toBe('revoked')
    expect(f.requests).toHaveLength(2)
  })

  it('原位修改幂等，旧草稿不能开启，来源原话与设备不能伪造', async () => {
    const f = await draftFixture()
    const draft = f.task.automation!.draft
    const input = {
      id: randomUUID(),
      clientUpdatedAt: f.task.updatedAt,
      definition: { ...draft.definition, outputPath: '新版.docx' },
    }
    expect(
      reviseAgentAutomationDraftSchema.safeParse({
        ...input,
        definition: { ...input.definition, outputPath: undefined },
      }).success,
    ).toBe(false)
    await f.drafts.revise(f.actor.userId, f.task.id, input)
    await f.drafts.revise(f.actor.userId, f.task.id, input)
    await expect(f.drafts.confirm(f.actor.userId, f.task.id, draft.id)).rejects.toThrow(
      '草稿已修订',
    )
    await expect(
      f.drafts.revise(f.actor.userId, f.task.id, {
        ...input,
        id: randomUUID(),
        definition: { ...input.definition, sourceText: '伪造授权' },
      }),
    ).rejects.toThrow('来源与设备')
    await f.drafts.confirm(f.actor.userId, f.task.id, input.id)
    expect((await f.automations.get(f.actor.userId, input.id)).rule.definition.outputPath).toBe(
      '新版.docx',
    )
  })

  it('新版草稿不撤销现行规则；确认新版后替换，前序版本保留', async () => {
    const f = await draftFixture()
    const draft = f.task.automation!.draft
    await f.drafts.confirm(f.actor.userId, f.task.id, draft.id)
    const current = await f.tasks.get(f.actor.userId, f.task.id)
    const id = randomUUID()
    await f.drafts.revise(f.actor.userId, f.task.id, {
      id,
      clientUpdatedAt: current.updatedAt,
      definition: { ...draft.definition, outputPath: draft.definition.outputPath!, modelSteps: 64 },
    })
    expect((await f.automations.get(f.actor.userId, draft.id)).rule.revokedAt).toBeNull()
    await f.drafts.confirm(f.actor.userId, f.task.id, id)
    expect((await f.automations.get(f.actor.userId, draft.id)).rule.revokedAt).not.toBeNull()
    const saved = await f.automations.get(f.actor.userId, id)
    expect(saved.rule.previousId).toBe(draft.id)
    expect(saved.rule.version).toBe(2)
    expect(
      (await f.tasks.get(f.actor.userId, f.task.id)).activity.some(
        (entry) => entry.label === '自动规则草稿已修订',
      ),
    ).toBe(true)
  })

  it('设备权限变化和停止阻止开启；跨账号不能读取草稿', async () => {
    const f = await draftFixture()
    const other = await createTestActor()
    actors.push(other)
    const id = f.task.automation!.draft.id
    await expect(f.drafts.confirm(other.userId, f.task.id, id)).rejects.toThrow('自动规则草稿')
    await f.executions.heartbeat(f.identity, {
      ...f.capabilities,
      tools: { ...f.capabilities.tools, approval: 'never' },
    })
    await expect(f.drafts.confirm(f.actor.userId, f.task.id, id)).rejects.toThrow(
      '目录或权限已变化',
    )
    await f.executions.heartbeat(f.identity, f.capabilities)
    await testDb.update(agentTasks).set({ status: 'stopped' }).where(eq(agentTasks.id, f.task.id))
    await expect(f.drafts.confirm(f.actor.userId, f.task.id, id)).rejects.toThrow()
    expect((await f.automations.list(f.actor.userId)).rules).toHaveLength(0)
  })

  it.each(['新增', '修订'])('%s适用约定后，旧草稿不能原位修订或开启', async (kind) => {
    const f = await draftFixture(kind === '修订' ? '报告正文使用中文。' : undefined)
    const previous = (
      await new AgentMemoryService(f.deps).list(f.actor.userId, {
        kind: 'account',
        offset: 0,
      })
    ).memories[0]
    await accountMemory(
      f,
      '报告正文使用英文。',
      previous ? { id: previous.id, version: previous.version } : undefined,
    )
    const draft = f.task.automation!.draft
    await expect(
      f.drafts.revise(f.actor.userId, f.task.id, {
        id: randomUUID(),
        clientUpdatedAt: f.task.updatedAt,
        definition: { ...draft.definition, outputPath: '新版.docx' },
      }),
    ).rejects.toThrow('适用约定已变化')
    await expect(f.drafts.confirm(f.actor.userId, f.task.id, draft.id)).rejects.toThrow('适用约定')
    expect((await f.automations.list(f.actor.userId)).rules).toHaveLength(0)
    expect((await f.tasks.get(f.actor.userId, f.task.id)).automation!.draft).toEqual(draft)
  })

  it('HTTP要求登录、校验完整草稿并回读真实撤销状态', async () => {
    const f = await draftFixture()
    const app = createApp(f.deps)
    const path = `/api/v1/agent/tasks/${f.task.id}/automation/open`
    expect((await app.request(path, { method: 'POST' })).status).toBe(401)
    const result = await app.request(path, {
      method: 'POST',
      headers: {
        ...f.actor.headers,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ draftId: f.task.automation!.draft.id }),
    })
    expect(result.status).toBe(200)
    await flushBackground()
    await f.automations.revoke(f.actor.userId, f.task.automation!.draft.id)
    const current = await f.tasks.get(f.actor.userId, f.task.id)
    expect(current.automation!.saved!.rule.revokedAt).not.toBeNull()
    expect(current.automation!.saved!.runs[0]!.status).toBe('revoked')
  })
})

it('自动执行不能递归生成新规则草稿', () => {
  expect(
    automaticTools({ set_automation_draft: {}, show_automation_controls: {}, local_tool: {} }),
  ).toEqual({ local_tool: {} })
})

/** 约定通过独立对话保存，模拟另一入口的修改，不直接改写记忆表。 */
async function accountMemory(
  f: Awaited<ReturnType<typeof setup>>,
  content: string,
  replace?: { id: string; version: number },
) {
  const message = `以后记住，${content}`
  const model = new MockLanguageModelV4({
    doGenerate: [
      response(
        [
          {
            type: 'tool-call',
            toolCallId: randomUUID(),
            toolName: 'remember',
            input: JSON.stringify({
              scope: { kind: 'account', key: '' },
              topic: '自动规则记忆回归',
              content,
              sourceQuote: message,
              ...(replace ? { replace } : {}),
            }),
          },
        ],
        'tool-calls',
      ),
      final(),
    ],
  })
  const task = await new AgentTasksService({ ...f.deps, agentModel: model }).start(f.actor.userId, {
    requestId: randomUUID(),
    message,
    mode: 'preview',
  })
  expect(task.status, task.error ?? '').toBe('needs_input')
  const page = await new AgentMemoryService(f.deps).list(f.actor.userId, {
    kind: 'account',
    offset: 0,
  })
  const memory = page.memories.find((item) => item.topic === '自动规则记忆回归')!
  expect(memory.content).toBe(content)
  return memory
}

describe.skipIf(!hasDatabase)('自动规则：真实数据库，模型与设备回执为协议夹具', () => {
  it('对话查询只返回有界索引，按游标读全授权和等待状态，不触发执行且隔离账号', async () => {
    const f = await setup()
    const input = f.input({
      sourceText: '用户原话\\\n'.repeat(1_000),
      instruction: '完整要求\\\n'.repeat(1_000),
      startAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const created = await f.automations.create(f.actor.userId, input)
    const [template] = await testDb
      .select()
      .from(agentAutomationRules)
      .where(eq(agentAutomationRules.id, input.id))
    await testDb.insert(agentAutomationRules).values(
      Array.from({ length: 20 }, () => {
        const id = randomUUID()
        return { ...template!, id, familyId: id }
      }),
    )
    const tools = createReadTools(f.deps, f.actor.userId, new Date(), () => {})
    const options = { toolCallId: 'automation-query', messages: [], context: {} }
    const first = await tools.list_automations.execute!({ offset: 0 }, options)
    if (!('rules' in first)) throw new Error('查询应返回单份规则索引')
    const second = await tools.list_automations.execute!({ offset: first.nextOffset! }, options)
    if (!('rules' in second)) throw new Error('查询应返回单份规则索引')
    expect(first.rules).toHaveLength(20)
    expect(first.nextOffset).toBe(20)
    expect(second.rules).toHaveLength(1)
    expect(second.nextOffset).toBeNull()
    expect(first.rules.every((rule) => rule.detailsOmitted)).toBe(true)
    expect(JSON.stringify(first).length).toBeLessThan(24_000)
    expect(JSON.stringify(first)).not.toContain('用户原话')
    expect(first.rules.every((rule) => rule.instructionPreview.length === 160)).toBe(true)
    let offset: number | null = 0
    let content = ''
    let pages = 0
    let capturedAt: string | null = null
    while (offset !== null) {
      const page = await tools.read_automation.execute!({ id: input.id, offset }, options)
      if (!('content' in page)) throw new Error('查询应返回单份规则正文')
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(22_000)
      expect(page.offset).toBe(content.length)
      if (capturedAt === null) {
        capturedAt = page.capturedAt
        await testDb
          .update(agentAutomationRuns)
          .set({ reason: '分页期间调度状态已经更新' })
          .where(eq(agentAutomationRuns.id, created.runs[0]!.id))
      }
      expect(page.capturedAt).toBe(capturedAt)
      content += page.content
      offset = page.nextOffset
      if (++pages > 10) throw new Error('规则正文分页没有前进')
    }
    expect(pages).toBeGreaterThan(1)
    expect(JSON.parse(content)).toEqual(created)
    expect(JSON.parse(content).runs[0]).toMatchObject({
      status: 'waiting',
      reason: '等待触发时间',
      startedAt: null,
    })
    await expect(
      tools.read_automation.execute!({ id: input.id, offset: content.length + 1 }, options),
    ).rejects.toThrow('规则读取位置超过总长度')
    const other = await createTestActor()
    actors.push(other)
    const otherTools = createReadTools(f.deps, other.userId, new Date(), () => {})
    expect(await otherTools.list_automations.execute!({ offset: 0 }, options)).toEqual({
      rules: [],
      nextOffset: null,
    })
    await expect(
      otherTools.read_automation.execute!({ id: input.id, offset: 0 }, options),
    ).rejects.toThrow('自动规则')
    expect(f.requests).toHaveLength(0)
    const refreshed = await tools.read_automation.execute!({ id: input.id, offset: 0 }, options)
    if (!('content' in refreshed)) throw new Error('查询应返回单份规则正文')
    let refreshedContent = refreshed.content
    offset = refreshed.nextOffset
    while (offset !== null) {
      const page = await tools.read_automation.execute!({ id: input.id, offset }, options)
      if (!('content' in page)) throw new Error('查询应返回单份规则正文')
      refreshedContent += page.content
      offset = page.nextOffset
    }
    expect(JSON.parse(refreshedContent).runs[0].reason).toBe('分页期间调度状态已经更新')
    expect((await f.automations.get(f.actor.userId, input.id)).runs[0]).toMatchObject({
      status: 'waiting',
      reason: '分页期间调度状态已经更新',
      startedAt: null,
    })
  }, 60_000)

  it('对话HTTP模型循环先查索引再读真实规则，返回等待原因且不启动自动任务', async () => {
    let ruleId = ''
    let step = 0
    const f = await setup(async ({ prompt, tools }) => {
      expect(tools?.map((tool) => tool.name)).toContain('list_automations')
      expect(tools?.map((tool) => tool.name)).toContain('read_automation')
      step++
      if (step === 2) expect(JSON.stringify(prompt.at(-1))).toContain(ruleId)
      if (step === 3) {
        expect(JSON.stringify(prompt.at(-1))).toContain('等待触发时间')
        return response([{ type: 'text', text: '有一条规则，尚未到触发时间，正在等待。' }])
      }
      if (step > 3) throw new Error('查询不应重复调用模型或启动自动规则')
      return response(
        [
          {
            type: 'tool-call',
            toolCallId: randomUUID(),
            toolName: step === 1 ? 'list_automations' : 'read_automation',
            input: JSON.stringify(step === 1 ? { offset: 0 } : { id: ruleId, offset: 0 }),
          },
        ],
        'tool-calls',
      )
    })
    const saved = await f.automations.create(
      f.actor.userId,
      f.input({ startAt: new Date(Date.now() + 3_600_000).toISOString() }),
    )
    ruleId = saved.rule.id
    const res = await createApp(f.deps).request('/api/v1/agent/query', {
      method: 'POST',
      headers: { ...f.actor.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: '有哪些自动规则，为什么还在等？只查询。' }),
    })
    const raw = await res.json()
    expect(res.status, JSON.stringify(raw)).toBe(200)
    const body = agentQueryResponseSchema.parse(raw)
    expect(body.text).toContain('等待')
    expect(body.tools.map((tool) => tool.name)).toEqual(['list_automations', 'read_automation'])
    expect(f.requests).toHaveLength(3)
    expect((await f.automations.get(f.actor.userId, ruleId)).runs).toEqual(saved.runs)
    expect(
      await testDb.select().from(agentTasks).where(eq(agentTasks.userId, f.actor.userId)),
    ).toEqual([])
  }, 60_000)

  it('未到期及读取记录不调用模型；重复登记复用实例，同标识不可改变要求', async () => {
    const f = await setup()
    const input = f.input({ startAt: new Date(Date.now() + 3_600_000).toISOString() })
    const first = await f.automations.create(f.actor.userId, input)
    const again = await f.automations.create(f.actor.userId, input)
    expect(again.runs.map((run) => run.id)).toEqual(first.runs.map((run) => run.id))
    await f.tick()
    expect((await f.automations.get(f.actor.userId, input.id)).runs[0]).toMatchObject({
      status: 'waiting',
      reason: '等待触发时间',
      startedAt: null,
    })
    expect(f.requests).toHaveLength(0)
    await expect(
      f.automations.create(f.actor.userId, {
        ...input,
        definition: { ...input.definition, instruction: '换一个要求' },
      }),
    ).rejects.toThrow('同一规则请求标识')
    await expect(
      f.tasks.start(f.actor.userId, {
        requestId: first.runs[0]!.id,
        message: input.definition.instruction,
        mode: 'preview',
        conversationId: first.rule.conversationId,
        executionTarget: input.definition.executionTarget,
      }),
    ).rejects.toThrow('原规则要求')
    expect(f.requests).toHaveLength(0)
  }, 60_000)

  it.each([undefined, '交付/自动摘要.txt'])(
    '设备离线时零模型调用；上线后并发扫描、重复心跳均只启动一次（输出=%s）',
    async (outputPath) => {
      const f = await setup()
      const input = f.input({ ...(outputPath ? { outputPath } : {}) })
      const saved = await f.automations.create(f.actor.userId, input)
      await testDb
        .update(agentDevices)
        .set({ lastSeenAt: new Date(0) })
        .where(eq(agentDevices.id, f.binding.device.id))
      await f.tick()
      expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]).toMatchObject({
        status: 'waiting',
        reason: '等待指定设备上线',
      })
      expect(f.requests).toHaveLength(0)
      await f.executions.heartbeat(f.identity, f.capabilities)
      await Promise.all([
        f.automations.tick({ userId: f.actor.userId }),
        f.automations.tick({ userId: f.actor.userId }),
      ])
      await flushBackground()
      await f.executions.heartbeat(f.identity, f.capabilities)
      await f.tick()
      expect(f.requests).toHaveLength(1)
      expect(
        (await testDb.select().from(agentTasks).where(eq(agentTasks.userId, f.actor.userId))).map(
          (row) => row.id,
        ),
      ).toEqual([saved.runs[0]!.id])
      expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]!.status).toBe(
        'finished',
      )
      const task = await f.tasks.get(f.actor.userId, saved.runs[0]!.id)
      expect(task.status).toBe('needs_input')
      expect(task.messages).toEqual([
        expect.objectContaining({ role: 'assistant', text: '本轮读取结束，需要用户补充下一步要求。' }),
      ])
      const history = await f.tasks.conversation(f.actor.userId, {
        conversationId: saved.rule.conversationId,
      })
      expect(history.tasks[0]!.messages).toEqual(task.messages)
      const [stored] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, task.id))
      expect(stored?.messages[0]?.text).toBe(
        input.definition.instruction + (outputPath ? `\n输出位置：${outputPath}` : ''),
      )
      if (outputPath) expect(JSON.stringify(f.requests[0]!.prompt)).toContain(outputPath)
      expect(task.activity.some((entry) => entry.label === '按已保存的自动规则开始处理')).toBe(true)
      const toolNames = f.requests[0]!.tools!.map((tool) => tool.name)
      expect(toolNames).toContain('local_tool')
      for (const name of [
        'continue_work_item',
        'remember',
        'forget_memory',
        'set_event_plan',
        'delete_assignment_material',
        'get_feishu_settings',
        'list_feishu_groups',
        'prepare_feishu_subscription',
      ])
        expect(toolNames).not.toContain(name)
    },
    60_000,
  )

  it('启动预留后服务中断，仍用同一实例标识建立任务', async () => {
    const f = await setup()
    const saved = await f.automations.create(f.actor.userId, f.input())
    await testDb
      .update(agentAutomationRuns)
      .set({ status: 'starting', startedAt: new Date() })
      .where(eq(agentAutomationRuns.id, saved.runs[0]!.id))
    await f.tick()
    await f.tick()
    expect(f.requests).toHaveLength(1)
    expect((await f.tasks.get(f.actor.userId, saved.runs[0]!.id)).id).toBe(saved.runs[0]!.id)
  }, 60_000)

  it('设备等待期间另一入口修订约定，真正开始时采用最新共享版本', async () => {
    const content = '报告解释使用简体中文，并保留完整来源。'
    const f = await setup(async ({ prompt }) => {
      expect(JSON.stringify(prompt)).toContain(content)
      return final()
    })
    const saved = await f.automations.create(f.actor.userId, f.input())
    await testDb
      .update(agentDevices)
      .set({ lastSeenAt: new Date(0) })
      .where(eq(agentDevices.id, f.binding.device.id))
    await f.tick()
    const original = await accountMemory(f, '报告解释使用英文。')
    const updated = await accountMemory(f, content, { id: original.id, version: original.version })
    await f.tick()
    expect(f.requests).toHaveLength(0)
    await f.executions.heartbeat(f.identity, f.capabilities)
    await f.tick()
    const task = await f.tasks.get(f.actor.userId, saved.runs[0]!.id)
    expect(task.status).toBe('needs_input')
    expect(task.memoryVersions).toEqual([{ id: updated.id, version: updated.version }])
    expect(updated.version).toBe(2)
    expect(f.requests).toHaveLength(1)
  }, 60_000)

  it('文件步骤执行中新增共同约定会停止旧步骤，迟到结果不发布也不重跑', async () => {
    const operation = { type: 'publish_file' as const, path: '交付.txt', contentType: 'text/plain' }
    const f = await setup(async () => localCall(operation))
    const saved = await f.automations.create(f.actor.userId, f.input())
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    const { claim } = await f.executions.claim(f.identity)
    expect(claim).not.toBeNull()
    await accountMemory(f, '今后的交付都要附来源说明。')
    expect(
      (await f.executions.renew(f.identity, claim!.execution.id, claim!.attemptId)).control,
    ).toBe('stop')
    const receipt = await f.executions.result(f.identity, claim!.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim!.attemptId,
      outcome: 'succeeded',
      processesEnded: true,
      message: '旧约定的迟到完成回执',
      report: f.capabilities,
      toolResult: {
        type: 'publish_file',
        value: { size: 0, sha256: createHash('sha256').digest('hex') },
      },
      logBytes: { stdout: 0, stderr: 0 },
    })
    expect(receipt.accepted).toBe(false)
    await f.tick()
    expect((await f.tasks.get(f.actor.userId, saved.runs[0]!.id)).status).toBe('interrupted')
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]!.status).toBe(
      'interrupted',
    )
    expect(
      await testDb.select().from(agentArtifacts).where(eq(agentArtifacts.userId, f.actor.userId)),
    ).toEqual([])
    await f.tick()
    expect(f.requests).toHaveLength(1)
  }, 60_000)

  it('目录不可达、路径改变或权限改变均等待；恢复原授权才开始', async () => {
    const f = await setup()
    const saved = await f.automations.create(f.actor.userId, f.input())
    const original = f.capabilities.workspaces[0]!
    for (const changed of [
      {
        ...f.capabilities,
        workspaces: [{ ...original, available: false, reason: '夹具目录不可达' }],
      },
      { ...f.capabilities, workspaces: [{ ...original, path: 'D:\\另一个目录' }] },
      { ...f.capabilities, tools: { ...f.capabilities.tools, fileAccess: 'full-access' as const } },
    ]) {
      await f.executions.heartbeat(f.identity, changed)
      await f.tick()
      expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]).toMatchObject({
        status: 'waiting',
        reason: '等待工作区可达且权限与原授权一致',
      })
      expect(f.requests).toHaveLength(0)
    }
    await f.executions.heartbeat(f.identity, f.capabilities)
    await f.tick()
    expect(f.requests).toHaveLength(1)
  }, 90_000)

  it('超出最晚开始时间不补跑，未开始规则撤销后不调用模型', async () => {
    const f = await setup()
    const expired = await f.automations.create(
      f.actor.userId,
      f.input({
        startAt: new Date(Date.now() - 120_000).toISOString(),
        startBefore: new Date(Date.now() - 60_000).toISOString(),
      }),
    )
    const revoked = await f.automations.create(f.actor.userId, f.input())
    await f.automations.revoke(f.actor.userId, revoked.rule.id)
    await Promise.all([f.tick(), f.tick()])
    expect((await f.automations.get(f.actor.userId, expired.rule.id)).runs[0]).toMatchObject({
      status: 'expired',
      startedAt: null,
    })
    expect((await f.automations.get(f.actor.userId, revoked.rule.id)).runs[0]).toMatchObject({
      status: 'revoked',
      startedAt: null,
    })
    expect(f.requests).toHaveLength(0)
    const notice = await f.tasks.conversation(f.actor.userId, {
      conversationId: expired.rule.conversationId,
    })
    expect(notice.tasks).toHaveLength(1)
    expect(notice.tasks[0]).toMatchObject({
      status: 'needs_input',
      result: null,
      messages: [
        {
          requestId: expired.runs[0]!.id,
          role: 'assistant',
          text: expect.stringContaining('本次未执行'),
        },
      ],
    })
    expect(notice.tasks[0]!.messages[0]!.text).toContain(expired.rule.definition.instruction)
    await f.tick()
    expect(
      await f.tasks.conversation(f.actor.userId, { conversationId: expired.rule.conversationId }),
    ).toEqual(notice)
    expect(f.requests).toHaveLength(0)
  }, 60_000)

  it('修订创建不可变版本链，旧版本不能分叉覆盖新的有效版本', async () => {
    const f = await setup()
    const first = await f.automations.create(f.actor.userId, f.input())
    const secondInput = { ...f.input({ instruction: '第二版要求' }), previousId: first.rule.id }
    const second = await f.automations.create(f.actor.userId, secondInput)
    expect(second.rule).toMatchObject({
      familyId: first.rule.id,
      previousId: first.rule.id,
      version: 2,
    })
    const old = await f.automations.get(f.actor.userId, first.rule.id)
    expect(old.rule.revokedAt).not.toBeNull()
    expect(old.runs[0]!.status).toBe('revoked')
    await expect(
      f.automations.create(f.actor.userId, { ...f.input(), previousId: first.rule.id }),
    ).rejects.toThrow('最新版本')
    expect((await f.automations.get(f.actor.userId, second.rule.id)).rule.revokedAt).toBeNull()
    await f.tick()
    expect(f.requests).toHaveLength(1)
    expect(JSON.stringify(f.requests[0]!.prompt)).toContain('第二版要求')
  }, 60_000)

  it('模型执行中撤销，释放迟到回答也不能发布；不会再次启动', async () => {
    const entered = gate()
    const release = gate()
    const f = await setup(async () => {
      entered.resolve()
      await release.promise
      return response([{ type: 'text', text: '不应发布的迟到回答' }])
    })
    const saved = await f.automations.create(f.actor.userId, f.input())
    try {
      await f.automations.tick({ userId: f.actor.userId })
      await entered.promise
      await f.automations.revoke(f.actor.userId, saved.rule.id)
    } finally {
      release.resolve()
    }
    await flushBackground()
    await f.tick()
    const task = await f.tasks.get(f.actor.userId, saved.runs[0]!.id)
    expect(task.status).toBe('stopped')
    expect(task.result).toBeNull()
    expect(JSON.stringify(task.messages)).not.toContain('不应发布的迟到回答')
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]!.status).toBe('revoked')
    expect(f.requests).toHaveLength(1)
  }, 60_000)

  it('开工检查后、写入对话前撤销规则，迟到的开工请求不留下任务或事项', async () => {
    const f = await setup()
    const saved = await f.automations.create(f.actor.userId, f.input())
    const run = saved.runs[0]!
    const entered = gate()
    const release = gate()
    const attachments = vi
      .spyOn(AgentUploadsService.prototype, 'attachments')
      .mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        return []
      })
    const pending = f.automations.tick({ userId: f.actor.userId })
    try {
      await entered.promise
      await f.automations.revoke(f.actor.userId, saved.rule.id)
    } finally {
      release.resolve()
      attachments.mockRestore()
    }
    await expect(pending).resolves.toEqual({ checked: 1 })
    await flushBackground()
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]?.status).toBe('revoked')
    expect(await testDb.select().from(agentTasks).where(eq(agentTasks.id, run.id))).toEqual([])
    expect(await testDb.select().from(agentWorkItems).where(eq(agentWorkItems.id, run.id))).toEqual(
      [],
    )
    expect(f.requests).toHaveLength(0)
  }, 60_000)

  it('旧版只登记了工作事项就中断，恢复调度后复用原事项', async () => {
    const f = await setup()
    const saved = await f.automations.create(f.actor.userId, f.input())
    const run = saved.runs[0]!
    await testDb.insert(agentWorkItems).values({
      id: run.id,
      userId: f.actor.userId,
      conversationId: saved.rule.conversationId,
      goal: saved.rule.definition.instruction,
    })
    await f.tick()
    const [task] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, run.id))
    expect(task).toMatchObject({ workItemId: run.id, conversationId: saved.rule.conversationId })
    expect(f.requests).toHaveLength(1)
  }, 60_000)

  it('模型步骤预算跨工具等待累计，用尽后保留原回执且不再次调用模型', async () => {
    const f = await setup(async () => localCall())
    const saved = await f.automations.create(f.actor.userId, f.input({ modelSteps: 1 }))
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    const { claim } = await f.executions.claim(f.identity)
    expect(claim).not.toBeNull()
    const receipt = await f.executions.result(f.identity, claim!.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim!.attemptId,
      outcome: 'succeeded',
      processesEnded: true,
      message: '协议夹具，不代表执行过真实本机文件操作',
      report: f.capabilities,
      toolResult: { type: 'list_files', value: { entries: [], nextOffset: null } },
      logBytes: { stdout: 0, stderr: 0 },
    })
    expect(receipt.accepted).toBe(true)
    await f.tick()
    const task = await f.tasks.get(f.actor.userId, saved.runs[0]!.id)
    expect(task.status).toBe('failed')
    expect(task.error).toContain('模型步骤预算已用尽')
    const [stored] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, task.id))
    expect(stored!.modelState).toMatchObject({
      stepOffset: 1,
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    })
    expect(f.requests).toHaveLength(1)
    expect((await f.executions.get(f.actor.userId, claim!.execution.id)).status).toBe('succeeded')
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]!.status).toBe(
      'interrupted',
    )
    await expect(
      f.tasks.continue(f.actor.userId, task.id, {
        requestId: randomUUID(),
        message: '换要求',
        mode: 'execute',
      }),
    ).rejects.toThrow('自动运行保留原规则')
  }, 60_000)

  it('前一步结果未知且进程未确认结束时等待，确认结束后才能开始', async () => {
    let calls = 0
    const f = await setup(async () => (calls++ === 0 ? localCall() : final()))
    await f.tasks.start(f.actor.userId, {
      requestId: randomUUID(),
      message: '手动读取协议夹具',
      mode: 'preview',
      executionTarget: f.input().definition.executionTarget,
    })
    await flushBackground()
    const { claim } = await f.executions.claim(f.identity)
    expect(claim).not.toBeNull()
    await testDb
      .update(agentExecutions)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(agentExecutions.id, claim!.execution.id))
    await f.executions.heartbeat(f.identity, f.capabilities)
    const saved = await f.automations.create(f.actor.userId, f.input())
    await f.tick()
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]).toMatchObject({
      status: 'waiting',
      reason: '等待指定设备确认前一步结束',
    })
    expect(f.requests).toHaveLength(1)
    await f.executions.result(f.identity, claim!.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim!.attemptId,
      outcome: 'unknown',
      processesEnded: true,
      message: '协议夹具确认进程范围已结束，结果仍未知',
      report: null,
    })
    await f.tick()
    expect(f.requests).toHaveLength(2)
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]!.status).toBe(
      'finished',
    )
  }, 60_000)

  it('撤销运行中的文件步骤后要求停止，拒绝上传及迟到成功回执，等待确认结束', async () => {
    const operation = { type: 'publish_file' as const, path: '交付.txt', contentType: 'text/plain' }
    const f = await setup(async () => localCall(operation))
    const saved = await f.automations.create(f.actor.userId, f.input())
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    const { claim } = await f.executions.claim(f.identity)
    expect(claim).not.toBeNull()
    const revoked = await f.automations.revoke(f.actor.userId, saved.rule.id)
    expect(revoked.runs[0]!.status).toBe('stop_requested')
    expect(
      (await f.executions.renew(f.identity, claim!.execution.id, claim!.attemptId)).control,
    ).toBe('stop')
    const bytes = Buffer.from('协议夹具，不是实际交付')
    const metadata = {
      attemptId: claim!.attemptId,
      name: '交付.txt',
      contentType: 'text/plain',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const upload = await createApp(f.deps).request(
      `/api/v1/agent/runner/executions/${claim!.execution.id}/artifact`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.binding.token}`,
          'x-tm-artifact': Buffer.from(JSON.stringify(metadata)).toString('base64'),
        },
        body: bytes,
      },
    )
    expect(upload.status).toBe(409)
    expect(
      await testDb.select().from(agentArtifacts).where(eq(agentArtifacts.userId, f.actor.userId)),
    ).toHaveLength(0)
    const receipt = await f.executions.result(f.identity, claim!.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim!.attemptId,
      outcome: 'succeeded',
      processesEnded: true,
      message: '撤销后的迟到回执协议夹具',
      report: f.capabilities,
      toolResult: { type: 'publish_file', value: { size: bytes.length, sha256: metadata.sha256 } },
      logBytes: { stdout: 0, stderr: 0 },
    })
    expect(receipt.accepted).toBe(false)
    await f.tick()
    expect((await f.automations.get(f.actor.userId, saved.rule.id)).runs[0]!.status).toBe('revoked')
    expect((await f.tasks.get(f.actor.userId, saved.runs[0]!.id)).status).toBe('stopped')
    expect(f.requests).toHaveLength(1)
  }, 60_000)

  it('规则HTTP按账号隔离，设备凭据不能创建规则；cron必须独立鉴权', async () => {
    const f = await setup()
    const other = await createTestActor()
    actors.push(other)
    const app = createApp(f.deps)
    const input = f.input({ startAt: new Date(Date.now() + 3_600_000).toISOString() })
    const created = await app.request('/api/v1/agent/automations', {
      method: 'POST',
      headers: { ...f.actor.headers, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    expect(created.status).toBe(200)
    await flushBackground()
    expect(
      (await app.request(`/api/v1/agent/automations/${input.id}`, { headers: other.headers }))
        .status,
    ).toBe(404)
    expect(
      (
        await app.request(`/api/v1/agent/automations/${input.id}/revoke`, {
          method: 'POST',
          headers: other.headers,
        })
      ).status,
    ).toBe(404)
    const list = await app.request('/api/v1/agent/automations', { headers: other.headers })
    expect(await list.json()).toMatchObject({ rules: [], nextOffset: null })
    expect(
      (
        await app.request('/api/v1/agent/automations', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${f.binding.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(f.input()),
        })
      ).status,
    ).toBe(401)
    expect((await app.request('/api/cron/agent')).status).toBe(503)
    const scheduled = createApp({
      ...f.deps,
      env: { ...f.deps.env, CRON_SECRET: 'test-agent-cron-secret' },
    })
    expect((await scheduled.request('/api/cron/agent', { headers: f.actor.headers })).status).toBe(
      401,
    )
    expect(
      (
        await scheduled.request('/api/cron/agent', {
          headers: { authorization: 'Bearer test-agent-cron-secret' },
        })
      ).status,
    ).toBe(200)
    expect(f.requests).toHaveLength(0)
    expect(
      await testDb
        .select()
        .from(agentAutomationRuns)
        .where(and(eq(agentAutomationRuns.userId, f.actor.userId), sql`status = 'waiting'`)),
    ).toHaveLength(1)
  }, 60_000)
})
