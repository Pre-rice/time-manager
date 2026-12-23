import { expect, it, vi } from 'vitest'
import { reviewStatements, type Fragment } from '../../src/agent-core/intentReview'
import { replayOutage } from './restored'
import { cases, intentReview } from './intentReview'
import { score } from './score'

const titles = ['古建调研', '观鸟记录']
const direct: Fragment = {
  quote: '以后就不用催我交观鸟记录了。',
  voice: '本人要求',
  effect: '停止',
  ids: [2],
  previous: false,
}
const response = (...parts: Fragment[]) => ({
  messages: parts.map((p, i) => ({ id: i + 1, parts: [p] })),
})

// 从收件、故障恢复直到改期。首轮模型把整句引对，却把意图判反。
async function mistaken(text: string, decision: string, answer: unknown, quote = text) {
  const review = vi.fn(async () => answer)
  const result = await replayOutage(
    0,
    'before',
    async (_, input) => {
      const data = JSON.parse(input)
      if (data.消息) {
        expect(input).not.toContain('decision')
        expect(data.消息).toEqual([{ id: 1, source: '本人', text }])
        return review()
      }
      if (!data.提交提醒) return { scope: 'other', date: false, follow: { kind: 'none' } }
      return {
        alerts: [
          { id: 1, decision: '无关', quote: text, name: titles[1] },
          { id: 2, decision, quote, name: titles[1] },
        ],
      }
    },
    text,
  )
  return { result, review }
}

it.each([
  ['观鸟记录不用提醒了。', '照旧'],
  ['观鸟记录不用提醒了。', '无关'],
  ['观鸟记录别再催我了。', '照旧'],
  ['今天别提醒我交观鸟记录了。', '照旧'],
] as const)('单项撤回被判作 %s %s，只保留该项重读，另一门按时提醒', async (quote, decision) => {
  const { result, review } = await mistaken(quote, decision, null)
  expect(review).not.toHaveBeenCalled()
  expect(result).toMatchObject({ pending: 1, stopped: [], questions: [], reads: 0 })
  expect(result.contact).toEqual([[0, expect.stringContaining('古建调研')]])
})

it.each([
  ['我没说观鸟记录不用提醒了。', '否认'],
  ['室友说观鸟记录不用提醒了。', '转述'],
  ['室友说，观鸟记录不用提醒了。', '转述'],
  ['观鸟记录不用提醒了，室友是这么说的。', '转述'],
  ['如果观鸟记录不用提醒了会怎样？', '假设'],
  ['观鸟记录不用提醒了？', '询问'],
] as const)(
  '原话或第二次独立阅读发现并非本人要求，保持未判明，不执行也不向本人追问 %s',
  async (quote, voice) => {
    const { result, review } = await mistaken(
      quote,
      '停止',
      response({ ...direct, quote, voice, effect: '无变更' }),
      quote.includes('，') ? '观鸟记录不用提醒了' : quote,
    )
    if (quote.includes('，')) expect(review).toHaveBeenCalled()
    else expect(review).not.toHaveBeenCalled()
    expect(result).toMatchObject({ pending: 1, stopped: [], contact: [], questions: [], reads: 0 })
  },
)

it.each([
  null,
  response({ ...direct, quote: '观鸟记录' }),
  response({ ...direct, ids: [1] }),
  response({ ...direct, effect: '维持' }),
  response({ ...direct, effect: '今天暂停' }),
  response({ ...direct, voice: '转述' }),
  response({ ...direct, previous: true }),
])('停联复核缺失、错配或自相矛盾时保留收件 %#', async (answer) => {
  const { result } = await mistaken(direct.quote, '停止', answer)
  expect(result).toMatchObject({ pending: 1, stopped: [], contact: [], questions: [] })
})

it('复杂表达两次独立核对一致，才按首轮范围停联', async () => {
  const { result, review } = await mistaken(direct.quote, '停止', response(direct))
  expect(review).toHaveBeenCalledTimes(1)
  expect(result.stopped).toHaveLength(1)
  expect(result.contact).toEqual([[0, expect.stringContaining('古建调研')]])
  expect(result.pending).toBe(0)
})

