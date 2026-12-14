import type { AgentTask } from '@tm/shared/contracts'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { APICallError } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, sql } from 'drizzle-orm'
import {
  agentConversationResponseSchema,
  agentTaskResponseSchema,
  type AgentTaskRequest,
  type EventCommand,
} from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import { agentSchoolWorkItems, agentTasks, events, users } from '../src/db/schema.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { AgentService } from '../src/services/agent.js'
import { CredentialsService } from '../src/services/credentials.js'
import { JobsService } from '../src/services/jobs.js'
import { schoolIntakeRules } from '../src/services/fudanSync/approvals.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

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
const final = () => response([{ type: 'text', text: '本轮处理结束，保存情况以实际记录为准。' }])
type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer T> ? T : never

/** 使用真实流协议驱动生产路径；不为测试把流式执行降级成整轮生成。 */
function conversationModel({ doGenerate }: { doGenerate: Reply[] | (() => Promise<Reply>) }) {
  let index = 0
  return new MockLanguageModelV4({
    doStream: async () => {
      const reply = typeof doGenerate === 'function' ? await doGenerate() : doGenerate[index++]
      if (!reply) throw new Error('测试缺少下一步模型响应')
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            for (const part of reply.content) {
              if (part.type === 'tool-call') controller.enqueue(part)
              else if (part.type === 'text' || part.type === 'reasoning') {
                const id = randomUUID()
                controller.enqueue({
                  type: part.type === 'text' ? 'text-start' : 'reasoning-start',
                  id,
                })
                controller.enqueue({
                  type: part.type === 'text' ? 'text-delta' : 'reasoning-delta',
                  id,
                  delta: part.text,
                })
                controller.enqueue({
                  type: part.type === 'text' ? 'text-end' : 'reasoning-end',
                  id,
                })
              } else throw new Error(`测试尚未提供此流内容：${part.type}`)
            }
            controller.enqueue({
              type: 'finish',
              finishReason: reply.finishReason,
              usage: reply.usage,
            })
            controller.close()
          },
        }),
      }
    },
  })
}
const call = (toolName: string, input: unknown) =>
  response(
    [
      {
        type: 'tool-call',
        toolCallId: randomUUID(),
        toolName,
        input: JSON.stringify(input),
      },
    ],
    'tool-calls',
  )
const propose = (title: string, intent = 'execute') =>
  call('set_event_plan', {
    intent,
    actions: [
      {
        kind: 'create',
        key: title,
        input: {
          title,
          startAt: '2026-11-09T02:00:00.000Z',
          durationMin: 60,
        },
      },
    ],
  })
const request = (
  message: string,
  mode: AgentTaskRequest['mode'] = 'execute',
): AgentTaskRequest => ({
  requestId: randomUUID(),
  message,
  mode,
})
function barrier() {
  let resolve!: () => void
  return {
    promise: new Promise<void>((done) => {
      resolve = done
    }),
    release: () => resolve(),
  }
}

