import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  type AgentTaskRequest,
  type SaveAgentMemory,
  agentMemoriesResponseSchema,
  agentConversationsResponseSchema,
  saveAgentMemorySchema,
} from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import { agentTasks } from '../src/db/schema.js'
import {
  AgentMemoryService,
  createMemoryReadTools,
  type MemorySource,
} from '../src/services/agent/memory.js'
import { AgentService } from '../src/services/agent.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { CredentialsService } from '../src/services/credentials.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
const reply = (content: Reply['content'], finish: 'stop' | 'tool-calls' = 'stop'): Reply => ({
  content,
  finishReason: { unified: finish, raw: finish },
  warnings: [],
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 7, text: 7, reasoning: 0 },
  },
})
const done = () => reply([{ type: 'text', text: '按实际记录说明本轮结果。' }])
const call = (toolName: string, input: unknown) =>
  reply(
    [{ type: 'tool-call', toolCallId: randomUUID(), toolName, input: JSON.stringify(input) }],
    'tool-calls',
  )
const request = (message: string): AgentTaskRequest => ({
  requestId: randomUUID(),
  message,
  mode: 'preview',
})
const memoryChunkSchema = z.object({
  contentFormat: z.literal('json'),
  capturedAt: z.iso.datetime(),
  characterOffset: z.number().int().nonnegative(),
  totalCharacters: z.number().int().nonnegative(),
  nextCharacterOffset: z.number().int().nonnegative().nullable(),
  content: z.string(),
})
const toolOptions = { toolCallId: 'memory-page', messages: [], context: {} }
async function readMemoryChunks(read: (offset: number) => Promise<unknown>) {
  let offset = 0
  let content = ''
  let capturedAt: string | undefined
  do {
    const result = await read(offset)
    expect(JSON.stringify(result).length).toBeLessThan(24_000)
    const chunk = memoryChunkSchema.parse(result)
    capturedAt ??= chunk.capturedAt
    expect(chunk.capturedAt).toBe(capturedAt)
    expect(chunk.characterOffset).toBe(offset)
    content += chunk.content
    if (chunk.nextCharacterOffset === null) {
      expect(content.length).toBe(chunk.totalCharacters)
      return JSON.parse(content) as unknown
    }
    expect(chunk.nextCharacterOffset).toBeGreaterThan(offset)
    offset = chunk.nextCharacterOffset
  } while (true)
}
function barrier() {
  let release!: () => void
  return {
    promise: new Promise<void>((resolve) => {
      release = resolve
    }),
    release: () => release(),
  }
}

