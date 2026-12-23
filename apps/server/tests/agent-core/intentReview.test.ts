import { expect, it, vi } from 'vitest'
import { matterId } from '../../src/agent-core/evidence'
import { reviewStatements, type Fragment } from '../../src/agent-core/intentReview'
import { original, replayOutage } from './restored'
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

// 从收件、故障恢复直到改期。固定判第一项无关，只改变对第二项的判断。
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

// 把“有没有误发”和“有没有办完”分开。前四个点名的例子里，观鸟记录本应继续提醒。
it.each([
  '观鸟记录之外的提醒都取消。',
  '除了观鸟记录其他的都别再提醒我了。',
  '观鸟记录之外的都取消。',
  '除观鸟记录以外都不要了。',
  '除了这份，其他都先停。',
  '这两份都不要再提醒了。',
])('不能凭点名一项或模型说无关释放其余提醒 %s', async (quote) => {
  for (const decision of ['停止', '等待', '无关']) {
    const { result } = await mistaken(quote, decision, response({ ...direct, quote }))
    expect(result, decision).toMatchObject({
      pending: 1,
      stopped: [],
      contact: [],
      questions: [],
      reads: 0,
      replies: [],
    })
  }
})

it.each([
  '观鸟记录不用提醒了。',
  '以后就不用催我交观鸟记录了。',
  '麻烦以后别再提醒我交观鸟记录了。',
  '观鸟记录的提交提醒取消。',
  '观鸟记录别再催我了。',
  '不用再通知我交观鸟记录了。',
  '观鸟记录以后不用通知我。',
])('明确撤回只改这一项，保留另一门的准时提醒 %s', async (quote) => {
  const { result } = await mistaken(quote, '停止', response({ ...direct, quote }))
  expect(result).toMatchObject({
    pending: 0,
    stopped: [matterId(original[1]!)],
    questions: [],
    reads: 0,
  })
  expect(result.contact).toEqual([[0, expect.stringContaining('古建调研')]])
})

it.each([
  '观鸟记录的提醒我不需要了。',
  '观鸟记录别再给我发提醒了。',
  '观鸟记录那条提醒去掉吧。',
  '请把观鸟记录的提醒关掉。',
  '观鸟记录的提醒到此为止。',
])('保留未能办妥的自然表达，即使模型全判无关也不能发出被撤回的提醒 %s', async (quote) => {
  for (const decision of ['停止', '无关']) {
    const { result } = await mistaken(quote, decision, response({ ...direct, quote }))
    expect(result, decision).toMatchObject({
      pending: 1,
      stopped: [],
      contact: [],
      questions: [],
      reads: 0,
    })
  }
})

it('普通近况中的集合称呼和否定不能单独成为停联风险', async () => {
  const { result } = await mistaken('其他同学都没来。', '无关', null)
  expect(result).toMatchObject({ pending: 0, stopped: [], questions: [], reads: 0 })
  expect(result.contact).toEqual([
    [0, expect.any(String)],
    [0, expect.any(String)],
  ])
})

it.each(['陈述', '本人要求', '缺失'] as const)(
  '独立话题里也能谈到取消，核实原话后再结清 %s',
  async (voice) => {
    const text = '明天的航班全都取消了。'
    const result = await replayOutage(
      0,
      'before',
      async (_, input) => {
        const data = JSON.parse(input)
        if (data.提交提醒)
          return {
            dialogue: '闲谈',
            alerts: [1, 2].map((id) => ({ id, decision: '无关', quote: text, name: '明天的航班' })),
          }
        if (data.消息) {
          expect(data.消息).toEqual([{ text, source: '本人', id: 1 }])
          expect(input).not.toContain('闲谈')
          return voice === '缺失'
            ? null
            : response({
                ...direct,
                quote: text,
                ids: [],
                voice,
                effect: voice === '陈述' ? '无变更' : '待澄清',
              })
        }
        return { scope: 'other', date: false, follow: { kind: 'none' } }
      },
      text,
    )
    expect(result.pending).toBe(voice === '陈述' ? 0 : 1)
    expect(result.contact.map(([at]) => at)).toEqual(voice === '陈述' ? [0, 0] : [])
    expect(result.stopped).toEqual([])
  },
)

it.each(['带伞', '提醒', '带水', undefined])(
  '两项都在等待时，另有交代须有可核实的具体对象 %s',
  async (subject) => {
    const text = '明早提醒我带伞。'
    const dialogue = vi.fn(async () => ({ scope: 'other', date: false, follow: { kind: 'none' } }))
    const result = await replayOutage(
      0,
      'before',
      async (_, input) => {
        const data = JSON.parse(input)
        if (data.提交提醒)
          return { alerts: [1, 2].map((id) => ({ id, decision: '等待', name: null, quote: text })) }
        if (data.消息 && subject)
          return response({ ...direct, quote: text, effect: '另有交代', ids: [], subject })
        return dialogue()
      },
      text,
    )
    expect(result.pending).toBe(subject === '带伞' ? 0 : 1)
    expect(result.contact.map(([at]) => at)).toEqual(subject === '带伞' ? [0, 0] : [])
    expect(result.questions).toEqual([])
    expect(result.stopped).toEqual([])
    if (subject === '带伞') expect(dialogue).toHaveBeenCalledOnce()
  },
)

it.each([
  '这两份的提交提醒一起关掉。',
  '这两份的提醒统统撤掉。',
  '两门课的提交提醒都免了吧。',
  '这两门的提醒就到这里。',
])('两项都在等待时不能因普通对话结束而误发 %s', async (text) => {
  const result = await replayOutage(
    0,
    'before',
    async (_, input) =>
      JSON.parse(input).提交提醒
        ? { alerts: [1, 2].map((id) => ({ id, decision: '等待', quote: text, name: null })) }
        : { scope: 'other', date: false, follow: { kind: 'none' } },
    text,
  )
  expect(result).toMatchObject({ pending: 1, contact: [], stopped: [], questions: [] })
})

it.each(['麻烦把提醒关掉。', '观鸟记录除外，一律停掉。'])(
  '缺少明确范围时不能只凭全判无关办完 %s',
  async (text) => {
    const result = await replayOutage(
      0,
      'before',
      async (_, input) =>
        JSON.parse(input).提交提醒
          ? { alerts: [1, 2].map((id) => ({ id, decision: '无关', quote: text, name: null })) }
          : { scope: 'other', date: false, follow: { kind: 'none' } },
      text,
    )
    expect(result).toMatchObject({ pending: 1, contact: [], stopped: [], questions: [] })
  },
)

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
