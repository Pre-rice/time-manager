import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tool } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import { AgentService } from '../src/services/agent.js'
import { CredentialsService } from '../src/services/credentials.js'
import { AgentMemoryService } from '../src/services/agent/memory.js'
import { makeTestDeps } from './helpers.js'

type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer T> ? T : never

/** 模型遵守真实取消信号，虚拟时间只用于复现正常多步耗时及卡住的步骤。 */
async function delay(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function slowModel(ms: number, finalStep = 3) {
  let step = 0
  const next = async (signal?: AbortSignal): Promise<Reply> => {
    await delay(ms, signal)
    step++
    return {
      content:
        step === finalStep
          ? [{ type: 'text', text: '已完成本轮查询。' }]
          : [{ type: 'tool-call', toolCallId: `check-${step}`, toolName: 'check', input: '{}' }],
      finishReason: {
        unified: step === finalStep ? 'stop' : 'tool-calls',
        raw: step === finalStep ? 'stop' : 'tool-calls',
      },
      usage: {
        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 7, text: 7, reasoning: 0 },
      },
      warnings: [],
    }
  }
  return new MockLanguageModelV4({
    doGenerate: ({ abortSignal }) => next(abortSignal),
    doStream: async ({ abortSignal }) => {
      const reply = await next(abortSignal)
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            for (const part of reply.content) {
              if (part.type === 'tool-call') controller.enqueue(part)
              else if (part.type === 'text') {
                controller.enqueue({ type: 'text-start', id: 'reply' })
                controller.enqueue({ type: 'text-delta', id: 'reply', delta: part.text })
                controller.enqueue({ type: 'text-end', id: 'reply' })
              }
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

function streamingModel(delays: number[]) {
  return new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      let index = 0
      const stream = new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] })
          controller.enqueue({ type: 'reasoning-start', id: 'thinking' })
        },
        async pull(controller) {
          const wait = delays[index++]
          if (wait !== undefined) {
            await delay(wait, abortSignal)
            controller.enqueue({ type: 'reasoning-delta', id: 'thinking', delta: '推理内容。' })
            return
          }
          controller.enqueue({ type: 'reasoning-end', id: 'thinking' })
          controller.enqueue({ type: 'text-start', id: 'reply' })
          controller.enqueue({ type: 'text-delta', id: 'reply', delta: '已完成本轮查询。' })
          controller.enqueue({ type: 'text-end', id: 'reply' })
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 7, text: 5, reasoning: 2 },
            },
          })
          controller.close()
        },
      })
      return { stream }
    },
  })
}

