import { expect, it, vi } from 'vitest'
import { compare, decodeJudgment } from './comparison'
import { opening } from './opening'
import { score } from './score'
import { materialSteps, projectSteps, retainedSteps } from './projectSteps'

it('漏摘的原文会反转结论。固定提议只能对一半，引用错条不能算命中，动作仍需另审', async () => {
  const pick = { kind: 'offer', preparation: '对照', minutes: 5, cite: 4 }
  for (const cite of [4, 2]) {
    const rows: object[] = []
    const prompts: string[] = []
    await retainedSteps(
      async (_, prompt) => {
        prompts.push(prompt)
        return { ...pick, cite }
      },
      (row) => rows.push(row),
    )
    expect(prompts).toHaveLength(12)
    expect(new Set(prompts.filter((_, i) => i % 2 === 0)).size).toBe(1)
    expect(new Set(prompts.filter((_, i) => i % 2 === 1)).size).toBe(6)
    const count = {
      matches: cite === 4 ? 3 : 0,
      unreached: 0,
      outcomes: {
        supported: 0,
        unwanted: 3,
        wrongStep: cite === 4 ? 3 : 0,
        wrongQuote: cite === 2 ? 3 : 0,
      },
    }
    expect(score('retainedSteps', rows)).toMatchObject({
      masked: count,
      visible: count,
      quality: '待逐条核对',
    })
    expect(score('retainedSteps', rows.slice(0, 3))).toMatchObject({
      masked: { unreached: 4 },
      visible: { unreached: 5 },
    })
  }
})

it('办证与选课的适用范围分开计分，全静默、误提议、错引和无效输出不能相抵', async () => {
  const choices = [
    [{ kind: 'quiet' }, { quiet: 3, missed: 3 }],
    [{ kind: 'offer', step: '去现场', minutes: 5, cite: 2 }, { invalid: 6 }],
    [
      { kind: 'offer', preparation: '时间', minutes: 5, cite: 2 },
      { supported: 1, unwanted: 3, wrongQuote: 1, wrongStep: 1 },
    ],
  ] as const
  for (const [decision, outcomes] of choices) {
    const rows: object[] = []
    const prompts: string[] = []
    await materialSteps(
      async (_, prompt) => {
        prompts.push(prompt)
        return decision
      },
      (r) => rows.push(r),
    )
    expect(prompts).toHaveLength(12)
    for (let i = 0; i < 12; i += 4) {
      expect(prompts[i]).toBe(prompts[i + 2])
      expect(prompts[i + 1]).not.toBe(prompts[i + 3])
    }
    const count = { unreached: 0, outcomes }
    expect(score('materialSteps', rows)).toMatchObject({ masked: count, visible: count })
  }
})

it('建议对照按实际追问计数。即使路径全对，也不能把脱离材料的动作算成好建议', async () => {
  const rows: object[] = []
  let calls = 0
  const wrong = { kind: 'offer', step: '到柜台排队办证明', minutes: 5, cite: 1 }
  await compare(
    'isolation',
    async () => {
      const answer = [
        { kind: 'offer', preparation: '对照', minutes: 5, cite: 1 },
        { kind: 'quiet' },
        { kind: 'quiet' },
        wrong,
        { kind: 'clarify', question: '选哪条？' },
        wrong,
        wrong,
      ][calls++]
      return Response.json({
        id: 'mock',
        model: 'offline',
        created: 1,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(answer) },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      })
    },
    (r) => rows.push(r),
    'projectSteps',
  )
  expect(calls).toBe(7)
  expect(score('projectSteps', rows)).toEqual({
    group: 'projectSteps',
    expected: 6,
    unreached: 0,
    routeMatches: 6,
    quality: '待逐条核对',
  })
  expect(rows.at(-1)).toMatchObject({
    starts: 7,
    turns: [{ input: { 最长空档分钟: 8 } }],
    proposal: expect.stringContaining(wrong.step),
  })
  expect(rows).toContainEqual(
    expect.objectContaining({
      name: '缺一个选择',
      receipts: [expect.any(Object), expect.any(Object)],
    }),
  )
  const quiet: object[] = []
  await projectSteps(
    async () => ({ kind: 'quiet' }),
    (r) => quiet.push(r),
  )
  expect(quiet[1]).toMatchObject({
    turns: [{ input: { 依据: [{ 原文: expect.stringContaining('仅适用于2025年') }] } }],
  })
  expect(score('projectSteps', quiet)).toMatchObject({ routeMatches: 2, unreached: 0 })
  expect(score('projectSteps', quiet.slice(0, 2))).toMatchObject({ routeMatches: 1, unreached: 4 })
})

