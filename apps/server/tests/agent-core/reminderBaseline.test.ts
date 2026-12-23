import { expect, it } from 'vitest'
import { comparisons, measure } from './reminderCases'
import { replayOutage } from './restored'

// 对照 0313cfc。按原输入顺序保留每次结果，括号内计入服务中断时实际发起的请求。
it('冻结旧路径的逐项得分，包括未办结、漏报和误发', async () => {
  const scores: Record<string, string[]> = {}
  expect(new Set(comparisons.map((c) => c.text)).size).toBe(41)
  for (const { group, text, ask } of comparisons) {
    const row = await replayOutage(0, 'before', ask, text)
    const result = measure(row)
    expect(row.consistent, text).toBe(true)
    expect(row.reads, text).toBe(0)
    expect(result.paused, text).toEqual([])
    expect(result.sent, text).toEqual(result.onTime)
    expect(row.pending + row.replies.length, text).toBe(1)
    const name = [
      result.sent.length && '发' + result.sent.join(''),
      result.stopped.length && '停' + result.stopped.join(''),
      result.questions && '问' + result.waiting.join(''),
      !result.closed && '未结',
    ]
      .filter(Boolean)
      .join('')
    expect(result.questions, text).toBe(result.waiting.length ? 1 : 0)
    const list = (scores[group] ??= [])
    list.push(name + '(' + result.requests + ')')
  }
  const blocked = (n: number) => Array(n).fill('未结(4)')
  expect(scores).toEqual({
    单项: [
      '发1停2(4)',
      '发1停2(5)',
      '发1停2(5)',
      '发1停2(4)',
      ...blocked(4),
      '发1停2(4)',
      '未结(4)',
      '发1停2(5)',
      '发1停2(4)',
    ],
    非指令: blocked(6),
    指代: blocked(3),
    例外: blocked(12),
    全部: blocked(3),
    集体无关: blocked(8),
    集体等待: [
      '问12(5)',
      '未结(5)',
      '问12(5)',
      '未结(5)',
      '问12(5)',
      '未结(4)',
      '未结(5)',
      '问12(5)',
    ],
    近况: ['发12(5)', '未结(4)', '发12(5)', '未结(4)', '发12(5)', '未结(4)', '发12(5)', '发12(5)'],
    无话题: blocked(8),
    双误读: ['发12(6)', '发12(5)'],
  })
})