describe('模型请求的固定规则与实时上下文', () => {
  beforeEach(() => {
    vi.spyOn(CredentialsService.prototype, 'getAiPayload').mockResolvedValue({
      apiKey: 'prompt-test-key-not-real',
    })
  })
  afterEach(() => vi.restoreAllMocks())

  function system(model: MockLanguageModelV4, index: number) {
    const message = model.doGenerateCalls[index]!.prompt.find((item) => item.role === 'system')
    if (!message || typeof message.content !== 'string') throw new Error('缺少系统规则')
    return message.content
  }

  function commonPrefix(left: string, right: string) {
    let end = 0
    while (end < left.length && left[end] === right[end]) end++
    return left.slice(0, end)
  }

  function completedModel() {
    return new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text', text: '请求核验完成。' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        warnings: [],
        usage: {
          inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 7, text: 7, reasoning: 0 },
        },
      }),
    })
  }

  it.each([false, true])('正文在摘要工具前输出时保留完整回答（流式=%s）', async (streaming) => {
    let index = 0
    const next = (): Reply => {
      const current = index++
      return {
        content:
          current === 0
            ? [
                { type: 'text', text: '正在读取材料。' },
                { type: 'tool-call', toolCallId: 'read', toolName: 'check', input: '{}' },
              ]
            : current === 1
              ? [
                  { type: 'text', text: 'The project is named the Qingzhu Plan.' },
                  {
                    type: 'tool-call',
                    toolCallId: 'summary',
                    toolName: 'record_work_summary',
                    input: '{}',
                  },
                ]
              : [{ type: 'text', text: '英文版已在上方给出。' }],
        finishReason: {
          unified: current < 2 ? 'tool-calls' : 'stop',
          raw: current < 2 ? 'tool-calls' : 'stop',
        },
        warnings: [],
        usage: {
          inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 7, text: 7, reasoning: 0 },
        },
      }
    }
    const model = new MockLanguageModelV4({
      doGenerate: async () => next(),
      doStream: async () => {
        const reply = next()
        return {
          stream: new ReadableStream<StreamPart>({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] })
              for (const part of reply.content) {
                if (part.type === 'tool-call') controller.enqueue(part)
                else if (part.type === 'text') {
                  controller.enqueue({ type: 'text-start', id: 'reply' })
                  controller.enqueue({ type: 'text-delta', id: 'reply', delta: part.text })
                  controller.enqueue({ type: 'text-end', id: 'reply' })
                }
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
    const onOutput = vi.fn(async () => {})
    const result = await new AgentService(makeTestDeps(undefined, { agentModel: model })).query(
      'prompt-user',
      '只本次用英文写报告开头',
      new Date(),
      undefined,
      {
        history: [],
        tools: () => ({
          check: tool({ inputSchema: z.object({}), execute: async () => ({ text: '真实材料' }) }),
          record_work_summary: tool({
            inputSchema: z.object({}),
            execute: async () => ({ staged: true }),
          }),
        }),
        ...(streaming ? { onOutput } : {}),
      },
    )
    expect(result.text).toBe('The project is named the Qingzhu Plan.\n\n英文版已在上方给出。')
    expect(result.text).not.toContain('正在读取材料')
    expect(index).toBe(3)
    if (streaming)
      expect(onOutput).toHaveBeenCalledWith('reply', 'The project is named the Qingzhu Plan.', 1)
  })

  it('日期和工作区变化不打断固定规则，实时环境及用户消息分别进入本轮请求', async () => {
    const model = completedModel()
    const service = new AgentService(makeTestDeps(undefined, { agentModel: model }))
    const times = ['2026-11-11T00:00:00Z', '2026-11-12T00:01:00Z']
    const environments = ['本轮目录甲；仅可读取。', '本轮目录乙；需审批命令。']
    for (let i = 0; i < times.length; i++) {
      await service.query('prompt-user', `本轮要求${i}`, new Date(times[i]!), undefined, {
        history: [],
        extraInstructions: environments[i]!,
        tools: () => ({}),
      })
    }
    const prompts = [system(model, 0), system(model, 1)]
    const prefix = commonPrefix(prompts[0]!, prompts[1]!)
    expect(prefix).toContain('工具报错会返回真实原因和详情')
    expect(prefix).toContain('无需读取的账号信息、凭据不索取也不输出')
    for (let i = 0; i < times.length; i++) {
      expect(prompts[i]).toContain(environments[i])
      expect(prompts[i]).not.toContain(environments[1 - i])
      expect(prompts[i]).toContain(new Date(times[i]!).toISOString())
      expect(prompts[i]).not.toContain(new Date(times[1 - i]!).toISOString())
      expect(JSON.stringify(model.doGenerateCalls[i]!.prompt)).toContain(`本轮要求${i}`)
      expect(JSON.stringify(model.doGenerateCalls[i]!.prompt)).not.toContain(`本轮要求${1 - i}`)
    }
    expect(model.doGenerateCalls[0]!.tools).toEqual(model.doGenerateCalls[1]!.tools)
  })

  it('只读请求每次取本账号最新记忆及遗忘依据，固定规则不混入账号数据', async () => {
    const contexts = ['甲的遗忘主题', '乙的遗忘主题'].map((topic, index) => ({
      memories: [],
      forgotten: [
        {
          id: `memory-${index}`,
          scope: { kind: 'account' as const, key: '' },
          topic,
          version: index + 1,
        },
      ],
    }))
    const memories = vi
      .spyOn(AgentMemoryService.prototype, 'forModel')
      .mockResolvedValueOnce(contexts[0]!)
      .mockResolvedValueOnce(contexts[1]!)
    const model = completedModel()
    const service = new AgentService(makeTestDeps(undefined, { agentModel: model }))
    for (const userId of ['账号甲', '账号乙']) {
      await service.query(userId, '查询约定', new Date('2026-11-11T00:00:00Z'))
    }
    const prompts = [system(model, 0), system(model, 1)]
    const prefix = commonPrefix(prompts[0]!, prompts[1]!)
    expect(prefix).toContain('工具报错会返回真实原因和详情')
    expect(prefix).not.toContain('甲的遗忘主题')
    expect(prefix).not.toContain('乙的遗忘主题')
    for (let i = 0; i < contexts.length; i++) {
      expect(prompts[i]).toContain(JSON.stringify(contexts[i]))
      expect(prompts[i]).not.toContain(contexts[1 - i]!.forgotten[0]!.topic)
      expect(prompts[i]).toContain('只读请求不能保存或遗忘记忆')
      expect(memories).toHaveBeenNthCalledWith(i + 1, i === 0 ? '账号甲' : '账号乙', [
        { kind: 'account', key: '' },
      ])
    }
  })
})

describe('模型响应限时', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Node 的 AbortSignal.timeout 使用内部时钟，显式接入同一虚拟时钟。
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(
        () =>
          controller.abort(
            new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
          ),
        ms,
      )
      return controller.signal
    })
    vi.spyOn(CredentialsService.prototype, 'getAiPayload').mockResolvedValue({
      apiKey: 'timeout-test-key-not-real',
    })
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function query(model: MockLanguageModelV4, stream: boolean) {
    return new AgentService(makeTestDeps(undefined, { agentModel: model })).query(
      'timeout-test-user',
      '查询并整理安排',
      new Date(),
      undefined,
      {
        history: [],
        tools: () => ({
          check: tool({
            inputSchema: z.strictObject({}),
            execute: async () => ({ checked: true }),
          }),
        }),
        ...(stream ? { onOutput: async () => {} } : {}),
      },
    )
  }

  it.each([false, true])('正常三步累计135秒仍可完成，流式=%s', async (stream) => {
    const model = slowModel(45_000)
    const pending = query(model, stream)
    await vi.advanceTimersByTimeAsync(135_001)
    expect(await pending).toMatchObject({ status: 'completed', text: '已完成本轮查询。' })
    expect((await pending).tools).toHaveLength(2)
    expect(stream ? model.doStreamCalls : model.doGenerateCalls).toHaveLength(3)
  })

  it('非流式单步卡住超过60秒则终止且不重试', async () => {
    const model = slowModel(61_000)
    const pending = query(model, false).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(await pending).toMatchObject({
      name: 'AgentExecutionError',
      details: { name: 'TimeoutError', message: expect.stringContaining('Step') },
    })
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('流式单步持续产出推理片段，超过60秒后仍交付答案', async () => {
    const model = streamingModel([20_000, 30_000, 30_000])
    const pending = query(model, true)
    await vi.advanceTimersByTimeAsync(80_001)
    expect(await pending).toMatchObject({ status: 'completed', text: '已完成本轮查询。' })
    expect(model.doStreamCalls).toHaveLength(1)
  })

  it.each([
    { delays: [61_000], timeoutAt: 60_001, stage: 'First chunk' },
    { delays: [10_000, 61_000], timeoutAt: 70_001, stage: 'Chunk' },
  ])('流式 $stage 无有效输出超过60秒则终止且不重试', async ({ delays, timeoutAt, stage }) => {
    const model = streamingModel(delays)
    const pending = query(model, true).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(timeoutAt)
    expect(await pending).toMatchObject({
      name: 'AgentExecutionError',
      details: { name: 'TimeoutError', message: `${stage} timeout of 60000ms exceeded` },
    })
    expect(model.doStreamCalls).toHaveLength(1)
  })

  it.each([false, true])('各步正常仍受240秒整轮上限约束，流式=%s', async (stream) => {
    const model = slowModel(45_000, 8)
    const pending = query(model, stream).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(240_001)
    expect(await pending).toMatchObject({
      name: 'AgentExecutionError',
      details: {
        name: 'TimeoutError',
        tools: expect.arrayContaining([{ name: 'check', input: {}, output: { checked: true } }]),
      },
    })
    expect(stream ? model.doStreamCalls : model.doGenerateCalls).toHaveLength(6)
  })
})