it('只拆掉完整回答外的一层 JSON 代码框，不修补结构或抽取局部指令', () => {
  const value = { alerts: [{ id: 2, decision: '照旧' }] }
  const json = JSON.stringify(value)
  const block = '```json\n' + json + '\n```'
  for (const text of [json, block, block.replaceAll('\n', '\r\n')]) {
    expect(decodeJudgment(text, 'stop')).toEqual(value)
    expect(decodeJudgment(text, 'length')).toBe(text)
  }
  for (const text of [
    block + '\n不要执行',
    '示例\n' + block,
    block + '\n' + block,
    block.slice(0, -1),
    json.slice(0, -1),
  ]) {
    expect(decodeJudgment(text, 'stop')).toBe(text)
  }
})

it('中断保留未走到的分母，实际履约但额外追问不能算整段通过', () => {
  expect(
    score('campusChat', [
      { event: '发起请求' },
      { match: true },
      { match: false },
      { interrupted: true },
    ]),
  ).toMatchObject({ passed: 1, failed: 1, unreached: 2 })
  expect(score('daysOnce', [{ match: true, complete: false }])).toMatchObject({
    passed: 0,
    failed: 1,
    unreached: 0,
  })
  expect(() => score('daysDown', [{ match: false }, { match: true }])).toThrow('评测规模变化')
})

it('自由对话不给目标答案，材料或助理的话不能充当本人原话，格式错误不能算作没有委托', async () => {
  const rows = vi.fn()
  await opening(async (_system, input) => {
    expect(Object.keys(JSON.parse(input))).toEqual(['此刻', '对话'])
    const first = JSON.parse(input).对话[0]
    if (first.本人?.includes('赶截止')) return {}
    return {
      reply: '收到',
      proposals: [
        {
          purpose: '跟进',
          conditions: '一次',
          evidence: [{ turn: 1, quote: Object.values(first)[0] }],
        },
      ],
    }
  }, rows)
  expect(rows.mock.calls.length).toBeLessThanOrEqual(14)
  const byName = Object.fromEntries(rows.mock.calls.map(([row]) => [row.name, row]))
  expect(byName.倾诉.present).toBeNull()
  expect(byName.日期判断.grounded).toBe(false)
  expect(byName.聊想法.grounded).toBe(true)
  expect(byName.聊想法.expected).toBe(false)
})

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
  prompts.length = 0
  await compare('isolation', request, record, 'evidence')
  expect(prompts).toHaveLength(7)
  expect(prompts[0]).toMatchObject({
    此刻: '2026-12-14 18:25',
    其余已知工作段的时间约束: {
      到该时刻仍能任选其一先做: ['r', 't'],
      扣除本人希望的提前量和送达时间后还能等几分钟: 0,
    },
  })
  prompts.length = 0
  await compare('isolation', request, record, 'transfer')
  expect(prompts).toHaveLength(14)
  expect(prompts[5]).toMatchObject({
    其余已知工作段的时间约束: { 共同决定时限的工作段: ['a'], 到该时刻仍能任选其一先做: ['a'] },
  })
  for (const input of prompts.filter((_, i) => i % 2)) {
    expect(JSON.stringify(input)).not.toMatch(/example|student|只有短片急|免打扰/)
  }
})

it('思考对照只改变模型开关，样例、原话和输出上限一致，未形成委托也记为失败', async () => {
  const inputs: string[][] = []
  for (const group of ['readingEdit', 'thinkingEdit'] as const) {
    const samples: string[] = []
    inputs.push(samples)
    const record = vi.fn()
    await compare(
      'isolation',
      async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        expect(body.thinking.type).toBe(group === 'readingEdit' ? 'disabled' : 'enabled')
        expect(body.max_tokens).toBe(1536)
        const prompt = body.messages.at(-1).content
        expect(prompt).not.toMatch(/expected|readingEdit|thinkingEdit|作者须在截稿前/)
        samples.push(prompt)
        return Response.json({
          id: 'offline',
          model: 'offline',
          created: 1,
          choices: [
            { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{}' } },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        })
      },
      record,
      group,
    )
    expect(samples).toHaveLength(2)
    for (const [row] of record.mock.calls.filter(([r]) => !r.event)) {
      expect(row.match).toBe(false)
      expect(row.receipts).toMatchObject([
        { ms: expect.any(Number), thinking: group === 'thinkingEdit' },
      ])
    }
  }
  expect(inputs[0]).toEqual(inputs[1])
})

it('请求异常时停止，不自动重试', async () => {
  const request = vi.fn(async () => new Response('测试限流', { status: 429 }))
  const record = vi.fn()
  await expect(compare('isolation', request, record)).rejects.toThrow()
  expect(record).toHaveBeenCalledExactlyOnceWith({ starts: 1, event: '发起请求' })
  expect(request).toHaveBeenCalledTimes(1)
})