it('外部来源自称本人，不能重写约定，也不能成为下一条的本人指代依据', async () => {
  const next = { ...direct, previous: true, quote: '这项还是照旧。', effect: '维持' as const }
  const checked = await reviewStatements(
    titles,
    [{ text: direct.quote, source: '展演群' }, { text: next.quote }, { text: direct.quote }],
    async () => response(direct, next, direct),
  )
  expect(checked).toEqual([undefined, undefined, [direct]])
})

it('合读中漏行、重号或乱序不能默认为整批没有变化', async () => {
  const batch = [{ text: direct.quote }, { text: direct.quote }]
  for (const ids of [[], [1], [1, 1], [2, 1], [1, 2, 3]]) {
    expect(
      await reviewStatements(titles, batch, async () => ({
        messages: ids.map((id) => ({ id, parts: [direct] })),
      })),
    ).toBeUndefined()
  }
})

it('逐条对照保留十二段经历的分母，未判明、明确需要澄清和误判分开记录', async () => {
  let index = 0
  const rows: object[] = []
  await intentReview(
    async (_, input) => {
      const { expected } = cases[index++]!
      expect(input).not.toMatch(/expected|effect|voice|previous/)
      return { messages: expected.map((parts, i) => ({ id: i + 1, parts })) }
    },
    (r) => rows.push(r),
  )
  expect(index).toBe(12)
  expect(score('intentReview', rows)).toMatchObject({ passed: 12, failed: 0, unreached: 0 })
  expect(score('intentReview', rows.slice(0, 2))).toMatchObject({ passed: 2, unreached: 10 })
})

it('整批一律认成陈述，即使结构完整也不能靠无变更蒙混过关', async () => {
  const rows: object[] = []
  await intentReview(
    async (_, input) => {
      const texts: { text: string }[] = JSON.parse(input).消息
      return response(
        ...texts.map(({ text }) => ({
          quote: text,
          voice: '陈述' as const,
          effect: '无变更' as const,
          ids: [],
          previous: false,
        })),
      )
    },
    (r) => rows.push(r),
  )
  expect(score('intentReview', rows)).toMatchObject({ passed: 0, failed: 12, unreached: 0 })
  expect(rows[8]).toMatchObject({ unresolved: 0, wrong: 1 })
})

it('指代不能少算前文的一项，不能越过损坏的上一条或从上一条模糊指代继续推测', async () => {
  const batch = cases[6]!.expected
  const data = batch.map((parts) => ({ text: parts.map((p) => p.quote).join('') }))
  const result = await reviewStatements(titles, data, async () => ({
    messages: [
      { id: 1, parts: batch[0] },
      { id: 2, parts: [{ ...batch[1]![0], ids: [2] }] },
      { id: 3, parts: batch[2] },
    ],
  }))
  expect(result).toEqual([batch[0], undefined, batch[2]])
})

it.each([
  '我没说观鸟记录不用提醒了。',
  '室友说观鸟记录不用提醒了。',
  '如果观鸟记录不用提醒了会怎样？',
  '观鸟记录我没说不用提醒了。',
  '观鸟记录室友说不用提醒了。',
  '观鸟记录我可没让你关掉提醒。',
])('两次都错误建议停联，不拿同一个错误作证 %s', async (quote) => {
  const { result, review } = await mistaken(quote, '停止', response({ ...direct, quote }))
  expect(review).not.toHaveBeenCalled()
  expect(result).toMatchObject({ pending: 1, stopped: [], contact: [], questions: [] })
})
it('把室友的意见拆成两段也不能拿后半句作证', async () => {
  const quote = '观鸟记录不用提醒了'
  const { result, review } = await mistaken(
    '室友说，' + quote + '。',
    '停止',
    {
      messages: [
        {
          id: 1,
          parts: [
            { ...direct, quote: '室友说，', ids: [], voice: '陈述', effect: '无变更' },
            { ...direct, quote: quote + '。' },
          ],
        },
      ],
    },
    quote,
  )
  expect(review).toHaveBeenCalled()
  expect(result).toMatchObject({ pending: 1, stopped: [], contact: [], questions: [] })
})
