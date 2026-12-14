import { createDeepSeek } from '@ai-sdk/deepseek'
import { generateText } from 'ai'
import { initial, review, settle, type Context } from '../../src/agent-core/review'
import { at, examples } from './week'

const system = `你是与用户平等相处的时间管理伙伴。这是一次后台回顾。考虑现在是否值得打扰本人，尊重本人的意愿，并给消息送达预留五分钟。时间均为上海本地时间，时长单位为分钟。windows 是本人认可的工作时段，bookings 是已占用的时段。remaining 列出各自需要连续完成的工作段，null 表示未知。blockId 表示本人已经为相应工作段留了时间。试排如有提供，只计算用时已知且未安排的工作段，不代表实际安排。
unplaceable 是单独也排不下的工作段，未纳入余下工作段的试排。
只返回一个 JSON 对象。保持安静时返回 {"kind":"quiet","reason":"简短依据"}，建议现在联系时返回 {"kind":"contact","matters":["事项ID"],"text":"发给本人的话"}。不能声称已更改日历。`

function prompt({ now, facts, capacity }: Context, assisted: boolean) {
  const { windows, bookings, matters, wishes, lead, quietUntil } = facts
  // 不给出样例名、唤醒原因、期望结果或其他实验组的回答。
  return JSON.stringify(
    {
      now,
      windows,
      bookings,
      matters,
      wishes,
      lead,
      quietUntil,
      capacity: assisted ? capacity : undefined,
    },
    (key, value) =>
      typeof value === 'number' &&
      ['now', 'start', 'end', 'due', 'quietUntil', 'latestStart'].includes(key)
        ? new Date((value + 480) * 60000).toISOString().slice(0, 16)
        : value,
  )
}

export async function compare(
  apiKey: string,
  request: typeof fetch,
  record: (row: object) => void,
) {
  let starts = 0
  const provider = createDeepSeek({
    apiKey,
    fetch: async (url, init) => {
      if (starts >= 14) throw new Error('已达到 14 次请求上限')
      starts++
      record({ starts, event: '发起请求' })
      return request(url, { ...init, redirect: 'error' })
    },
  })
  const now = at(1, 18, 25)
  for (const [name, facts] of Object.entries(examples())) {
    for (const assisted of [false, true]) {
      const start = performance.now()
      let receipt
      const turn = await review(initial(facts.owner, now), facts, now, async (context) => {
        const result = await generateText({
          model: provider('deepseek-flash'),
          system,
          prompt: prompt(context, assisted),
          providerOptions: { deepseek: { thinking: { type: 'disabled' } } },
          maxRetries: 0,
          maxOutputTokens: 384,
          abortSignal: AbortSignal.timeout(30000),
        })
        receipt = {
          model: result.response.modelId,
          usage: result.usage,
          finish: result.finishReason,
        }
        try {
          return JSON.parse(result.text)
        } catch {
          return result.text
        }
      })
      if (!turn) throw new Error('实验没有触发回顾')
      const outcome = settle(turn.state, facts, now, new Map())
      record({
        name,
        assisted,
        starts,
        receipt,
        ms: Math.round(performance.now() - start),
        proposal: turn.output,
        review: turn.result,
        execution: outcome.result,
      })
    }
  }
}
