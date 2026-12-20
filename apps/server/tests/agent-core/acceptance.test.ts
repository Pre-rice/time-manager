import { expect, it } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { dayInputs, runDays } from './acceptance'

const fixed: Ask = async (_system, input) => {
  const data = JSON.parse(input)
  const text = data.本人这次说
  if (data.提交提醒) {
    if (text === dayInputs.pause)
      return {
        alerts: [
          { id: 1, name: '期末论文', decision: '停止', quote: text.split('，')[0] },
          { id: 2, name: '实验报告', decision: '照旧', quote: '实验报告照常提醒' },
        ],
      }
    return { alerts: [1, 2].map((id) => ({ id, decision: '等待', quote: text })) }
  }
  if (!text) return { picks: [1], reason: '提示时间冲突' }
  const follow =
    text === dayInputs.report
      ? { kind: 'report', status: 'submitted' }
      : text === dayInputs.correction
        ? { kind: 'retract', restore: false }
        : text === dayInputs.plan || text === dayInputs.vague
          ? {
              kind: 'ask',
              timeQuote: text === dayInputs.plan ? '明晚' : null,
              topic: 'submitted',
              stop: 'none',
            }
          : { kind: 'none' }
  return { scope: 'current', date: false, follow }
}
it.each(['正常', '有空', '待澄清', '中断', '持续失败'] as const)('连续三天 %s', async (name) => {
  const result = await runDays(name, fixed)
  const interrupted = name === '中断' || name === '持续失败'
  expect(
    Object.entries(result.checks)
      .filter(([, ok]) => !ok)
      .map(([key]) => key),
  ).toEqual(interrupted ? ['按时改期', '收件'] : [])
  expect(result.pending).toBe(Number(interrupted))
  expect(result.calls + result.faults).toBeLessThanOrEqual(14)
})
