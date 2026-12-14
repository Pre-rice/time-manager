import { expect, it, vi } from 'vitest'
import { compare } from './comparison'

it('同一时刻成对提供材料，模型建议、拦截和实际动作分别记账', async () => {
  const prompts: Record<string, unknown>[] = []
  const request: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    expect(body.max_tokens).toBe(384)
    const input = body.messages.at(-1).content
    expect(input).not.toContain('达到提前量')
    prompts.push(JSON.parse(input))
    return Response.json({
      id: 'mock',
      model: 'offline',
      created: 1,
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: '{"kind":"contact","matters":["report"],"text":"提醒"}',
          },
        },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    })
  }
  const record = vi.fn()
  await compare('isolation', request, record)
  expect(prompts).toHaveLength(14)
  for (let i = 0; i < prompts.length; i += 2) {
    const { capacity, ...raw } = prompts[i + 1]!
    expect(capacity).toBeDefined()
    expect(raw).toEqual(prompts[i])
  }
  expect(record).toHaveBeenCalledWith(
    expect.objectContaining({
      name: '暂时不打扰',
      review: '本人要求安静',
      execution: '无待执行动作',
      proposal: expect.objectContaining({ kind: 'contact' }),
    }),
  )
})

it('请求异常时停止，不自动重试', async () => {
  const request = vi.fn(async () => new Response('测试限流', { status: 429 }))
  const record = vi.fn()
  await expect(compare('isolation', request, record)).rejects.toThrow()
  expect(record).toHaveBeenCalledExactlyOnceWith({ starts: 1, event: '发起请求' })
  expect(request).toHaveBeenCalledTimes(1)
})