describe.skipIf(!hasDatabase)('助手连续对话：真实数据库与可控模型协议替身', () => {
  const actors: TestActor[] = []
  let actor: TestActor
  let other: TestActor
  beforeAll(async () => {
    actor = await createTestActor()
    other = await createTestActor()
    actors.push(actor, other)
    for (const user of actors)
      await new CredentialsService(makeTestDeps()).putAi(user.userId, {
        apiKey: 'conversation-test-key-not-real',
      })
  })
  afterAll(async () => {
    for (const user of actors) await deleteTestActor(user)
  })
  function setup(model: MockLanguageModelV4) {
    const background: Promise<unknown>[] = []
    const deps = makeTestDeps(testDb, {
      agentModel: model,
      background: (task) => {
        background.push(task)
      },
    })
    return {
      deps,
      service: new AgentTasksService(deps),
      flush: async () => {
        await Promise.all(background)
      },
    }
  }
  const live = async (title: string) =>
    (
      await testDb
        .select()
        .from(events)
        .where(and(eq(events.userId, actor.userId), eq(events.title, title)))
    ).filter((event) => event.deletedAt === null)

  it('HTTP 立即返回并在后台执行；运行中工具过程可查，断开请求不丢记录，重发不重复执行', async () => {
    const entered = barrier()
    const release = barrier()
    let calls = 0
    const { deps, service, flush } = setup(
      conversationModel({
        doGenerate: async () => {
          if (++calls === 1) return propose('后台连续对话日程')
          entered.release()
          await release.promise
          return final()
        },
      }),
    )
    const app = createApp(deps)
    const input = request('创建后台连续对话日程')
    try {
      const result = await app.request('/api/v1/agent/conversation/messages', {
        method: 'POST',
        headers: actor.headers,
        body: JSON.stringify(input),
      })
      expect(result.status).toBe(200)
      expect(agentTaskResponseSchema.parse(await result.json()).task.status).toBe('running')
      await entered.promise
      const running = await service.get(actor.userId, input.requestId)
      expect(running.status).toBe('running')
      expect(running.activity.map((entry) => entry.kind)).toEqual([
        'started',
        'tool_started',
        'tool_completed',
      ])
      expect(running.activity[1]?.label).toBe('set_event_plan')
      expect(running.activity[1]?.details).toMatchObject({ input: { intent: 'execute' } })
      expect(running.activity[2]?.details).toMatchObject({ output: { saved: false } })
      expect(running.activity[1]?.toolCallId).toBeTruthy()
      expect(running.activity[2]?.toolCallId).toBe(running.activity[1]?.toolCallId)
      expect(running.activity[1]?.step).toBe(0)
      expect(running.activity[2]?.step).toBe(0)
      expect(await live('后台连续对话日程')).toHaveLength(0)
      expect((await service.message(actor.userId, input)).status).toBe('running')
      expect(calls).toBe(2)
    } finally {
      release.release()
      await flush()
    }
    const saved = await new AgentTasksService(makeTestDeps()).get(actor.userId, input.requestId)
    expect(saved.status).toBe('verified')
    expect(saved.activity.map((entry) => entry.kind)).toContain('saving')
    expect(saved.activity.filter((entry) => entry.kind === 'verified')).toHaveLength(1)
    expect(await live('后台连续对话日程')).toHaveLength(1)
    expect((await service.message(actor.userId, input)).changedEventIds).toEqual(
      saved.changedEventIds,
    )
    expect(calls).toBe(2)
    await expect(
      service.message(actor.userId, { ...input, message: '不能复用此标识' }),
    ).rejects.toThrow('请求标识')
  })

  it('运行中补充先阻止旧执行提交；新轮知道旧要求已停止，即使旧模型迟到也不保存', async () => {
    const entered = barrier()
    const release = barrier()
    let calls = 0
    const model = conversationModel({
      doGenerate: async () => {
        if (++calls === 1) return propose('旧要求绝不能迟到保存')
        if (calls === 2) {
          entered.release()
          await release.promise
          return final()
        }
        return calls === 3 ? propose('按补充要求的新日程') : final()
      },
    })
    const { service, flush } = setup(model)
    const original = request('创建旧要求')
    try {
      const originalTask = await service.message(actor.userId, original)
      await entered.promise
      const replacement = await service.message(actor.userId, {
        ...request('改为新日程'),
        workItemId: originalTask.workItemId!,
      })
      expect((await service.get(actor.userId, original.requestId)).status).toBe('stopped')
      release.release()
      await flush()
      expect((await service.get(actor.userId, replacement.id)).status).toBe('verified')
      const context = JSON.stringify(model.doStreamCalls[2]?.prompt)
      expect(context).toContain('旧要求')
      expect(context).toContain('stopped')
    } finally {
      release.release()
      await flush()
    }
    expect(await live('旧要求绝不能迟到保存')).toHaveLength(0)
    expect(await live('按补充要求的新日程')).toHaveLength(1)
    const stopped = await service.get(actor.userId, original.requestId)
    expect(stopped.activity.at(-1)?.kind).toBe('stopped')
    expect(stopped.committedAt).toBeNull()
  })

  // 四轮对话、两次保存及撤销均访问真实远端库，单独预留串行往返时间。
  it('连续消息携带预览和真实保存／撤销状态；操作独立撤销，旧授权不重放', async () => {
    const model = conversationModel({
      doGenerate: [
        propose('先讨论的安排', 'preview'),
        final(),
        propose('先讨论的安排'),
        final(),
        propose('另外一项安排'),
        final(),
        final(),
      ],
    })
    const { service, flush } = setup(model)
    const preview = await service.message(actor.userId, request('先看方案', 'preview'))
    await flush()
    expect((await service.get(actor.userId, preview.id)).status).toBe('preview')
    const saved = await service.message(actor.userId, {
      ...request('按这份方案执行'),
      workItemId: preview.workItemId!,
    })
    await flush()
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('unsavedPlan')
    const second = await service.message(actor.userId, request('另外安排一项'))
    await flush()
    expect((await service.get(actor.userId, second.id)).status).toBe('verified')
    const context = JSON.stringify(model.doStreamCalls[4]?.prompt)
    expect(context).toContain('verified')
    expect(context).toContain('旧要求不构成本轮新授权')
    await service.undo(actor.userId, saved.id)
    expect(await live('先讨论的安排')).toHaveLength(0)
    expect(await live('另外一项安排')).toHaveLength(1)
    const chatOnly = await service.message(actor.userId, request('聊聊刚才的安排'))
    await flush()
    expect((await service.get(actor.userId, chatOnly.id)).status).toBe('needs_input')
    expect(JSON.stringify(model.doStreamCalls[6]?.prompt)).toContain('undone')
    const history = await service.conversation(actor.userId)
    expect(history.tasks.find((task) => task.id === saved.id)?.activity.at(-1)?.kind).toBe('undone')
    expect(history.tasks.find((task) => task.id === second.id)?.status).toBe('verified')
  })

  it('超大历史不常驻无关事项上下文，原始补充和未保存方案仍可完整续读', async () => {
    const seedActor = await createTestActor()
    actors.push(seedActor)
    await new CredentialsService(makeTestDeps()).putAi(seedActor.userId, {
      apiKey: 'conversation-test-key-not-real',
    })
    const id = randomUUID()
    const messages = Array.from({ length: 4 }, (_, index) => ({
      requestId: randomUUID(),
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `${index === 2 ? '超长记录唯一标记：单次仍保留11点' : '原始记录'}${'字'.repeat(7_950)}`,
    }))
    messages[0]!.text =
      'conversation-test-key-not-real' +
      messages[0]!.text.slice('conversation-test-key-not-real'.length)
    const plan: EventCommand[] = [
      { kind: 'create', id: randomUUID(), input: { title: '旧轮未保存方案' } },
    ]
    await testDb.insert(agentTasks).values({
      id,
      userId: seedActor.userId,
      status: 'preview',
      mode: 'preview',
      messages,
      plan,
    })
    const model = conversationModel({
      doGenerate: [
        call('read_conversation_history', { search: '超长记录唯一标记' }),
        ...[0, 8_000, 16_000, 24_000, 32_000].map((offset) =>
          call('read_conversation_record', { id, offset }),
        ),
        final(),
      ],
    })
    const { service, flush } = setup(model)
    const current = await service.message(seedActor.userId, request('继续核对上轮方案，暂不保存'))
    await flush()
    const completed = await service.get(seedActor.userId, current.id)
    expect(completed.status).toBe('needs_input')
    expect(completed.committedAt).toBeNull()
    expect(completed.activity.some((item) => item.kind === 'tool_failed')).toBe(false)
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).not.toContain(
      '超长记录唯一标记：单次仍保留11点',
    )
    const list = completed.result!.tools[0]!.output as {
      tasks: { id: string; detailsOmitted: boolean; hasUnsavedPlan: boolean }[]
    }
    expect(list.tasks[0]).toMatchObject({ id, detailsOmitted: true, hasUnsavedPlan: true })
    const chunks = completed.result!.tools.slice(1).map(
      (item) =>
        item.output as {
          offset: number
          nextOffset: number | null
          totalCharacters: number
          content: string
        },
    )
    expect(chunks).toHaveLength(5)
    expect(chunks.map((item) => item.offset)).toEqual([0, 8_000, 16_000, 24_000, 32_000])
    expect(chunks.at(-1)!.nextOffset).toBeNull()
    const content = chunks.map((item) => item.content).join('')
    expect(content.length).toBe(chunks[0]!.totalCharacters)
    expect(JSON.parse(content)).toMatchObject({
      id,
      messages: JSON.parse(
        JSON.stringify(messages).replaceAll('conversation-test-key-not-real', '[已隐藏凭据]'),
      ),
      unsavedPlan: plan,
    })
    expect(JSON.stringify(completed)).not.toContain('conversation-test-key-not-real')
    expect(JSON.stringify(model.doStreamCalls)).not.toContain('conversation-test-key-not-real')
  })

  it('历史超过40条仍完整可翻；相同时间、微秒时间分页不漏不重，搜索按字面量且账号隔离', async () => {
    const seedActor = await createTestActor()
    actors.push(seedActor)
    const ids = Array.from({ length: 45 }, () => randomUUID())
    await testDb.insert(agentTasks).values(
      ids.map((id, index) => ({
        id,
        userId: seedActor.userId,
        status: 'needs_input' as const,
        mode: 'execute' as const,
        messages: [
          {
            requestId: id,
            role: 'user' as const,
            text: index === 7 ? '保留100%_的字面量' : `历史第${index}条`,
          },
        ],
        // 前22条具有完全相同时间，其余具有JS Date不能保留的微秒差异。
        createdAt: sql`'2026-10-01 00:00:00.123000+00'::timestamptz + ${index < 22 ? 0 : index} * interval '1 microsecond'`,
      })),
    )
    const service = new AgentTasksService(makeTestDeps())
    const all: string[] = []
    let before: string | undefined
    do {
      const page = agentConversationResponseSchema.parse(
        await service.conversation(seedActor.userId, before ? { before } : {}),
      )
      all.push(...page.tasks.map((task) => task.id))
      before = page.nextBefore ?? undefined
    } while (before)
    expect(all).toHaveLength(45)
    expect(new Set(all)).toEqual(new Set(ids))
    const literal = await service.conversation(seedActor.userId, { search: '%_' })
    expect(literal.tasks.map((task) => task.id)).toEqual([ids[7]])
    expect((await service.conversation(other.userId, { search: '保留100%_' })).tasks).toHaveLength(
      0,
    )
    await expect(service.conversation(other.userId, { before: ids[7]! })).rejects.toThrow(
      '不存在或无权',
    )
  })

  it('流式工具错误脱敏反馈模型，修正后继续规划，失败过程位于成功之前', async () => {
    const model = conversationModel({
      doGenerate: [
        call('list_events', {
          startDate: '2026-11-09',
          endDate: '2026-11-08',
          titleContains: 'conversation-test-key-not-real',
        }),
        call('list_events', { startDate: '2026-11-09', endDate: '2026-11-10' }),
        propose('流式纠错后的预览', 'preview'),
        final(),
      ],
    })
    const { service, flush } = setup(model)
    const task = await service.message(actor.userId, request('先看安排方案', 'preview'))
    await flush()
    const recovered = await service.get(actor.userId, task.id)
    expect(recovered.status).toBe('preview')
    expect(recovered.error).toBeNull()
    const kinds = recovered.activity.map((entry) => entry.kind)
    expect(kinds.indexOf('tool_failed')).toBeLessThan(kinds.indexOf('tool_completed'))
    expect(JSON.stringify(recovered)).toContain('查询区间须为1至366天')
    expect(JSON.stringify(recovered)).not.toContain('conversation-test-key-not-real')
    expect(JSON.stringify(model.doStreamCalls)).not.toContain('conversation-test-key-not-real')
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('查询区间须为1至366天')
    expect(JSON.stringify(recovered)).toContain('[已隐藏凭据]')
    expect(recovered.committedAt).toBeNull()
    expect(model.doStreamCalls).toHaveLength(4)
  })

  it('流式执行连续三次工具错误才停止，保留每次失败且不提交日程', async () => {
    const invalid = () => call('list_events', { startDate: '2026-11-09', endDate: '2026-11-08' })
    const model = conversationModel({
      doGenerate: [invalid(), call('unknown_tool', {}), invalid(), final()],
    })
    const { service, flush } = setup(model)
    const task = await service.message(actor.userId, request('查看安排'))
    await flush()
    const failed = await service.get(actor.userId, task.id)
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('工具连续失败3次')
    expect(failed.activity.filter((entry) => entry.kind === 'tool_failed')).toHaveLength(3)
    expect(failed.committedAt).toBeNull()
    expect(model.doStreamCalls).toHaveLength(3)
  })

  it('流式模型建连失败保留脱敏诊断，且不输出原始请求或自动重试', async () => {
    const error = Object.assign(new Error('建连超时：conversation-test-key-not-real'), {
      requestBodyValues: { messages: ['模型请求正文不应出现在错误中'] },
    })
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw error
      },
    })
    const { service, flush } = setup(model)
    const loggedErrors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const task = await service.message(actor.userId, request('查看安排'))
      await flush()
      const failed = await service.get(actor.userId, task.id)
      const visible = JSON.stringify(failed)
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain('建连超时：[已隐藏凭据]')
      expect(visible).not.toContain('conversation-test-key-not-real')
      expect(visible).not.toContain('模型请求正文不应出现在错误中')
      expect(loggedErrors).not.toHaveBeenCalledWith(error)
      expect(model.doStreamCalls).toHaveLength(1)
      expect(failed.committedAt).toBeNull()
    } finally {
      loggedErrors.mockRestore()
    }
  })

  it('设备回执续接时重连尚未打开的模型流，并沿用相同回执', async () => {
    let calls = 0
    const model = conversationModel({
      doGenerate: async () => {
        if (calls++ === 0)
          throw new APICallError({
            message: 'Cannot connect to API: fetch failed',
            url: 'https://fixture.invalid',
            requestBodyValues: {},
            cause: new TypeError('fetch failed', {
              cause: Object.assign(new Error('连接重置'), { code: 'ECONNRESET' }),
            }),
          })
        return final()
      },
    })
    const { deps } = setup(model)
    const onActivity = vi.fn(async () => {})
    const result = await new AgentService(deps).query(
      actor.userId,
      '继续处理文件',
      undefined,
      undefined,
      {
        history: [],
        resumeMessages: [{ role: 'user', content: '继续处理文件' }],
        priorTools: [{ name: 'local_tool', input: {}, output: { outcome: 'succeeded' } }],
        tools: () => ({}),
        onOutput: async () => {},
        onActivity,
      },
    )
    expect(result.status).toBe('completed')
    expect(model.doStreamCalls).toHaveLength(2)
    expect(model.doStreamCalls[0]?.prompt).toEqual(model.doStreamCalls[1]?.prompt)
    expect(result.tools).toEqual([])
    expect(onActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        details: { modelReconnect: true, attempt: 1, code: 'ECONNRESET' },
      }),
    )
  })

  it('历史工具可查当前账号的旧消息，不能读入另一个账号的记录', async () => {
    const model = conversationModel({
      doGenerate: [call('read_conversation_history', { search: '另外安排一项' }), final()],
    })
    const { service, flush } = setup(model)
    const own = await service.message(actor.userId, request('查一下旧对话'))
    await flush()
    const task = await service.get(actor.userId, own.id)
    const trace = task.result?.tools.find((entry) => entry.name === 'read_conversation_history')
    expect(JSON.stringify(trace?.output)).toContain('另外安排一项')
    const foreign = setup(
      conversationModel({
        doGenerate: [
          call('read_conversation_history', { before: own.id }),
          call('read_conversation_record', { id: own.id }),
          final(),
        ],
      }),
    )
    const denied = await foreign.service.message(other.userId, request('访问别人的历史'))
    await foreign.flush()
    const deniedTask = await foreign.service.get(other.userId, denied.id)
    expect(deniedTask.status).toBe('needs_input')
    expect(deniedTask.committedAt).toBeNull()
    expect(deniedTask.activity.filter((entry) => entry.kind === 'tool_failed')).toHaveLength(2)
    expect(
      JSON.stringify(deniedTask.activity.filter((entry) => entry.kind === 'tool_failed')),
    ).toContain('不存在或无权')
  })

  it('模型只读历史带学校作业标识，读取时不改动其他回合', async () => {
    const id = randomUUID()
    const title = '查找隔离历史里的实验写作记录'
    const { service, flush, deps } = setup(
      conversationModel({
        doGenerate: [
          call('read_conversation_history', { search: title }),
          call('read_conversation_record', { id }),
          final(),
        ],
      }),
    )
    const works = new AgentWorksService(deps)
    const work = await works.open(actor.userId, { requestId: id, message: title, mode: 'preview' })
    const source = { kind: 'elearning_assignment', courseId: '901', assignmentId: '902' }
    await testDb.insert(agentSchoolWorkItems).values({
      userId: actor.userId,
      workItemId: work.id,
      courseId: source.courseId,
      assignmentId: source.assignmentId,
    })
    await testDb.insert(agentTasks).values({
      id,
      userId: actor.userId,
      workItemId: work.id,
      conversationId: work.conversationId,
      mode: 'preview',
      status: 'running',
      runToken: randomUUID(),
      runExpiresAt: new Date(0),
      messages: [{ role: 'user', text: title, requestId: id }],
    })
    try {
      const started = await service.message(actor.userId, request('回看实验写作'))
      await flush()
      const task = await service.get(actor.userId, started.id)
      const page = task.result?.tools.find(({ name }) => name === 'read_conversation_history')
      expect(page?.output).toMatchObject({ tasks: [{ id, schoolAssignment: source }] })
      const record = task.result?.tools.find(({ name }) => name === 'read_conversation_record')
      expect(JSON.parse((record?.output as { content: string }).content)).toMatchObject({
        id,
        schoolAssignment: source,
      })
      const [persisted] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, id))
      expect(persisted?.status).toBe('running')
    } finally {
      await testDb.delete(agentTasks).where(eq(agentTasks.id, id))
      await testDb.delete(agentSchoolWorkItems).where(eq(agentSchoolWorkItems.workItemId, work.id))
    }
  })

  it('直接回答飞书追问时，模型可以按来源读取通知并给出未保存的草稿', async () => {
    const id = randomUUID()
    const original = '班会安排在下周一，时刻待定。'
    const question = '这条通知里的安排缺少明确时刻。请告诉我具体时间。'
    const model = conversationModel({
      doGenerate: [
        call('read_conversation_record', { id }),
        propose('班会', 'preview'),
        final(),
      ],
    })
    const { service, flush, deps } = setup(model)
    const conversation = await new AgentWorksService(deps).main(actor.userId)
    await testDb.insert(agentTasks).values({
      id,
      userId: actor.userId,
      conversationId: conversation.id,
      mode: 'preview',
      source: 'feishu',
      status: 'needs_input',
      summary: `飞书群「通知群」的通知 ${question}`,
      messages: [{ role: 'assistant', text: `${question}\n\n    ${original}`, requestId: id }],
    })

    const started = await service.message(actor.userId, request('下午三点，开一个小时'))
    await flush()
    const task = await service.get(actor.userId, started.id)
    const initial = model.doStreamCalls[0]?.prompt.flatMap(({ content }) =>
      Array.isArray(content) ? content.filter((part) => part.type === 'text').map(({ text }) => text) : [],
    )
    const index = initial?.find((entry) => entry.startsWith(`{"id":"${id}"`))
    expect(index && JSON.parse(index)).toMatchObject({ id, source: 'feishu', workItemId: null })
    const record = task.result?.tools.find(({ name }) => name === 'read_conversation_record')
    expect(JSON.parse((record?.output as { content: string }).content)).toMatchObject({
      id,
      source: 'feishu',
      messages: [{ text: expect.stringContaining(original) }],
    })
    expect(task.status).toBe('preview')
    expect(task.committedAt).toBeNull()
    expect(await live('班会')).toHaveLength(0)
  })

  it('新历史接口必须登录，契约错误明确返回，外人游标被拒绝', async () => {
    const app = createApp(makeTestDeps())
    expect((await app.request('/api/v1/agent/conversation')).status).toBe(401)
    expect(
      (await app.request('/api/v1/agent/conversation?before=不是UUID', { headers: actor.headers }))
        .status,
    ).toBe(400)
    const page = await app.request('/api/v1/agent/conversation', { headers: actor.headers })
    const records = agentConversationResponseSchema.parse(await page.json())
    expect(records.tasks.length).toBeGreaterThan(0)
    expect(
      (
        await app.request(`/api/v1/agent/conversation?before=${records.tasks[0]!.id}`, {
          headers: other.headers,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await app.request('/api/v1/agent/conversation/messages', {
          method: 'POST',
          headers: actor.headers,
          body: JSON.stringify({ message: '' }),
        })
      ).status,
    ).toBe(400)
  })

  it('入口可以收窄学校范围，仍可查日历，重发不能移除限制', async () => {
    const model = conversationModel({
      doGenerate: [
        call('list_events', { startDate: '2026-11-09', endDate: '2026-11-10' }),
        final(),
      ],
    })
    const { service, flush, deps } = setup(model)
    const app = createApp(deps)
    const input = request('看看有哪些考试')
    const send = (data: AgentTaskRequest) =>
      app.request('/api/v1/agent/conversation/messages', {
        method: 'POST',
        headers: actor.headers,
        body: JSON.stringify(data),
      })
    expect((await send({ ...input, schoolAccess: 'stored' })).status).toBe(200)
    await flush()
    const result = await service.get(actor.userId, input.requestId)
    expect(result.messages[0]?.schoolAccess).toBe('stored')
    expect(result.result?.status).toBe('completed')
    expect(result.committedAt).toBeNull()
    expect(result.result?.tools).toMatchObject([{ name: 'list_events' }])
    const tools = model.doStreamCalls[0]?.tools?.map((tool) => tool.name)
    expect(tools).toContain('get_school_sync_status')
    expect(tools).toContain('read_assignment')
    for (const name of [
      'sync_fudan',
      'get_assignment',
      'download_assignment_file',
      'prepare_school_submission',
    ])
      expect(tools).not.toContain(name)
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain('未向学校查新')
    expect((await send(input)).status).toBe(409)
    expect((await send({ ...input, schoolAccess: 'stored' })).status).toBe(200)
    expect(model.doStreamCalls).toHaveLength(2)
  })

  it('续接同一任务只采用本轮限制，下一轮可明确查新，预览仍不发起同步', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [final(), final(), final(), final()] })
    const { service } = setup(model)
    const task = await service.start(actor.userId, {
      ...request('同步一下复旦'),
      schoolAccess: 'stored',
    })
    await service.continue(actor.userId, task.id, request('同步一下复旦'))
    await service.continue(actor.userId, task.id, request('这次别同步，只看日历'))
    await service.continue(actor.userId, task.id, request('同步一下复旦', 'preview'))
    expect(
      model.doGenerateCalls.map(({ tools }) => tools?.some((t) => t.name === 'sync_fudan')),
    ).toEqual([false, true, false, false])
  })

  it.each([
    { kind: 'sync_fudan', scope: 'full' },
    { kind: 'material_download', materialId: randomUUID(), fileId: '9' },
  ] as const)('从旧版本挂起状态恢复时，拒绝与本轮要求冲突的 $kind', async (spec) => {
    const model = conversationModel({ doGenerate: [final()] })
    const { service, flush, deps } = setup(model)
    const task = await service.message(actor.userId, request('别同步，看看我日历上有哪些考试'))
    await flush()
    const id = randomUUID()
    await testDb
      .update(agentTasks)
      .set({
        status: 'running',
        runToken: randomUUID(),
        runExpiresAt: null,
        result: null,
        modelState: {
          messages: [],
          pending: [{ id, toolCallId: id, at: new Date().toISOString(), spec }],
          target: null,
          plan: null,
          intent: 'preview',
          trace: [],
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          stepOffset: 1,
          consecutiveFailures: 0,
          summary: null,
          stream: true,
        },
      })
      .where(eq(agentTasks.id, task.id))
    const result = await new AgentTasksService(deps).get(actor.userId, task.id)
    expect(result.status).toBe('interrupted')
    expect(result.error).toContain('本轮学校读取范围')
    expect(result.activity.at(-1)?.kind).toBe('tool_failed')
    expect(model.doStreamCalls).toHaveLength(1)
  })

  it('对话查询上次教务同步状态，直接返回既有失败，没有要求先查新', async () => {
    const model = conversationModel({
      doGenerate: [call('get_school_sync_status', {}), final()],
    })
    const { service, flush, deps } = setup(model)
    const jobs = new JobsService(deps)
    const run = await jobs.acquire(actor.userId, 'daily_sync', 'manual')
    await jobs.finish(run.run.id, 'failed', { errorSummary: '教务暂不可用' })
    const task = await service.message(actor.userId, request('查一下上次复旦教务同步的结果'))
    await flush()
    const result = await service.get(actor.userId, task.id)
    expect(result.result?.tools).toMatchObject([
      { name: 'get_school_sync_status', output: { lastRun: { id: run.run.id, status: 'failed' } } },
    ])
    expect(model.doStreamCalls).toHaveLength(2)
  })

  it('对话分别报告单独的学校批次，已有学校凭据也不启动查新', async () => {
    const user = await createTestActor()
    actors.push(user)
    const model = conversationModel({
      doGenerate: [
        call('get_school_sync_status', { scope: 'elearning' }),
        call('get_school_sync_status', { scope: 'academic' }),
        call('get_school_sync_status', {}),
        final(),
      ],
    })
    const { service, flush, deps } = setup(model)
    const fetchSchool = vi.fn(async () => {
      throw new Error('状态查询不应访问学校')
    })
    deps.fudanFetch = fetchSchool
    deps.elearningFetch = fetchSchool
    const jobs = new JobsService(deps)
    const assignments = await jobs.acquire(user.userId, 'daily_sync', 'cron', 'elearning')
    await jobs.recordFailure(assignments.run.id, {
      source: 'fudan_elearning',
      stage: 'fetch',
      message: '作业平台暂不可用',
    })
    await jobs.finish(assignments.run.id, 'failed')
    const academic = await jobs.acquire(user.userId, 'daily_sync', 'cron', 'academic')
    await jobs.finish(academic.run.id, 'success', { stats: { awaitingSemester: 1 } })
    const credentials = new CredentialsService(deps)
    await credentials.putAi(user.userId, { apiKey: 'conversation-test-key-not-real' })
    await credentials.putFudan(user.userId, { username: 'status-fixture', password: 'fixture-only' })

    const task = await service.message(
      user.userId,
      request('上次 eLearning 和教务同步怎么样？全量的也说一下。'),
    )
    await flush()
    const result = await service.get(user.userId, task.id)
    expect(result.result?.tools.map(({ output }) => output)).toMatchObject([
      {
        scope: 'elearning',
        lastRun: { id: assignments.run.id, status: 'failed' },
        failures: [{ message: '作业平台暂不可用' }],
      },
      {
        scope: 'academic',
        lastRun: { id: academic.run.id, stats: { awaitingSemester: 1 } },
        failures: [],
      },
      { scope: 'full', lastRun: null, running: false, failures: [] },
    ])
    expect(fetchSchool).not.toHaveBeenCalled()
  })

  it('对话设置教务录入方式，先展示草稿，账号本人确认后独立生效', async () => {
    const model = conversationModel({ doGenerate: [
      call('get_school_intake', {}),
      call('prepare_school_intake', {
        changes: [
          { kind: 'exam', mode: 'confirm' },
          { kind: 'paper', mode: 'confirm' },
        ],
      }),
      final(),
    ] })
    const { service, flush, deps } = setup(model)
    const input = request('帮我把教务考试和论文都改成先确认')
    const task = await service.message(actor.userId, input)
    await flush()
    const ready = await service.get(actor.userId, task.id)
    expect(ready.result?.tools.map(({ name }) => name)).toEqual(['get_school_intake', 'prepare_school_intake'])
    const card = ready.schoolIntake
    expect(card).toMatchObject({ type: 'policy', mode: 'confirm', appliedAt: null })
    expect((await schoolIntakeRules(testDb, actor.userId)).map(({ mode }) => mode))
      .toEqual(['automatic', 'automatic', 'automatic'])
    const app = createApp(deps)
    const confirm = (headers: TestActor['headers']) => app.request(`/api/v1/agent/tasks/${task.id}/school-intake/confirm`, {
      method: 'POST', headers, body: JSON.stringify({ cardId: card!.id }),
    })
    expect((await confirm(other.headers)).status).toBe(404)
    const response = await confirm(actor.headers)
    expect(response.status).toBe(200)
    expect(agentTaskResponseSchema.parse(await response.json()).task.schoolIntake?.appliedAt).toBeTruthy()
    expect((await confirm(actor.headers)).status).toBe(200)
    expect(await schoolIntakeRules(testDb, actor.userId)).toMatchObject([
      { kind: 'course', mode: 'automatic', revision: 0 },
      { kind: 'exam', mode: 'confirm', revision: 1 },
      { kind: 'paper', mode: 'confirm', revision: 1 },
    ])
  })

  it('一句话调整不同类别的教务录入方式，同一确认原子保存并可重复读取', async () => {
    const user = await createTestActor()
    actors.push(user)
    const model = conversationModel({
      doGenerate: [
        call('prepare_school_intake', {
          changes: [
            { kind: 'course', mode: 'confirm' },
            { kind: 'exam', mode: 'automatic' },
            { kind: 'paper', mode: 'confirm' },
          ],
        }),
        final(),
      ],
    })
    const { service, flush, deps } = setup(model)
    await new CredentialsService(deps).putAi(user.userId, {
      apiKey: 'conversation-test-key-not-real',
    })
    const original = [
      { kind: 'course', mode: 'automatic', revision: 0 },
      { kind: 'exam', mode: 'confirm', revision: 1 },
      { kind: 'paper', mode: 'automatic', revision: 0 },
    ] as const
    await testDb
      .update(users)
      .set({ schoolIntake: [...original] })
      .where(eq(users.id, user.userId))
    const task = await service.message(
      user.userId,
      request('课表和论文等我确认，考试直接放进日历。'),
    )
    await flush()
    const card = (await service.get(user.userId, task.id)).schoolIntake
    expect(card).toMatchObject({
      type: 'policy',
      before: original,
      mode: { course: 'confirm', exam: 'automatic', paper: 'confirm' },
      appliedAt: null,
    })
    expect(await schoolIntakeRules(testDb, user.userId)).toEqual(original)

    const app = createApp(deps)
    const confirm = () =>
      app.request(`/api/v1/agent/tasks/${task.id}/school-intake/confirm`, {
        method: 'POST',
        headers: user.headers,
        body: JSON.stringify({ cardId: card!.id }),
      })
    const receipts = await Promise.all([confirm(), confirm()])
    for (const receipt of receipts) {
      expect(receipt.status).toBe(200)
      expect(
        agentTaskResponseSchema.parse(await receipt.json()).task.schoolIntake?.appliedAt,
      ).toBeTruthy()
    }
    expect(await schoolIntakeRules(testDb, user.userId)).toEqual([
      { kind: 'course', mode: 'confirm', revision: 1 },
      { kind: 'exam', mode: 'automatic', revision: 2 },
      { kind: 'paper', mode: 'confirm', revision: 1 },
    ])
  })

  it('原位改稿不写日程；审批精确保存改稿，模型不再调用，重试不重复添加', async () => {
    const model = conversationModel({ doGenerate: [propose('审批前的原安排', 'preview'), final()] })
    const { service, flush, deps } = setup(model)
    const task = await service.message(actor.userId, request('先看方案'))
    await flush()
    const preview = await service.get(actor.userId, task.id)
    expect(preview.status).toBe('preview')
    const original = preview.plan![0]!
    expect(original.kind).toBe('create')
    if (original.kind !== 'create') throw new Error('预览应当包含新日程')
    const plan: EventCommand[] = [
      {
        ...original,
        input: {
          ...original.input,
          title: '审批眼前改到十一点',
          startAt: '2026-11-09T03:00:00.000Z',
        },
      },
    ]
    const app = createApp(deps)
    const revise = await app.request(`/api/v1/agent/tasks/${task.id}/plan`, {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({ plan, clientUpdatedAt: preview.updatedAt }),
    })
    expect(revise.status).toBe(200)
    const draft = agentTaskResponseSchema.parse(await revise.json()).task
    expect(draft.preview?.filter((item) => 'event' in item)[0]?.event.startAt).toBe(
      '2026-11-09T03:00:00.000Z',
    )
    expect(await live('审批眼前改到十一点')).toHaveLength(0)
    expect(await live('审批前的原安排')).toHaveLength(0)
    await expect(service.apply(actor.userId, task.id, preview.updatedAt)).rejects.toThrow(
      '方案内容已变化',
    )
    const saved = await service.apply(actor.userId, task.id, draft.updatedAt)
    expect(saved.status).toBe('verified')
    expect(eventChanges(saved)[0]?.after.event).toMatchObject({
      id: original.id,
      title: '审批眼前改到十一点',
      startAt: '2026-11-09T03:00:00.000Z',
    })
    expect((await service.apply(actor.userId, task.id, draft.updatedAt)).changedEventIds).toEqual([
      original.id,
    ])
    expect(await live('审批眼前改到十一点')).toHaveLength(1)
    expect(model.doStreamCalls).toHaveLength(2)
    for (const path of ['plan', 'apply', 'edits']) {
      const body =
        path === 'plan'
          ? { plan, clientUpdatedAt: draft.updatedAt }
          : path === 'apply'
            ? { clientUpdatedAt: draft.updatedAt }
            : { plan, requestId: randomUUID(), message: '越权' }
      expect(
        (
          await app.request(`/api/v1/agent/tasks/${task.id}/${path}`, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await app.request(`/api/v1/agent/tasks/${task.id}/${path}`, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: other.headers,
          })
        ).status,
      ).toBe(404)
    }
  })

  it('后续对话替代旧方案；保存后的手动修改单独留档，旧撤销不能覆盖新修改', async () => {
    const model = conversationModel({
      doGenerate: [propose('被替代的方案', 'preview'), final(), propose('独立编辑的安排'), final()],
    })
    const { service, flush } = setup(model)
    const first = await service.message(actor.userId, request('先看旧方案'))
    await flush()
    const preview = await service.get(actor.userId, first.id)
    expect(preview.status).toBe('preview')
    const second = await service.message(actor.userId, {
      ...request('换成另外一项安排'),
      workItemId: first.workItemId!,
    })
    await flush()
    await expect(
      service.apply(actor.userId, first.id, (await service.get(actor.userId, first.id)).updatedAt),
    ).rejects.toThrow('该事项要求或适用约定已变化')
    const saved = await service.get(actor.userId, second.id)
    const row = eventChanges(saved)[0]!.after.event
    const input = {
      requestId: randomUUID(),
      message: '原位改到十一点',
      plan: [
        {
          kind: 'update' as const,
          id: row.id,
          input: { startAt: '2026-11-09T03:00:00.000Z', clientUpdatedAt: row.updatedAt },
        },
      ],
    }
    const edited = await service.edit(actor.userId, saved.id, input)
    expect(edited.status).toBe('verified')
    expect(edited.id).not.toBe(saved.id)
    expect((await service.edit(actor.userId, saved.id, input)).id).toBe(edited.id)
    expect(eventChanges(edited)[0]?.before?.event.startAt).toBe(row.startAt)
    expect(eventChanges(await service.get(actor.userId, saved.id))[0]?.after.event.startAt).toBe(
      row.startAt,
    )
    await expect(service.undo(actor.userId, saved.id)).rejects.toThrow('后来已有更改')
    expect((await live('独立编辑的安排'))[0]?.startAt?.toISOString()).toBe(
      '2026-11-09T03:00:00.000Z',
    )
    await expect(
      service.edit(actor.userId, saved.id, { ...input, message: '复用同一标识更改内容' }),
    ).rejects.toThrow('请求标识')
    await service.undo(actor.userId, edited.id)
    expect((await live('独立编辑的安排'))[0]?.startAt?.toISOString()).toBe(row.startAt)
    await service.undo(actor.userId, saved.id)
    expect(await live('独立编辑的安排')).toHaveLength(0)
    expect(model.doStreamCalls).toHaveLength(4)
  })

  it('真实部分输出在运行中持久可读；停止后迟到的文字不能覆盖记录', async () => {
    const persisted = barrier()
    const release = barrier()
    const query = AgentService.prototype.query
    const observe = vi.spyOn(AgentService.prototype, 'query').mockImplementation(function (
      this: AgentService,
      ...args
    ) {
      const draft = args[4]
      if (draft?.onOutput) {
        const output = draft.onOutput
        args[4] = {
          ...draft,
          onOutput: async (...values) => {
            await output(...values)
            persisted.release()
          },
        }
      }
      return query.apply(this, args)
    })
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<StreamPart>({
          async start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            controller.enqueue({ type: 'text-start', id: 'reply' })
            controller.enqueue({ type: 'text-delta', id: 'reply', delta: '真实的部分回复' })
            await release.promise
            controller.enqueue({ type: 'text-delta', id: 'reply', delta: '不应保存的迟到文字' })
            controller.enqueue({ type: 'text-end', id: 'reply' })
            controller.enqueue({
              type: 'finish',
              finishReason: final().finishReason,
              usage: final().usage,
            })
            controller.close()
          },
        }),
      }),
    })
    const { service, flush } = setup(model)
    const input = request('持续输出并可停止')
    try {
      await service.message(actor.userId, input)
      await persisted.promise
      const partial = await service.get(actor.userId, input.requestId)
      expect(partial.status).toBe('running')
      expect(partial.result).toBeNull()
      expect(partial.activity.find((entry) => entry.kind === 'reply')).toMatchObject({
        step: 0,
        details: '真实的部分回复',
      })
      const stopped = await service.stop(actor.userId, input.requestId)
      release.release()
      await flush()
      const after = await service.get(actor.userId, input.requestId)
      expect(after.status).toBe('stopped')
      expect(after.activity).toEqual(stopped.activity)
      expect(after.committedAt).toBeNull()
      expect(JSON.stringify(after)).not.toContain('不应保存的迟到文字')
    } finally {
      release.release()
      await flush()
      observe.mockRestore()
    }
  })
})

function eventChanges(task: AgentTask) {
  return task.changes.filter(
    (change): change is Extract<AgentTask['changes'][number], { after: { event: unknown } }> =>
      'event' in change.after,
  )
}