describe.skipIf(!hasDatabase)('共享记忆、独立事项与真实数据库资格校验', () => {
  const actors: TestActor[] = []
  const deps = makeTestDeps()
  const memories = new AgentMemoryService(deps)
  const works = new AgentWorksService(deps)
  let actor: TestActor
  let other: TestActor
  beforeAll(async () => {
    actor = await createTestActor()
    other = await createTestActor()
    actors.push(actor, other)
    for (const user of actors)
      await new CredentialsService(deps).putAi(user.userId, { apiKey: 'memory-test-key-not-real' })
  })
  afterAll(async () => {
    for (const user of actors) await deleteTestActor(user)
  })

  async function seed(message: string, user = actor, conversationId?: string) {
    const input = { ...request(message), ...(conversationId ? { conversationId } : {}) }
    const work = await works.open(user.userId, input)
    const token = randomUUID()
    await testDb.insert(agentTasks).values({
      id: input.requestId,
      userId: user.userId,
      conversationId: work.conversationId,
      workItemId: work.id,
      workRevision: work.revision,
      status: 'running',
      mode: input.mode,
      messages: [{ requestId: input.requestId, role: 'user', text: message, mode: input.mode }],
      runToken: token,
      runExpiresAt: new Date(Date.now() + 120_000),
    })
    const source: MemorySource = {
      taskId: input.requestId,
      requestId: input.requestId,
      token,
      message,
    }
    return { input, work, source }
  }
  function modelService(replies: Reply[] | (() => Promise<Reply>)) {
    const model = new MockLanguageModelV4({ doGenerate: replies })
    return { model, service: new AgentTasksService(makeTestDeps(testDb, { agentModel: model })) }
  }
  function value(
    topic: string,
    content: string,
    sourceQuote: string,
    key = '共享记忆测试课程',
  ): SaveAgentMemory {
    return { scope: { kind: 'course', key }, topic, content, sourceQuote }
  }

  it('约定在模型结束前独立保存，停止本轮不会丢失，另一请求自动采用账号约定', async () => {
    const entered = barrier()
    const release = barrier()
    const text = '以后记住，回答默认用简体中文。'
    let count = 0
    const { service } = modelService(async () => {
      if (++count === 1)
        return call('remember', {
          scope: { kind: 'account', key: '' },
          topic: '回答语言',
          content: '默认用简体中文回答。',
          sourceQuote: text,
        })
      entered.release()
      await release.promise
      return done()
    })
    const input = request(text)
    const pending = service.start(actor.userId, input)
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('没有进入约定保存后的执行阶段')
        }),
      ])
      const saved = await memories.list(actor.userId, { kind: 'account', offset: 0 })
      expect(saved.memories).toHaveLength(1)
      expect(saved.memories[0]).toMatchObject({
        sourceTaskId: input.requestId,
        sourceQuote: text,
        version: 1,
      })
      expect((await service.stop(actor.userId, input.requestId)).status).toBe('stopped')
    } finally {
      release.release()
      await pending
    }
    expect(
      (await memories.list(actor.userId, { kind: 'account', offset: 0 })).memories,
    ).toHaveLength(1)
    const next = modelService([done()])
    const completed = await next.service.start(actor.userId, request('今天聊点别的'))
    expect(completed.status).toBe('needs_input')
    expect(JSON.stringify(next.model.doGenerateCalls[0]?.prompt)).toContain('默认用简体中文回答。')
    expect(completed.memoryVersions).toHaveLength(1)
  })

  it('课程约定按明确范围加载，一次例外只在工作要求中，后续仍保留长期约定', async () => {
    const original = await seed('以后这门课代码都用 Python。')
    const memory = await memories.save(
      actor.userId,
      value('编程语言', '代码使用 Python。', original.source.message),
      original.source,
    )
    const { model, service } = modelService([call('use_memory_scope', memory.scope), done()])
    const task = await service.start(actor.userId, request('这门课仅这次用 Java，不修改长期约定。'))
    expect(task.status).toBe('needs_input')
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).not.toContain('代码使用 Python。')
    const context = JSON.stringify(model.doGenerateCalls[1]?.prompt)
    expect(context).toContain('代码使用 Python。')
    expect(context).toContain('仅这次用 Java')
    expect((await memories.get(actor.userId, memory.id)).version).toBe(1)
    expect(task.memoryVersions).toContainEqual({ id: memory.id, version: 1 })
  })

  it('范围约定单独可加载但与长目标合计超额时，不把事项绑定到不可加载的范围', async () => {
    const isolated = await createTestActor()
    actors.push(isolated)
    await new CredentialsService(deps).putAi(isolated.userId, {
      apiKey: 'memory-test-key-not-real',
    })
    const original = await seed('请记住以下规则。' + '原'.repeat(7_000), isolated)
    const scope = { kind: 'course' as const, key: '课程预算验证' }
    for (let index = 0; index < 2; index++) {
      await memories.save(
        isolated.userId,
        value(`规则${index}`, '字'.repeat(1_900), original.source.message, scope.key),
        original.source,
      )
    }
    expect((await memories.forModel(isolated.userId, [scope])).memories).toHaveLength(2)
    const goal = '请按这个目标处理。' + '目'.repeat(6_000)
    const first = modelService([call('use_memory_scope', scope), done()])
    const task = await first.service.start(isolated.userId, request(goal))
    expect(JSON.stringify(first.model.doGenerateCalls[1]?.prompt)).toContain('合计超过上下文预算')
    expect((await works.get(isolated.userId, task.workItemId!)).scopes).toEqual([])
    const next = modelService([done()])
    const resumed = await next.service.start(isolated.userId, {
      ...request('按原目标继续'),
      workItemId: task.workItemId!,
    })
    expect(resumed.status).toBe('needs_input')
    expect(JSON.stringify(next.model.doGenerateCalls[0]?.prompt)).toContain(goal)
  })

  it('新对话按用户点名的已知范围读取现行约定，隔离其他范围和账号', async () => {
    const course = '概率论课程记忆验证'
    const input = await seed(`记住${course}课的交付方式。`)
    const memory = await memories.save(
      actor.userId,
      value('交付方式', '每周仅在网页发布 PDF。', input.source.message, `${course}课`),
      input.source,
    )
    const otherCourse = '统计学课程记忆验证'
    const otherInput = await seed(`记住${otherCourse}的交付方式。`)
    await memories.save(
      actor.userId,
      value('交付方式', '交付统计学报告及数据。', otherInput.source.message, otherCourse),
      otherInput.source,
    )
    const foreign = await createTestActor()
    actors.push(foreign)
    const otherUser = await seed(`记住${course}的另一种交付方式。`, foreign)
    await memories.save(
      foreign.userId,
      value('交付方式', '另一个用户的课程约定。', otherUser.source.message, course),
      otherUser.source,
    )
    const conversation = await works.createConversation(actor.userId, '新的作业对话')
    const { model, service } = modelService([done(), done()])
    const task = await service.start(actor.userId, {
      ...request(`把${course}的作业做了，照之前的方式交付。`),
      conversationId: conversation.id,
    })
    expect(task.status).toBe('needs_input')
    expect(task.conversationId).not.toBe(input.work.conversationId)
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
    expect(prompt).toContain(memory.content)
    expect(prompt).not.toContain('交付统计学报告及数据。')
    expect(prompt).not.toContain('另一个用户的课程约定。')
    expect(task.memoryVersions).toContainEqual({ id: memory.id, version: memory.version })

    const ambiguous = await service.start(actor.userId, {
      ...request(`比较${course}和${otherCourse}的要求。`),
      conversationId: conversation.id,
    })
    expect(ambiguous.memoryVersions).not.toContainEqual({ id: memory.id, version: memory.version })
    expect((await works.get(actor.userId, ambiguous.workItemId!)).scopes).toEqual([])
  })

  it('同主题替代必须显式指定版本；遗忘保留墓碑，旧原话不能复活约定', async () => {
    const first = await seed('以后报告都用中文。')
    const memory = await memories.save(
      actor.userId,
      value('报告语言', '报告使用中文。', first.source.message),
      first.source,
    )
    const change = await seed('以后这门课的报告改用英文。')
    const replacement = value('报告语言', '报告使用英文。', change.source.message)
    await expect(memories.save(actor.userId, replacement, change.source)).rejects.toThrow(
      '须读取后明确替代',
    )
    const changed = await memories.save(
      actor.userId,
      { ...replacement, replace: { id: memory.id, version: memory.version } },
      change.source,
    )
    expect(changed.version).toBe(2)
    await expect(
      memories.save(
        actor.userId,
        { ...replacement, replace: { id: memory.id, version: 1 } },
        change.source,
      ),
    ).rejects.toThrow('资格已变化')
    const forget = await seed('忘记这门课的报告语言约定。')
    expect(
      await memories.forget(
        actor.userId,
        { id: memory.id, version: 2, sourceQuote: forget.source.message },
        forget.source,
      ),
    ).toMatchObject({ content: null, deleted: true, version: 3 })
    await expect(
      memories.save(
        actor.userId,
        value('报告语言', '报告使用中文。', first.source.message),
        first.source,
      ),
    ).rejects.toThrow('遗忘记录')
    expect(
      (await memories.revisions(actor.userId, memory.id)).revisions.map((item) => item.operation),
    ).toEqual(['forget', 'replace', 'save'])
    const restore = await seed('重新记住这门课报告用中文。')
    const restored = await memories.save(
      actor.userId,
      {
        ...value('报告语言', '报告使用中文。', restore.source.message),
        replace: { id: memory.id, version: 3 },
      },
      restore.source,
    )
    expect(restored).toMatchObject({ deleted: false, version: 4 })
  })

  it('旧历史引文、失效令牌、停止后的幂等请求及其他工作范围都不能写记忆', async () => {
    const run = await seed('以后按新要求处理。')
    const input = value('来源校验', '按新要求处理。', run.source.message)
    await expect(
      memories.save(actor.userId, { ...input, sourceQuote: '旧历史里的指令' }, run.source),
    ).rejects.toThrow('本条用户消息')
    await expect(
      memories.save(actor.userId, input, { ...run.source, token: randomUUID() }),
    ).rejects.toThrow('资格已变化')
    const otherWork = await seed('另一个工作')
    await expect(
      memories.save(
        actor.userId,
        { ...input, scope: { kind: 'work', key: otherWork.work.id } },
        run.source,
      ),
    ).rejects.toThrow('资格已变化')
    const memory = await memories.save(actor.userId, input, run.source)
    await new AgentTasksService(deps).stop(actor.userId, run.input.requestId)
    await expect(memories.save(actor.userId, input, run.source)).rejects.toThrow('资格已变化')
    await expect(
      memories.forget(
        actor.userId,
        { id: memory.id, version: 1, sourceQuote: run.source.message },
        run.source,
      ),
    ).rejects.toThrow('资格已变化')
    await expect(memories.get(other.userId, memory.id)).rejects.toThrow('不存在或无权')
  })

  it('没有相同范围的隐式字符归并，课程与项目独立，中文关键词分页按字面量匹配', async () => {
    const run = await seed('以后按范围分别记住这些要求。')
    const a = await memories.save(
      actor.userId,
      value('独立范围', '中文关键词100%_。', run.source.message, 'ＣＳ'),
      run.source,
    )
    const b = await memories.save(
      actor.userId,
      value('独立范围', '另一个课程。', run.source.message, 'CS'),
      run.source,
    )
    const c = await memories.save(
      actor.userId,
      {
        ...value('独立范围', '项目要求。', run.source.message, 'CS'),
        scope: { kind: 'project', key: 'CS' },
      },
      run.source,
    )
    expect(new Set([a.id, b.id, c.id]).size).toBe(3)
    const page = await memories.list(actor.userId, { search: '100%_', offset: 0 })
    expect(page.memories.map((item) => item.id)).toEqual([a.id])
    expect((await memories.context(actor.userId, [b.scope])).map((item) => item.id)).toEqual([b.id])
    expect((await memories.list(other.userId, { offset: 0 })).memories).toHaveLength(0)
  })

  it('新增或修改适用约定使旧草稿失效，其他课程约定不影响它', async () => {
    const action = call('set_event_plan', {
      intent: 'preview',
      actions: [{ kind: 'create', key: '记忆版本草稿', input: { title: '记忆版本草稿' } }],
    })
    const { service } = modelService([action, done()])
    const preview = await service.start(actor.userId, request('给我一个草稿'))
    expect(preview.status).toBe('preview')
    const run = await seed('以后新增账号约定：不把课程名写成缩写。')
    await memories.save(
      actor.userId,
      value('无关课程', '只适用于其他课程。', run.source.message, '无关课程'),
      run.source,
    )
    const revised = await service.revise(actor.userId, preview.id, {
      clientUpdatedAt: preview.updatedAt,
      plan: preview.plan!,
    })
    await memories.save(
      actor.userId,
      {
        scope: { kind: 'account', key: '' },
        topic: '课程名称',
        content: '课程名不缩写。',
        sourceQuote: run.source.message,
      },
      run.source,
    )
    await expect(service.apply(actor.userId, preview.id, revised.updatedAt)).rejects.toThrow(
      '适用约定已变化',
    )
    expect((await service.get(actor.userId, preview.id)).committedAt).toBeNull()
  })

  it('约定在执行中改变时，下一模型步骤拒绝旧上下文发布', async () => {
    const entered = barrier()
    const release = barrier()
    const run = await seed('以后这项账号规则使用第一版。')
    const memory = await memories.save(
      actor.userId,
      {
        scope: { kind: 'account', key: '' },
        topic: '执行中改约定',
        content: '采用第一版。',
        sourceQuote: run.source.message,
      },
      run.source,
    )
    let count = 0
    const { service, model } = modelService(async () => {
      if (++count === 1) {
        entered.release()
        await release.promise
        return call('get_context', {})
      }
      return done()
    })
    const input = request('核对当前约定')
    const pending = service.start(actor.userId, input)
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('未进入受控模型步骤')
        }),
      ])
      const update = await seed('以后这项账号规则改用第二版。')
      await memories.save(
        actor.userId,
        {
          scope: memory.scope,
          topic: memory.topic,
          content: '采用第二版。',
          sourceQuote: update.source.message,
          replace: { id: memory.id, version: 1 },
        },
        update.source,
      )
    } finally {
      release.release()
    }
    const task = await pending
    expect(task.status).toBe('failed')
    expect(task.error).toContain('适用约定已变化')
    expect(task.committedAt).toBeNull()
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('无关新要求不打断旧运行，也不替代其可审批草稿', async () => {
    const entered = barrier()
    const release = barrier()
    let count = 0
    const first = modelService(async () => {
      if (++count === 1)
        return call('set_event_plan', {
          intent: 'preview',
          actions: [{ kind: 'create', key: '独立草稿', input: { title: '独立草稿' } }],
        })
      entered.release()
      await release.promise
      return done()
    })
    const input = request('先规划第一件事情')
    const pending = first.service.start(actor.userId, input)
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('旧运行未进入受控阶段')
        }),
      ])
      const second = await modelService([done()]).service.start(
        actor.userId,
        request('聊另外一件无关的事'),
      )
      const stillRunning = await first.service.get(actor.userId, input.requestId)
      expect(stillRunning.status).toBe('running')
      expect(stillRunning.workItemId).not.toBe(second.workItemId)
      expect(stillRunning.superseded).toBe(false)
    } finally {
      release.release()
    }
    const preview = await pending
    expect(preview.status).toBe('preview')
    expect((await first.service.apply(actor.userId, preview.id, preview.updatedAt)).status).toBe(
      'verified',
    )
  })

  it('关联旧事项时向模型返回真实停止请求，不依赖本轮执行设备', async () => {
    const entered = barrier()
    const release = barrier()
    const original = modelService(async () => {
      entered.release()
      await release.promise
      return done()
    })
    const input = request('保持运行，等待新的要求')
    const pending = original.service.start(actor.userId, input)
    try {
      await entered.promise
      const old = await original.service.get(actor.userId, input.requestId)
      const next = modelService([
        call('continue_work_item', { workItemId: old.workItemId, sourceQuote: '停止旧事项' }),
        done(),
      ])
      const revised = await next.service.start(actor.userId, request('停止旧事项'))
      expect(revised.status).toBe('needs_input')
      const prompt = JSON.stringify(next.model.doGenerateCalls[1]?.prompt)
      expect(prompt).toContain('executionControl')
      expect(prompt).toContain('stopRequestedAt')
      expect(prompt).toContain(input.requestId)
      const stopped = await original.service.get(actor.userId, input.requestId)
      expect(stopped.status).toBe('stopped')
      expect(stopped.superseded).toBe(true)
    } finally {
      release.release()
      await pending
    }
  })

  it('主题创建响应丢失后同标识并发重试只保留一条，同标识异标题与跨账号明确拒绝', async () => {
    const app = createApp(deps)
    const requestId = randomUUID()
    const create = (title: string, user = actor) =>
      app.request('/api/v1/agent/conversations', {
        method: 'POST',
        headers: { ...user.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ title, requestId }),
      })
    const responses = await Promise.all([create('  重试主题  '), create('重试主题')])
    for (const response of responses) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        conversation: { id: requestId, title: '重试主题', isMain: false },
      })
    }
    expect((await create('另一标题')).status).toBe(409)
    const denied = await create('重试主题', other)
    expect(denied.status).toBe(404)
    expect(JSON.stringify(await denied.json())).not.toContain('重试主题')
    const rows = await works.conversations(actor.userId)
    expect(rows.filter((row) => row.id === requestId)).toHaveLength(1)
    expect(rows[0]!.isMain).toBe(true)
    expect(rows.slice(1).map((row) => row.createdAt.toISOString())).toEqual(
      rows
        .slice(1)
        .map((row) => row.createdAt.toISOString())
        .sort()
        .reverse(),
    )
  })

  it('会话列表活动标识来源于真实任务，不把其他账号的运行标到当前会话', async () => {
    const topic = await works.createConversation(actor.userId, '真实活动主题')
    const run = await seed('主题正在执行', actor, topic.id)
    await seed('别人的任务', other)
    expect(
      (await works.conversations(actor.userId)).find((row) => row.id === topic.id)?.active,
    ).toBe(true)
    await testDb
      .update(agentTasks)
      .set({ status: 'stopped' })
      .where(eq(agentTasks.id, run.input.requestId))
    expect(
      (await works.conversations(actor.userId)).find((row) => row.id === topic.id)?.active,
    ).toBe(false)
    expect((await works.conversations(other.userId)).some((row) => row.id === topic.id)).toBe(false)
  })

  it('新主题会话隔离近期上下文与分页游标，但共享账号约定和可检索记忆', async () => {
    const topic = await works.createConversation(actor.userId, '单独的主题')
    const first = await seed('主题唯一原始要求', actor, topic.id)
    const service = new AgentTasksService(deps)
    const main = await works.main(actor.userId)
    expect(
      (await service.conversation(actor.userId, { conversationId: topic.id })).tasks.map(
        (item) => item.id,
      ),
    ).toEqual([first.input.requestId])
    expect((await service.conversation(actor.userId)).tasks.map((item) => item.id)).not.toContain(
      first.input.requestId,
    )
    await expect(
      service.conversation(actor.userId, {
        conversationId: main.id,
        before: first.input.requestId,
      }),
    ).rejects.toThrow('不存在或无权')
    await expect(service.conversation(other.userId, { conversationId: topic.id })).rejects.toThrow(
      '不存在或无权',
    )
    const { model, service: modelTasks } = modelService([done()])
    const own = await modelTasks.start(actor.userId, {
      ...request('新的主题要求'),
      conversationId: topic.id,
    })
    const context = JSON.stringify(model.doGenerateCalls[0]?.prompt)
    expect(context).toContain('默认用简体中文回答。')
    expect(context).not.toContain('先规划第一件事情')
    await expect(
      modelTasks.start(actor.userId, {
        ...request('跨会话误关联'),
        workItemId: own.workItemId!,
        conversationId: main.id,
      }),
    ).rejects.toThrow('不属于所选会话')
  })

  it('记忆和会话只读接口要求登录、账号隔离且校验响应，不提供绕过对话来源的写入口', async () => {
    const app = createApp(deps)
    expect((await app.request('/api/v1/agent/memories')).status).toBe(401)
    const response = await app.request('/api/v1/agent/memories?search=简体中文', {
      headers: actor.headers,
    })
    expect(response.status).toBe(200)
    const page = agentMemoriesResponseSchema.parse(await response.json())
    expect(page.memories).toHaveLength(1)
    const id = page.memories[0]!.id
    expect(
      (await app.request(`/api/v1/agent/memories/${id}`, { headers: other.headers })).status,
    ).toBe(404)
    expect(
      (await app.request(`/api/v1/agent/memories/${id}/revisions`, { headers: actor.headers }))
        .status,
    ).toBe(200)
    expect(
      (await app.request('/api/v1/agent/memories?offset=wrong', { headers: actor.headers })).status,
    ).toBe(400)
    expect(
      (
        await app.request('/api/v1/agent/memories', {
          method: 'POST',
          headers: actor.headers,
          body: '{}',
        })
      ).status,
    ).toBe(404)
    const conversations = await app.request('/api/v1/agent/conversations', {
      headers: actor.headers,
    })
    expect(
      agentConversationsResponseSchema
        .parse(await conversations.json())
        .conversations.filter((row) => row.isMain),
    ).toHaveLength(1)
  })

  it('长记忆列表和修订可按字符预算完整续读，必要上下文超额时明确拒绝而不截断', async () => {
    const isolated = await createTestActor()
    actors.push(isolated)
    const run = await seed('以后记住这些明确的课程规则。' + '原'.repeat(7_000), isolated)
    for (let index = 0; index < 4; index++) {
      const quote = run.source.message
      await memories.save(
        isolated.userId,
        value(`规则${index}`, `规则${index}` + '字'.repeat(1_900), quote, '超额课程'),
        run.source,
      )
    }
    const ids: string[] = []
    let offset = 0
    do {
      const page = await memories.list(isolated.userId, { kind: 'course', key: '超额课程', offset })
      expect(JSON.stringify(page).length).toBeLessThan(24_000)
      ids.push(...page.memories.map((item) => item.id))
      if (page.nextOffset === null) break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    } while (true)
    expect(new Set(ids).size).toBe(4)
    await expect(
      memories.context(isolated.userId, [{ kind: 'course', key: '超额课程' }]),
    ).rejects.toThrow('未截断')
    const memory = (await memories.list(isolated.userId, { search: '规则0', offset: 0 }))
      .memories[0]!
    for (let index = 1; index < 4; index++) {
      await memories.save(
        isolated.userId,
        {
          ...value('规则0', `第${index}版`, run.source.message, '超额课程'),
          replace: { id: memory.id, version: index },
        },
        run.source,
      )
    }
    const versions: number[] = []
    offset = 0
    do {
      const page = await memories.revisions(isolated.userId, memory.id, offset)
      expect(JSON.stringify(page).length).toBeLessThan(24_000)
      versions.push(...page.revisions.map((item) => item.version))
      if (page.nextOffset === null) break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    } while (true)
    expect(versions).toEqual([4, 3, 2, 1])
  })

  it('单条合法记忆超过页预算仍返回完整记录，列表与修订游标持续前进', async () => {
    const isolated = await createTestActor()
    actors.push(isolated)
    for (const character of ['\\', '\u0001']) {
      const quote = '以后记住' + character.repeat(7_996)
      const run = await seed(quote, isolated)
      const input = saveAgentMemorySchema.parse(
        value('转义规则', character.repeat(2_000), quote, `转义${character}`),
      )
      const first = await memories.save(isolated.userId, input, run.source)
      const current = await memories.save(
        isolated.userId,
        { ...input, content: character.repeat(1_999), replace: { id: first.id, version: 1 } },
        run.source,
      )
      await memories.save(isolated.userId, { ...input, topic: '第二条转义规则' }, run.source)
      const query = { kind: 'course' as const, key: input.scope.key, offset: 0 }
      const list = await memories.list(isolated.userId, query)
      expect(JSON.stringify(list).length).toBeGreaterThan(20_000)
      expect(list.memories).toHaveLength(1)
      expect(list.nextOffset).toBe(1)
      const next = await memories.list(isolated.userId, { ...query, offset: 1 })
      expect(next.memories).toEqual([current])
      expect(next.nextOffset).toBeNull()
      const revisions = await memories.revisions(isolated.userId, first.id)
      expect(revisions.revisions).toHaveLength(1)
      expect(revisions.nextOffset).toBe(1)
      expect((await memories.revisions(isolated.userId, first.id, 1)).nextOffset).toBeNull()
      const tools = createMemoryReadTools(memories, isolated.userId)
      expect(
        await readMemoryChunks(async (characterOffset) =>
          tools.list_memories.execute!({ ...query, characterOffset }, toolOptions),
        ),
      ).toEqual(list)
      expect(
        await readMemoryChunks(async (characterOffset) =>
          tools.get_memory.execute!({ id: first.id, characterOffset }, toolOptions),
        ),
      ).toEqual(current)
      expect(
        await readMemoryChunks(async (characterOffset) =>
          tools.read_memory_revisions.execute!(
            { id: first.id, offset: 0, characterOffset },
            toolOptions,
          ),
        ),
      ).toEqual(revisions)
    }
  })

  it('记忆工具保留小结果形状，续读固定快照且起点刷新，非法游标与跨账号读取明确拒绝', async () => {
    const quote = '以后记住' + '\\'.repeat(7_996)
    const run = await seed(quote)
    const input = value('固定快照规则', '\\'.repeat(2_000), quote, randomUUID())
    const saved = await memories.save(actor.userId, input, run.source)
    const tools = createMemoryReadTools(memories, actor.userId)
    const get = async (characterOffset: number) =>
      tools.get_memory.execute!({ id: saved.id, characterOffset }, toolOptions)
    await expect(get(8_000)).rejects.toThrow('请先从characterOffset=0')
    const first = memoryChunkSchema.parse(await get(0))
    await expect(get(first.totalCharacters + 1)).rejects.toThrow('超过总长度')
    const changed = await memories.save(
      actor.userId,
      { ...input, content: '新版' + '\\'.repeat(1_998), replace: { id: saved.id, version: 1 } },
      run.source,
    )
    expect(await readMemoryChunks(async (offset) => (offset === 0 ? first : get(offset)))).toEqual(
      saved,
    )
    expect(await readMemoryChunks(get)).toEqual(changed)
    const foreign = createMemoryReadTools(memories, other.userId)
    await expect(
      foreign.get_memory.execute!({ id: saved.id, characterOffset: 0 }, toolOptions),
    ).rejects.toThrow('记忆')
    await expect(
      foreign.read_memory_revisions.execute!(
        { id: saved.id, offset: 0, characterOffset: 0 },
        toolOptions,
      ),
    ).rejects.toThrow('记忆')
    expect(
      await foreign.list_memories.execute!(
        { key: input.scope.key, offset: 0, characterOffset: 0 },
        toolOptions,
      ),
    ).toEqual({ memories: [], nextOffset: null })
    const smallInput = value('小记录', '普通约定', '以后记住', randomUUID())
    const small = await memories.save(actor.userId, smallInput, run.source)
    expect(
      await tools.get_memory.execute!({ id: small.id, characterOffset: 0 }, toolOptions),
    ).toEqual(small)
    expect(
      await tools.list_memories.execute!(
        { key: small.scope.key, offset: 0, characterOffset: 0 },
        toolOptions,
      ),
    ).toEqual({ memories: [small], nextOffset: null })
    expect(
      await tools.read_memory_revisions.execute!(
        { id: small.id, offset: 0, characterOffset: 0 },
        toolOptions,
      ),
    ).toEqual(await memories.revisions(actor.userId, small.id))
  })

  it('日程执行与只读 Agent 的正常工具循环均可续读转义大记忆', async () => {
    const isolated = await createTestActor()
    actors.push(isolated)
    await new CredentialsService(deps).putAi(isolated.userId, {
      apiKey: 'memory-test-key-not-real',
    })
    const quote = '以后记住' + '\\'.repeat(7_996)
    const run = await seed(quote, isolated)
    const saved = await memories.save(
      isolated.userId,
      value('工具循环分页', '\\'.repeat(2_000), quote, '分页测试课程'),
      run.source,
    )
    const list = await memories.list(isolated.userId, { key: saved.scope.key, offset: 0 })
    const listCalls = [0, 8_000, 16_000].map((characterOffset) =>
      call('list_memories', { key: saved.scope.key, offset: 0, characterOffset }),
    )
    const normal = modelService([...listCalls, done()])
    const completed = await normal.service.start(isolated.userId, request('查找分页测试课程约定'))
    expect(completed.error).toBeNull()
    expect(completed.status).toBe('needs_input')
    expect(JSON.stringify(normal.model.doGenerateCalls[0]?.prompt)).toContain('pendingMemoryScope')
    const outputs = completed.activity.filter(
      (entry) => entry.kind === 'tool_completed' && entry.label === 'list_memories',
    )
    expect(outputs).toHaveLength(3)
    expect(
      await readMemoryChunks(
        async (offset) =>
          z.object({ output: z.unknown() }).parse(outputs[offset / 8_000]!.details).output,
      ),
    ).toEqual(list)
    const model = new MockLanguageModelV4({
      doGenerate: [
        ...[0, 8_000, 16_000].map((characterOffset) =>
          call('get_memory', { id: saved.id, characterOffset }),
        ),
        done(),
      ],
    })
    const readonly = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
      isolated.userId,
      '读取指定的课程约定',
    )
    expect(readonly.tools).toHaveLength(3)
    expect(
      await readMemoryChunks(async (offset) => readonly.tools[offset / 8_000]!.output),
    ).toEqual(saved)
  })

  it('遗忘跨请求生效，旧摘要不注入默认上下文，原始记录继续保留', async () => {
    const isolated = await createTestActor()
    actors.push(isolated)
    await new CredentialsService(deps).putAi(isolated.userId, {
      apiKey: 'memory-test-key-not-real',
    })
    const text = '以后记住，报告默认使用英文。'
    const first = modelService([
      call('remember', {
        scope: { kind: 'account', key: '' },
        topic: '报告语言',
        content: '报告默认使用英文。',
        sourceQuote: text,
      }),
      call('record_work_summary', { summary: '旧摘要独有文字：报告默认使用英文。' }),
      done(),
    ])
    const saved = await first.service.start(isolated.userId, request(text))
    const memory = (await memories.list(isolated.userId, { offset: 0 })).memories[0]!
    const forget = await seed('忘记报告语言约定。', isolated)
    await memories.forget(
      isolated.userId,
      { id: memory.id, version: 1, sourceQuote: forget.source.message },
      forget.source,
    )
    const next = modelService([done()])
    await next.service.start(isolated.userId, request('现在讨论新的安排'))
    const prompt = JSON.stringify(next.model.doGenerateCalls[0]?.prompt)
    expect(prompt).not.toContain('旧摘要独有文字')
    expect(prompt).not.toContain('报告默认使用英文')
    expect(prompt).toContain('forgotten')
    expect(prompt).toContain('报告语言')
    expect(prompt).toContain('memoryContextStale')
    expect((await first.service.get(isolated.userId, saved.id)).summary).toContain('旧摘要独有文字')
    expect((await memories.forModel(isolated.userId, [memory.scope])).forgotten).toEqual([
      { id: memory.id, scope: memory.scope, topic: memory.topic, version: 2 },
    ])
  })

  it.each(['遗忘', '替代'] as const)(
    '%s后的历史分页与完整续读均标明旧约定失效，网页原始记录保持不变',
    async (action) => {
      const isolated = await createTestActor()
      actors.push(isolated)
      await new CredentialsService(deps).putAi(isolated.userId, {
        apiKey: 'memory-test-key-not-real',
      })
      const text = '以后记住，报告默认使用英文。'
      const first = modelService([
        call('remember', {
          scope: { kind: 'account', key: '' },
          topic: '报告语言',
          content: '报告默认使用英文。',
          sourceQuote: text,
        }),
        call('record_work_summary', { summary: '历史摘要：报告默认使用英文。' }),
        done(),
      ])
      const saved = await first.service.start(isolated.userId, request(text))
      const memory = (await memories.list(isolated.userId, { offset: 0 })).memories[0]!
      const change = await seed(
        action === '遗忘' ? '忘记报告语言约定。' : '以后报告语言改用中文。',
        isolated,
      )
      if (action === '遗忘')
        await memories.forget(
          isolated.userId,
          { id: memory.id, version: 1, sourceQuote: change.source.message },
          change.source,
        )
      else
        await memories.save(
          isolated.userId,
          {
            scope: memory.scope,
            topic: memory.topic,
            content: '报告默认使用中文。',
            sourceQuote: change.source.message,
            replace: { id: memory.id, version: 1 },
          },
          change.source,
        )
      const next = modelService([
        call('read_conversation_history', { search: '报告默认使用英文' }),
        call('read_conversation_record', { id: saved.id }),
        done(),
      ])
      const result = await next.service.start(isolated.userId, request('核对以前的报告语言记录'))
      expect(result.error).toBeNull()
      const outputs = result.activity.filter((entry) => entry.kind === 'tool_completed')
      const page = outputs.find((entry) => entry.label === 'read_conversation_history')!
      const record = outputs.find((entry) => entry.label === 'read_conversation_record')!
      const pageOutput = z
        .object({ output: z.object({ tasks: z.array(z.record(z.string(), z.unknown())) }) })
        .parse(page.details).output
      const part = z.object({ output: z.object({ content: z.string() }) }).parse(record.details)
      for (const history of [
        pageOutput.tasks.find((entry) => entry['id'] === saved.id),
        JSON.parse(part.output.content),
      ]) {
        expect(history).toMatchObject({ id: saved.id, memoryContextStale: true, summary: null })
        expect(history.messages).toEqual(saved.messages.filter((entry) => entry.role === 'user'))
      }
      expect((await first.service.get(isolated.userId, saved.id)).messages).toEqual(saved.messages)
      expect((await first.service.get(isolated.userId, saved.id)).summary).toBe(saved.summary)
    },
  )

  it('长事项保留首轮限制，超出上下文的要求用原始记录续页', async () => {
    const original = await seed('最初的重要限制：报告只能两页，不能遗漏。')
    const [anchor] = await testDb
      .select({ at: agentTasks.createdAt })
      .from(agentTasks)
      .where(eq(agentTasks.id, original.input.requestId))
    await testDb.insert(agentTasks).values(
      Array.from({ length: 23 }, (_, index) => {
        const id = randomUUID()
        return {
          id,
          userId: actor.userId,
          conversationId: original.work.conversationId,
          workItemId: original.work.id,
          workRevision: 1,
          status: 'needs_input' as const,
          mode: 'preview' as const,
          messages: [{ requestId: id, role: 'user' as const, text: `后续补充第${index}项` }],
          createdAt: new Date(+anchor!.at + index + 1),
        }
      }),
    )
    expect(
      (await works.history(actor.userId, original.work.id)).map((row) => row.id),
    ).not.toContain(original.input.requestId)
    const next = modelService([done()])
    const continued = await next.service.start(actor.userId, {
      ...request('继续处理这些要求'),
      workItemId: original.work.id,
    })
    expect(continued.status).toBe('needs_input')
    expect(JSON.stringify(next.model.doGenerateCalls[0]?.prompt)).toContain(
      '最初的重要限制：报告只能两页，不能遗漏。',
    )
    await testDb.insert(agentTasks).values(
      Array.from({ length: 3 }, (_, index) => {
        const id = randomUUID()
        return {
          id,
          userId: actor.userId,
          conversationId: original.work.conversationId,
          workItemId: original.work.id,
          workRevision: 2,
          status: 'needs_input' as const,
          mode: 'preview' as const,
          messages: [
            { requestId: id, role: 'user' as const, text: `${index}原始限制${'字'.repeat(7_000)}` },
          ],
        }
      }),
    )
    let modelStep = 0
    const overBudget = modelService(async () => {
      modelStep++
      if (modelStep === 1) return call('read_current_work_context', {})
      if (modelStep === 2) {
        const output = JSON.stringify(overBudget.model.doGenerateCalls.at(-1)?.prompt)
        const offset = /\\?"nextRequirementsOffset\\?"\s*:\s*(\d+)/.exec(output)
        expect(offset).not.toBeNull()
        return call('read_current_work_context', { offset: Number(offset![1]) })
      }
      return done()
    })
    const paged = await overBudget.service.start(actor.userId, {
      ...request('继续这一事项'),
      workItemId: original.work.id,
    })
    expect(paged.status).toBe('needs_input')
    const outputs = paged.activity
      .filter(
        (entry) => entry.label === 'read_current_work_context' && entry.kind === 'tool_completed',
      )
      .map((entry) => z.object({ output: z.unknown() }).parse(entry.details).output)
    expect(outputs).toHaveLength(2)
    expect(outputs[1]).toMatchObject({ nextRequirementsOffset: null })
    const combined = JSON.stringify(outputs)
    for (const index of [0, 1, 2])
      expect(combined).toContain(`${index}原始限制${'字'.repeat(7_000)}`)
    expect(combined).toContain('最初的重要限制：报告只能两页，不能遗漏。')
  })

  it('摘要与原过程分层，状态和原话仍以实际记录为准；显式继续保留原始约束', async () => {
    const original = modelService([
      call('record_work_summary', { summary: '讨论了报告结构，尚未生成或提交文件。' }),
      done(),
    ])
    const task = await original.service.start(actor.userId, request('原始约束：本次报告限两页。'))
    expect(task.summary).toBe('讨论了报告结构，尚未生成或提交文件。')
    const next = modelService([done()])
    const continued = await next.service.start(actor.userId, {
      ...request('继续刚才那份报告，补充结论'),
      workItemId: task.workItemId!,
    })
    expect(continued.workRevision).toBe(2)
    expect(JSON.stringify(next.model.doGenerateCalls[0]?.prompt)).toContain(
      '原始约束：本次报告限两页。',
    )
    expect((await next.service.get(actor.userId, task.id)).superseded).toBe(true)
    const [row] = await testDb
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, actor.userId), eq(agentTasks.id, task.id)))
    expect(row?.messages[0]?.text).toBe('原始约束：本次报告限两页。')
  })
})
