import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { simulateReadableStream, tool, type ModelMessage } from 'ai'
import { and, eq } from 'drizzle-orm'
import { agentQueryResponseSchema } from '@tm/shared/contracts'
import { z } from 'zod'
import { createApp } from '../src/app.js'
import { calendarMarkers, credentials } from '../src/db/schema.js'
import { AgentService } from '../src/services/agent.js'
import { CredentialsService } from '../src/services/credentials.js'
import { EventsService } from '../src/services/events.js'
import { JobsService } from '../src/services/jobs.js'
import { SemestersService } from '../src/services/semesters.js'
import { TasksService } from '../src/services/tasks.js'
import { agentDateContext, createReadTools } from '../src/services/agent/readTools.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  testEnv,
  type TestActor,
} from './helpers.js'

type ModelReply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
function reply(
  content: ModelReply['content'],
  reason: 'stop' | 'tool-calls' | 'length' = 'stop',
): ModelReply {
  return {
    content,
    finishReason: { unified: reason, raw: reason },
    usage: {
      inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 7, text: 7, reasoning: 0 },
    },
    warnings: [],
  }
}
function call(toolName: string, input: unknown): ModelReply {
  return reply(
    [{ type: 'tool-call', toolCallId: 'call-1', toolName, input: JSON.stringify(input) }],
    'tool-calls',
  )
}
const final = () => reply([{ type: 'text', text: '已读取真实安排；本次没有修改数据。' }])
const API = '/api/v1'
const KEY = 'agent-test-key-never-a-real-credential'
const dates = { startDate: '2027-01-11', endDate: '2027-01-12' }
const now = new Date('2026-12-31T16:30:00Z')

describe('Agent 日期上下文', () => {
  it('跨年与UTC午夜使用上海业务日，普通下周以周一开始', () => {
    const context = agentDateContext(makeTestDeps(), now)
    expect(context.businessDate).toBe('2027-01-01')
    expect(context.ranges.nextWeek).toEqual({ startDate: '2027-01-04', endDate: '2027-01-11' })
    expect(context.ranges.thisWeek).toEqual({ startDate: '2026-12-28', endDate: '2027-01-04' })
  })
})