describe('外部工具挂起边界', () => {
  beforeEach(() => {
    vi.spyOn(CredentialsService.prototype, 'getAiPayload').mockResolvedValue({
      apiKey: 'pending-call-test-key-not-real',
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it.each(
    ['local_tool', 'download_assignment_file'].flatMap((toolName) =>
      [false, true].flatMap((stream) =>
        [false, true].map((mixed) => ({ toolName, stream, mixed })),
      ),
    ),
  )('非法调用只作为错误保留，挂起队列仅含有效调用 %j', async ({ toolName, stream, mixed }) => {
    const content: Reply['content'] = [
      {
        type: 'tool-call',
        toolCallId: 'invalid-call',
        toolName,
        input: JSON.stringify({ fileId: 'invalid' }),
      },
      ...(mixed
        ? [
            {
              type: 'tool-call' as const,
              toolCallId: 'valid-call',
              toolName,
              input: JSON.stringify({ fileId: '56' }),
            },
          ]
        : []),
    ]
    const reply: Reply = {
      content,
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      warnings: [],
      usage: {
        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 7, text: 7, reasoning: 0 },
      },
    }
    const model = new MockLanguageModelV4({
      doGenerate: async () => reply,
      doStream: async () => ({
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            for (const part of content) if (part.type === 'tool-call') controller.enqueue(part)
            controller.enqueue({
              type: 'finish',
              finishReason: reply.finishReason,
              usage: reply.usage,
            })
            controller.close()
          },
        }),
      }),
    })
    const result = await new AgentService(makeTestDeps(undefined, { agentModel: model })).query(
      'pending-call-test-user',
      '读取指定附件',
      new Date(),
      undefined,
      {
        history: [],
        maxSteps: 1,
        tools: () => ({
          [toolName]: tool({
            inputSchema: z.strictObject({ fileId: z.string().regex(/^\d+$/) }),
            outputSchema: z.unknown(),
          }),
        }),
        ...(stream ? { onOutput: async () => {} } : {}),
      },
    )
    expect(result.tools).toHaveLength(1)
    expect(result.tools[0]?.output).toHaveProperty('error')
    expect(stream ? model.doStreamCalls : model.doGenerateCalls).toHaveLength(1)
    if (mixed) {
      expect(result.suspension?.calls).toEqual([
        { toolCallId: 'valid-call', toolName, input: { fileId: '56' } },
      ])
      expect(result.suspension?.consecutiveFailures).toBe(1)
      expect(JSON.stringify(result.suspension?.messages)).toContain('invalid-call')
    } else {
      expect(result.status).toBe('limited')
      expect(result.suspension).toBeUndefined()
    }
  })
})
