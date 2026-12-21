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
  if (text?.includes('实验报告照常提醒')) throw Error('已核实的照常提醒不能再问一次')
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
it.each(['正常', '有空', '待澄清', '中断', '持续失败', '服务恢复'] as const)(
  '连续三天 %s',
  async (name) => {
    const result = await runDays(name, fixed)
    const interrupted = name === '持续失败'
    expect(
      Object.entries(result.checks)
        .filter(([, ok]) => !ok)
        .map(([key]) => key),
    ).toEqual(interrupted ? ['收件'] : [])
    expect(result.pending).toBe(Number(interrupted))
    expect(result.blocked).toEqual(
      interrupted || name === '服务恢复'
        ? [
            {
              id: 'pause',
              at: -5,
              text: expect.stringMatching(
                /期末论文.*应交时间.*\n.*实验报告.*照常提醒[\s\S]*逐项确认/,
              ),
            },
          ]
        : [],
    )
    expect(result.complete).toBe(!interrupted)
    expect(result.extraQuestions).toEqual([])
    expect(result.recovery?.kind).toBe(interrupted ? 'blocked' : undefined)
    expect(result.faults).toBe(interrupted || name === '服务恢复' ? 3 : Number(name === '中断'))
    expect(result.calls + result.faults).toBeLessThanOrEqual(14)
  },
)

it('同一段持续故障，08:59 本人只保留实验报告提醒，09:00 按时联系，论文未办妥仍判失败', async () => {
  const result = await runDays('本人接手', fixed)
  expect(
    Object.entries(result.checks)
      .filter(([, ok]) => !ok)
      .map(([key]) => key),
  ).toEqual(['收件'])
  expect(result.complete).toBe(false)
  expect(result.faults).toBe(3)
  expect(result.pending).toBe(1)
})

it('同一段持续故障，08:59 明确只改提交提醒且逐项确认，重启后按相同标准完整履约', async () => {
  const result = await runDays('本人逐项确认', fixed)
  expect(result.checks).toMatchObject({ 按时改期: true, 停联后无打扰: true, 收件: true })
  expect(result.complete).toBe(true)
  expect(result.faults).toBe(3)
  expect(result.pending).toBe(0)
  expect(result.blocked).toMatchObject([{ id: 'pause', at: -5 }])
})

it('更正只引用了后半句时，只补核未列出的另一项，再用完整原话判断进度', async () => {
  const groups: string[][] = []
  const result = await runDays('正常', async (s, i) => {
    const input = JSON.parse(i)
    if (input.本人这次说 === dayInputs.correction && input.提交提醒) {
      groups.push(input.提交提醒.map((t: { 事项: string }) => t.事项))
      if (groups.length === 1)
        return {
          alerts: [
            { id: 2, decision: '等待', quote: '计算机网络 · 实验报告我还没提交', name: '实验报告' },
          ],
        }
      return { alerts: [{ id: 1, decision: '等待', quote: dayInputs.correction }] }
    }
    return fixed(s, i)
  })
  expect(groups).toEqual([
    ['学术写作 · 期末论文', '计算机网络 · 实验报告'],
    ['学术写作 · 期末论文'],
  ])
  expect(result.complete).toBe(true)
})

it('整句更正只返回本作业的无关判断，不能直接放行提醒，仍按原话核对进度', async () => {
  const result = await runDays('服务恢复', async (s, i) => {
    const input = JSON.parse(i)
    if (input.本人这次说 === dayInputs.correction && input.提交提醒)
      return {
        alerts: [
          { id: 2, decision: '无关', quote: dayInputs.correction, name: '计算机网络 · 实验报告' },
        ],
      }
    return fixed(s, i)
  })
  expect(result.complete).toBe(true)
  expect(result.checks.进度更正).toBe(true)
})