describe.skipIf(!hasDatabase)('Agent：真实数据库、模型协议替身', () => {
  const actors: TestActor[] = []
  let actor: TestActor
  let other: TestActor
  let unconfigured: TestActor
  let otherEventId: string
  const deps = makeTestDeps()
  beforeAll(async () => {
    actor = await createTestActor()
    actors.push(actor)
    other = await createTestActor()
    actors.push(other)
    unconfigured = await createTestActor()
    actors.push(unconfigured)
    await new CredentialsService(deps).putAi(actor.userId, { apiKey: KEY })
    const event = await new EventsService(deps).create(actor.userId, {
      title: '可取消的重复课程',
      startAt: '2027-01-04T01:00:00Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=3',
    })
    await new EventsService(deps).patchOccurrence(actor.userId, event.id, {
      recurrenceAt: '2027-01-11T01:00:00Z',
      clientUpdatedAt: event.updatedAt,
      cancelled: true,
    })
    otherEventId = (
      await new EventsService(deps).create(other.userId, {
        title: '其他账号的秘密安排',
        startAt: '2027-01-11T02:00:00Z',
        durationMin: 60,
      })
    ).id
  }, 30_000)
  afterAll(async () => {
    const cleanup = await Promise.allSettled(actors.map((a) => deleteTestActor(a)))
    const failures = cleanup.filter((r) => r.status === 'rejected')
    if (failures.length)
      throw new AggregateError(
        failures.map((r) => r.reason),
        '清理Agent测试账号失败',
      )
  })

  it('AI凭据API加密保存，状态不回显，更新只有一行；其他账号不共享，删除幂等', async () => {
    const app = createApp(deps)
    const target = `${API}/credentials/ai`
    const request = (method: string, body?: unknown) =>
      app.request(target, {
        method,
        headers: unconfigured.headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    expect((await request('GET')).status).toBe(200)
    const saved = await request('PUT', { apiKey: KEY })
    expect(saved.status).toBe(200)
    expect(await saved.text()).not.toContain(KEY)
    await request('PUT', { apiKey: `${KEY}-updated` })
    const rows = await testDb
      .select()
      .from(credentials)
      .where(and(eq(credentials.userId, unconfigured.userId), eq(credentials.kind, 'ai')))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.encryptedPayload).not.toContain(KEY)
    expect(await new CredentialsService(deps).getAiPayload(unconfigured.userId)).toEqual({
      apiKey: `${KEY}-updated`,
    })
    expect(await new CredentialsService(deps).getAiPayload(other.userId)).toBeNull()
    expect((await request('DELETE')).status).toBe(200)
    expect((await request('DELETE')).status).toBe(200)
    expect(await (await request('GET')).json()).toMatchObject({
      credential: { configured: false, updatedAt: null },
    })
  })

  it('未登录和缺密钥都拒绝，不调用模型；拒绝额外userId', async () => {
    const model = new MockLanguageModelV4({ doGenerate: final() })
    const app = createApp(makeTestDeps(testDb, { agentModel: model }))
    expect((await app.request(`${API}/agent/query`, { method: 'POST' })).status).toBe(401)
    expect((await app.request(`${API}/credentials/ai`)).status).toBe(401)
    const missing = await app.request(`${API}/agent/query`, {
      method: 'POST',
      headers: other.headers,
      body: JSON.stringify({ message: '查日程' }),
    })
    expect(missing.status).toBe(409)
    const forged = await app.request(`${API}/agent/query`, {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({ message: '查日程', userId: other.userId }),
    })
    expect(forged.status).toBe(400)
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('读取月历的调休和个人标识，排除其他账号并明确未覆盖年份', async () => {
    await testDb.insert(calendarMarkers).values([
      { userId: actor.userId, date: new Date('2026-10-09'), kind: 'custom', label: '我的纪念日' },
      { userId: other.userId, date: new Date('2026-10-09'), kind: 'custom', label: '别人的纪念日' },
    ])
    const model = new MockLanguageModelV4({
      doGenerate: [call('list_calendar_markers', { year: 2026 }), final()],
    })
    const depsWithModel = makeTestDeps(testDb, { agentModel: model })
    const result = await new AgentService(depsWithModel).query(actor.userId, '国庆怎么放假和调休？')
    expect(result.tools[0]?.output).toMatchObject({
      year: 2026,
      nextOffset: null,
      markers: expect.arrayContaining([
        { date: '2026-10-01', kind: 'holiday', label: '国庆节放假' },
        { date: '2026-10-10', kind: 'adjusted_workday', label: '国庆节调休上班' },
        { date: '2026-10-09', kind: 'custom', label: '我的纪念日' },
      ]),
    })
    expect(JSON.stringify(result.tools)).not.toContain('别人的纪念日')
    const tools = createReadTools(deps, actor.userId, now, () => {})
    await expect(
      tools.list_calendar_markers.execute!(
        { year: 2999 },
        { toolCallId: 'uncovered', messages: [], context: {} },
      ),
    ).rejects.toThrow('预设只覆盖')
  })

  it('查询既有全量同步失败和分页，不读取其他账号或诊断原文', async () => {
    const jobs = new JobsService(deps)
    const own = await jobs.acquire(actor.userId, 'daily_sync', 'manual')
    const foreign = await jobs.acquire(other.userId, 'daily_sync', 'manual')
    await jobs.recordFailure(own.run.id, {
      source: 'fudan_course',
      stage: 'fetch',
      message: '学校暂未返回课表',
      actual: '教务响应原文',
    })
    await jobs.recordFailure(own.run.id, {
      source: 'fudan_exam',
      stage: 'parse',
      message: '缺少考试时间',
    })
    await jobs.finish(own.run.id, 'failed')
    await jobs.finish(foreign.run.id, 'failed', { errorSummary: '别人的学校错误' })
    const tool = createReadTools(deps, actor.userId, now, () => {}).get_school_sync_status
    const options = { toolCallId: 'status', messages: [], context: {} }
    const first = await tool.execute!({ limit: 1 }, options)
    const second = await tool.execute!({ limit: 1, offset: 1 }, options)
    expect(first).toMatchObject({
      lastRun: { id: own.run.id, status: 'failed' },
      running: false,
      nextOffset: 1,
    })
    expect(second).toMatchObject({ nextOffset: null })
    expect([first, second]).toEqual(
      expect.arrayContaining(
        ['学校暂未返回课表', '缺少考试时间'].map((message) =>
          expect.objectContaining({ failures: [expect.objectContaining({ message })] }),
        ),
      ),
    )
    expect(JSON.stringify([first, second])).not.toMatch(/教务响应原文|别人的学校错误/)
  })

  it('真实工具保留取消标记，但计算空档排除它且不读取其他账号', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [call('list_events', dates), final()] })
    const result = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
      actor.userId,
      '查询安排',
      now,
    )
    expect(result.tools).toHaveLength(1)
    expect(result.tools[0]?.output).toMatchObject({
      instances: [{ title: '可取消的重复课程', cancelled: true }],
    })
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('可取消的重复课程')
    expect(JSON.stringify(result)).not.toContain('其他账号的秘密安排')
    expect(JSON.stringify(model.doGenerateCalls)).not.toContain(KEY)
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 14, totalTokens: 24 })
    const freeModel = new MockLanguageModelV4({
      doGenerate: [
        call('find_free_time', {
          ...dates,
          earliestMinute: 480,
          latestMinute: 720,
          durationMin: 60,
        }),
        final(),
      ],
    })
    const free = await new AgentService(makeTestDeps(testDb, { agentModel: freeModel })).query(
      actor.userId,
      '查询空档',
      now,
    )
    expect(free.tools[0]?.output).toMatchObject({
      gaps: [{ startAt: '2027-01-11T00:00:00.000Z', endAt: '2027-01-11T04:00:00.000Z' }],
    })
    expect(free.mode).toBe('read_only')
  })

  it('空档合并重叠占用，并处理跨日、全天和挪动发生', async () => {
    const local = await createTestActor()
    actors.push(local)
    const service = new EventsService(deps)
    await service.create(local.userId, {
      title: '跨日',
      startAt: '2027-01-10T15:00:00Z',
      durationMin: 600,
    })
    await service.create(local.userId, {
      title: '重叠',
      startAt: '2027-01-11T00:30:00Z',
      durationMin: 90,
    })
    const series = await service.create(local.userId, {
      title: '移动',
      startAt: '2027-01-04T02:00:00Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=2',
    })
    await service.patchOccurrence(local.userId, series.id, {
      clientUpdatedAt: series.updatedAt,
      recurrenceAt: '2027-01-11T02:00:00Z',
      startAt: '2027-01-11T03:00:00Z',
    })
    await service.create(local.userId, {
      title: '全天',
      isAllDay: true,
      startAt: '2027-01-11T16:00:00Z',
      durationMin: 1440,
    })
    const tools = createReadTools(deps, local.userId, now, () => {})
    const input = {
      startDate: '2027-01-11',
      endDate: '2027-01-13',
      earliestMinute: 480,
      latestMinute: 720,
      durationMin: 60,
    }
    const result = await tools.find_free_time.execute!(input, {
      toolCallId: 'free',
      messages: [],
      context: {},
    })
    expect(result).toMatchObject({
      gaps: [{ startAt: '2027-01-11T02:00:00.000Z', endAt: '2027-01-11T03:00:00.000Z' }],
    })
  })

  it('无权读取返回真实工具错误，模型可改查当前账号且不会取得其他账号数据', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [call('get_event', { id: otherEventId }), call('list_events', dates), final()],
    })
    const result = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
      actor.userId,
      '查这个id',
    )
    expect(result.status).toBe('completed')
    expect(result.tools[0]?.output).toMatchObject({ error: { name: 'NotFoundError' } })
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('不存在或无权访问')
    expect(JSON.stringify(result)).not.toContain('其他账号的秘密安排')
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('非法工具参数和未知工具同样反馈给模型，修正后继续查询', async () => {
    for (const first of [
      call('list_events', { ...dates, startDate: '不存在的日期' }),
      call('delete_event', { id: otherEventId }),
    ]) {
      const model = new MockLanguageModelV4({
        doGenerate: [first, call('list_events', dates), final()],
      })
      const result = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
        actor.userId,
        '查询',
      )
      expect(result.status).toBe('completed')
      expect(result.tools[0]?.output).toHaveProperty('error')
      if (first.content[0]?.type === 'tool-call' && first.content[0].toolName === 'list_events') {
        const error = (result.tools[0]?.output as { error: unknown }).error
        expect(error).toMatchObject({
          name: 'AI_InvalidToolInputError',
          details: [expect.objectContaining({ path: ['startDate'], message: expect.any(String) })],
        })
        expect(JSON.stringify(error)).not.toContain('不存在的日期')
      }
      expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('error-text')
      expect(result.tools[1]?.output).toHaveProperty('instances')
      expect(model.doGenerateCalls).toHaveLength(3)
    }
  })

  it.each(['截断的 JSON', '不符合工具契约的 JSON'])(
    '%s 不进入过程、模型提示或持久恢复消息，修正后继续执行',
    async (kind) => {
      const invalidCommand = '无效命令片段'.repeat(1000)
      const truncated = kind === '截断的 JSON'
      const invalid = truncated
        ? '{"command":"' + invalidCommand
        : JSON.stringify({ command: [invalidCommand] })
      const input = { command: 'Write-Output 42' }
      const replies = [
        reply(
          [{ type: 'tool-call', toolCallId: 'invalid', toolName: 'run_command', input: invalid }],
          truncated ? 'length' : 'tool-calls',
        ),
        reply(
          [
            {
              type: 'tool-call',
              toolCallId: 'corrected',
              toolName: 'run_command',
              input: JSON.stringify(input),
            },
          ],
          'tool-calls',
        ),
        final(),
      ]
      const model = new MockLanguageModelV4({
        doStream: async () => {
          const { content, finishReason, usage } = replies.shift()!
          const part = content[0]!
          if (part.type !== 'text' && part.type !== 'tool-call') throw new Error('无效流式测试夹具')
          return {
            stream: simulateReadableStream({
              chunks: [
                ...(part.type === 'text'
                  ? [
                      { type: 'text-start' as const, id: 'reply' },
                      { type: 'text-delta' as const, id: 'reply', delta: part.text },
                      { type: 'text-end' as const, id: 'reply' },
                    ]
                  : [part]),
                { type: 'finish' as const, finishReason, usage },
              ],
            }),
          }
        },
      })
      const service = new AgentService(makeTestDeps(testDb, { agentModel: model }))
      const activities: unknown[] = []
      const draft = {
        history: [],
        tools: () => ({
          run_command: tool({
            inputSchema: z.object({ command: z.string() }),
            outputSchema: z.unknown(),
          }),
        }),
        onActivity: async (activity: unknown) => {
          activities.push(activity)
        },
        onOutput: async () => {},
      }
      const result = await service.query(actor.userId, '运行测试命令', now, undefined, draft)
      expect(result.tools).toEqual([
        {
          name: 'run_command',
          input: null,
          output: {
            error: {
              name: 'AI_InvalidToolInputError',
              message: expect.stringContaining(truncated ? '完整 JSON' : '参数校验失败'),
              details: truncated
                ? { name: 'AI_JSONParseError', position: invalid.length }
                : [expect.objectContaining({ path: ['command'] })],
            },
          },
        },
      ])
      const suspension = result.suspension!
      expect(suspension.calls).toEqual([
        { toolName: 'run_command', toolCallId: 'corrected', input },
      ])
      const resumeMessages: ModelMessage[] = [
        ...suspension.messages,
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'corrected',
              toolName: 'run_command',
              output: { type: 'text', value: '42' },
            },
          ],
        },
      ]
      const resumed = await service.query(actor.userId, '运行测试命令', now, undefined, {
        ...draft,
        resumeMessages,
        consecutiveFailures: suspension.consecutiveFailures,
      })
      expect(resumed.status).toBe('completed')
      for (const messages of [
        model.doStreamCalls[1]?.prompt,
        suspension.messages,
        model.doStreamCalls[2]?.prompt,
      ]) {
        const serialized = JSON.stringify(messages)
        expect(serialized).toContain(truncated ? 'AI_JSONParseError' : '参数校验失败')
        expect(serialized).not.toContain('无效命令片段')
        expect(messages).toContainEqual(
          expect.objectContaining({
            role: 'assistant',
            content: expect.arrayContaining([
              expect.objectContaining({ toolCallId: 'invalid', input: {} }),
            ]),
          }),
        )
        expect(messages).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            content: expect.arrayContaining([expect.objectContaining({ toolCallId: 'invalid' })]),
          }),
        )
      }
      expect(JSON.stringify(activities)).not.toContain('无效命令片段')
      expect(model.doStreamCalls).toHaveLength(3)
    },
  )

  it('同一步中单个工具失败不会阻止其他有效工具，真实错误与成功结果都保留', async () => {
    const readSemester = vi.spyOn(SemestersService.prototype, 'get')
    try {
      for (const first of [
        call('get_event', { id: otherEventId }),
        call('list_events', { startDate: '非法日期' }),
        call('unknown_tool', {}),
      ]) {
        const model = new MockLanguageModelV4({
          doGenerate: [
            reply(
              [
                ...first.content,
                { type: 'tool-call', toolCallId: 'call-2', toolName: 'get_context', input: '{}' },
              ],
              'tool-calls',
            ),
            final(),
          ],
        })
        const result = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
          actor.userId,
          '查询',
        )
        expect(result.status).toBe('completed')
        expect(result.tools).toHaveLength(2)
        expect(
          result.tools.some(
            (item) => item.name === 'get_context' && 'businessDate' in (item.output as object),
          ),
        ).toBe(true)
        expect(model.doGenerateCalls).toHaveLength(2)
      }
      expect(readSemester).toHaveBeenCalledTimes(3)
    } finally {
      readSemester.mockRestore()
    }
  })

  it('连续三次失败才中止，非法参数和未知工具都计数，不执行第四步', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        call('get_event', { id: otherEventId }),
        call('list_events', { ...dates, startDate: '非法日期' }),
        call('unknown_tool', {}),
        final(),
      ],
    })
    await expect(
      new AgentService(makeTestDeps(testDb, { agentModel: model })).query(actor.userId, '查询'),
    ).rejects.toMatchObject({ details: { message: expect.stringContaining('工具连续失败3次') } })
    expect(model.doGenerateCalls).toHaveLength(3)
  })

  it('成功工具重置连续失败计数，累计四次失败仍可继续', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        call('get_event', { id: otherEventId }),
        call('get_event', { id: otherEventId }),
        call('get_context', {}),
        call('unknown_tool', {}),
        call('list_events', { ...dates, startDate: '非法日期' }),
        final(),
      ],
    })
    const result = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
      actor.userId,
      '查询',
    )
    expect(result.status).toBe('completed')
    expect(result.tools).toHaveLength(5)
    expect(model.doGenerateCalls).toHaveLength(6)
  })

  it('工具过程持久化失败仍立即中止，不读取后续数据', async () => {
    const readSemester = vi.spyOn(SemestersService.prototype, 'get')
    const model = new MockLanguageModelV4({ doGenerate: [call('get_context', {}), final()] })
    try {
      await expect(
        new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
          actor.userId,
          '查询',
          now,
          undefined,
          {
            history: [],
            tools: () => ({}),
            onActivity: async () => {
              throw new Error('测试：过程保存失败')
            },
          },
        ),
      ).rejects.toMatchObject({ details: { message: '测试：过程保存失败' } })
      expect(readSemester).not.toHaveBeenCalled()
      expect(model.doGenerateCalls).toHaveLength(1)
    } finally {
      readSemester.mockRestore()
    }
  })

  it('101次长标题日程按字符预算分页，取消及关联语义保留，全文仅单条读取', async () => {
    const local = await createTestActor()
    actors.push(local)
    const service = new EventsService(deps)
    const event = await service.create(local.userId, {
      title: '分页日程' + '长'.repeat(490),
      description: '完整说明'.repeat(4000),
      startAt: '2026-11-02T01:00:00Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=DAILY;COUNT=101',
    })
    await service.patchOccurrence(local.userId, event.id, {
      clientUpdatedAt: event.updatedAt,
      recurrenceAt: '2026-11-03T01:00:00Z',
      cancelled: true,
    })
    const tools = createReadTools(deps, local.userId, now, () => {})
    const options = { toolCallId: 'page', messages: [], context: {} }
    const instances: { sourceEventId: string; recurrenceAt: string; cancelled: boolean }[] = []
    let offset: number | null = 0
    let pages = 0
    while (offset !== null) {
      const page = await tools.list_events.execute!(
        { startDate: '2026-11-02', endDate: '2027-02-11', limit: 100, offset },
        options,
      )
      if (!('instances' in page)) throw new Error('查询应返回单份分页结果')
      expect(page).toMatchObject({ total: 101, offset })
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(24_000)
      expect(JSON.stringify(page)).not.toContain('完整说明')
      instances.push(...page.instances)
      offset = page.nextOffset
      if (++pages > 10) throw new Error('分页没有前进')
    }
    expect(pages).toBeGreaterThan(1)
    expect(instances).toHaveLength(101)
    expect(new Set(instances.map((i) => `${i.sourceEventId}@${i.recurrenceAt}`)).size).toBe(101)
    expect(instances.filter((i) => i.cancelled)).toHaveLength(1)
    expect(instances.every((i) => i.sourceEventId === event.id)).toBe(true)
    const detail = await tools.get_event.execute!({ id: event.id }, options)
    expect(detail).toMatchObject({ description: '完整说明'.repeat(4000) })
  })

  it('学期69天空档分页后完整无遗漏，空结果和越界offset不假装完整', async () => {
    const local = await createTestActor()
    actors.push(local)
    const tools = createReadTools(deps, local.userId, now, () => {})
    const options = { toolCallId: 'free-page', messages: [], context: {} }
    const input = {
      startDate: '2026-11-02',
      endDate: '2027-01-10',
      earliestMinute: 840,
      latestMinute: 1080,
      durationMin: 60,
    }
    const first = await tools.find_free_time.execute!(input, options)
    if (!('gaps' in first)) throw new Error('查询应返回单份分页结果')
    expect(first).toMatchObject({ total: 69, offset: 0, nextOffset: 50 })
    const second = await tools.find_free_time.execute!(
      { ...input, offset: first.nextOffset! },
      options,
    )
    if (!('gaps' in second)) throw new Error('查询应返回单份分页结果')
    expect(second).toMatchObject({ total: 69, offset: 50, nextOffset: null })
    expect([...first.gaps, ...second.gaps]).toHaveLength(69)
    expect(second.gaps.at(-1)?.startAt).toBe('2027-01-09T06:00:00.000Z')
    expect(
      await tools.list_events.execute!(
        { startDate: input.startDate, endDate: input.endDate },
        options,
      ),
    ).toMatchObject({ instances: [], total: 0, nextOffset: null })
    await expect(tools.find_free_time.execute!({ ...input, offset: 70 }, options)).rejects.toThrow(
      '分页起点超过结果总数',
    )
  })

  it('待办分页保留真实id和筛选，不将未读页当成空结果', async () => {
    const local = await createTestActor()
    actors.push(local)
    const service = new TasksService(deps)
    const ids: string[] = []
    const deadline = '2026-11-09T21:15:00.000Z'
    ids.push((await service.create(local.userId, { title: '分页待办0', deadline })).id)
    for (let i = 1; i < 3; i++)
      ids.push((await service.create(local.userId, { title: `分页待办${i}` })).id)
    const tools = createReadTools(deps, local.userId, now, () => {})
    const options = { toolCallId: 'task-page', messages: [], context: {} }
    const first = await tools.list_tasks.execute!(
      { status: 'open', titleContains: '分页待办', limit: 2 },
      options,
    )
    if (!('tasks' in first)) throw new Error('查询应返回单份分页结果')
    const second = await tools.list_tasks.execute!(
      { status: 'open', titleContains: '分页待办', limit: 2, offset: first.nextOffset! },
      options,
    )
    if (!('tasks' in second)) throw new Error('查询应返回单份分页结果')
    expect(first).toMatchObject({ total: 3, nextOffset: 2, timezone: 'Asia/Shanghai' })
    expect(first.tasks[0]).toMatchObject({
      id: ids[0],
      deadline,
      deadlineLocal: '2026-11-10 05:15',
    })
    expect(first.tasks[1]?.deadlineLocal).toBeNull()
    expect(second).toMatchObject({ total: 3, nextOffset: null })
    expect([...first.tasks, ...second.tasks].map((i) => i.id).sort()).toEqual(ids.sort())
  })

  it('达到步数上限如实返回未完成，保留实际查询记录；空响应不能报成功', async () => {
    let calls = 0
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        reply(
          [
            {
              type: 'tool-call',
              toolCallId: `context-${++calls}`,
              toolName: 'get_context',
              input: '{}',
            },
          ],
          'tool-calls',
        ),
    })
    const result = await new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
      actor.userId,
      '查询',
    )
    expect(result.status).toBe('limited')
    expect(result.tools).toHaveLength(8)
    expect(model.doGenerateCalls).toHaveLength(8)
    const empty = new MockLanguageModelV4({ doGenerate: reply([]) })
    await expect(
      new AgentService(makeTestDeps(testDb, { agentModel: empty })).query(actor.userId, '查询'),
    ).rejects.toMatchObject({ details: { message: '模型返回空内容' } })
    expect(empty.doGenerateCalls).toHaveLength(1)
    const unknown = new MockLanguageModelV4({
      doGenerate: {
        ...final(),
        finishReason: { unified: 'other', raw: 'unexpected-reason' },
      },
    })
    await expect(
      new AgentService(makeTestDeps(testDb, { agentModel: unknown })).query(actor.userId, '查询'),
    ).rejects.toMatchObject({ details: { message: '模型未正常完成：other' } })
    expect(unknown.doGenerateCalls).toHaveLength(1)
  })

  it('模型错误原文脱敏后返回502，不记录包含鉴权头的错误对象，也不重试', async () => {
    const error = Object.assign(new Error(`上游鉴权失败 ${KEY}`), {
      responseBody: `原始响应 ${KEY}`,
      statusCode: 401,
      request: { headers: { Authorization: KEY } },
    })
    const generate = vi.fn(async () => {
      throw error
    })
    const model = new MockLanguageModelV4({ doGenerate: generate })
    const log = vi.spyOn(console, 'error')
    try {
      const app = createApp(makeTestDeps(testDb, { agentModel: model }))
      const response = await app.request(`${API}/agent/query`, {
        method: 'POST',
        headers: actor.headers,
        body: JSON.stringify({ message: '查日程' }),
      })
      expect(response.status).toBe(502)
      const raw = await response.text()
      expect(raw).toContain('原始响应')
      expect(raw).not.toContain(KEY)
      expect(raw).not.toContain('Authorization')
      expect(log).not.toHaveBeenCalled()
      expect(generate).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
    }
  })

  it('取消请求后不调用模型；模型输出用尽时明确标为未完成', async () => {
    const model = new MockLanguageModelV4({ doGenerate: final() })
    await expect(
      new AgentService(makeTestDeps(testDb, { agentModel: model })).query(
        actor.userId,
        '查询',
        now,
        AbortSignal.abort(),
      ),
    ).rejects.toMatchObject({ name: 'AgentExecutionError' })
    expect(model.doGenerateCalls).toHaveLength(0)
    const limited = new MockLanguageModelV4({
      doGenerate: reply([{ type: 'text', text: '不完整输出' }], 'length'),
    })
    const response = await new AgentService(makeTestDeps(testDb, { agentModel: limited })).query(
      actor.userId,
      '查询',
    )
    expect(response.status).toBe('limited')
    expect(response.text).toContain('尚未完成')
  })

  it('HTTP返回契约包含实际工具结果，凭据不进入模型或响应', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [call('get_context', {}), final()] })
    const app = createApp(makeTestDeps(testDb, { agentModel: model }))
    const response = await app.request(`${API}/agent/query`, {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({ message: '今天是几号' }),
    })
    expect(response.status).toBe(200)
    const result = agentQueryResponseSchema.parse(await response.json())
    expect(result.tools[0]?.name).toBe('get_context')
    expect(JSON.stringify(result)).not.toContain(KEY)
    expect(JSON.stringify(model.doGenerateCalls)).not.toContain(testEnv.CREDENTIAL_MASTER_KEY)
  })
})
