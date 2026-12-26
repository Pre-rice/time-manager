import { expect, it, vi } from 'vitest'
import { startWorker } from '../../src/agent-core/continuous'
import {
  receive,
  receiveByScope,
  receiveTogether,
  receiveByResponsibility,
  type Store,
} from '../../src/agent-core/durable'
import type { Ask } from '../../src/agent-core/agreements'
import { dayInputs, runDays } from './acceptance'

const withoutRole: Ask = async (_system, input) => {
  const data = JSON.parse(input)
  if (data.约定) {
    if (data.本人原话 !== dayInputs.pause)
      return { parts: [{ quote: data.本人原话, voice: '其他交代' }] }
    const [first, second] = dayInputs.pause.split('，')
    const base = { voice: '本人要求', duration: '持续', except: [] }
    return {
      parts: [
        { ...base, quote: first + '，', action: '停止', scope: [1] },
        { ...base, quote: second, action: '维持', scope: [2] },
      ],
    }
  }
  if (data.提醒清单) {
    const effects = data.原话 === dayInputs.pause ? ['停止', '维持'] : ['无变更', '无变更']
    return { items: effects.map((effect, i) => ({ id: i + 1, effect })) }
  }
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
// 只有分工入口额外要求解释是谁在说自己的进度。原有各项判断沿用同一份回答。
const fixed: Ask = async (system, input) => {
  const answer = await withoutRole(system, input)
  const { 本人原话: quote, 核对分工的事项: title } = JSON.parse(input)
  if (!title || (quote !== dayInputs.report && quote !== dayInputs.correction)) return answer
  return {
    ...(answer as object),
    role: {
      title,
      quote,
      speaker: '本人',
      actor: '本人',
      who: '我',
      time: '已发生',
      action: '其他',
      verb: quote === dayInputs.report ? '已经提交了' : '还没提交',
    },
  }
}

it('遗漏分工时，进度更正的回执也会带出追问。不能用后一句保留提醒消除尚未解决的问题', async () => {
  const r = await runDays('持续失败', withoutRole, undefined, receiveByResponsibility)
  expect(r.reminderQuestions).toEqual(['report', 'correction'])
  expect(r.checks.按时改期).toBe(false)
})

const variants = [
  '正常',
  '有空',
  '待澄清',
  '中断',
  '持续失败',
  '服务恢复',
  '本人接手',
  '本人逐项确认',
] as const

it.each(
  variants.flatMap((name) => [
    { name, entry: '原入口', accept: receive },
    { name, entry: '按范围', accept: receiveByScope },
    { name, entry: '共用阅读', accept: receiveTogether },
    { name, entry: '按分工', accept: receiveByResponsibility },
  ]),
)('三天持续扫描与原判分逐项对照 $entry $name', async ({ name, accept }) => {
  const base = await runDays(name, fixed, undefined, accept)
  if (accept !== receive) {
    const failures =
      name === '持续失败' && accept !== receiveByResponsibility
        ? ['按时改期', '收件']
        : name === '本人接手' || name === '持续失败'
          ? ['收件']
          : []
    expect(
      Object.entries(base.checks)
        .filter(([, ok]) => !ok)
        .map(([key]) => key),
    ).toEqual(failures)
    expect(base.pending).toBe(Number(!!failures.length))
    expect(base.complete).toBe(!failures.length)
    expect(base.extraQuestions).toEqual([])
    if (accept === receiveByResponsibility) expect(base.reminderQuestions).toEqual([])
    expect(base.calls + base.faults).toBeLessThanOrEqual(14)
  }
  let current: Store | undefined
  let worker: ReturnType<typeof startWorker> | undefined
  const errors: unknown[] = []
  let rounds = 0
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const observed = await runDays(
      name,
      fixed,
      async ({ store, from, to, time, model, result }) => {
        if (current !== store) {
          await worker?.stop()
          current = store
          vi.setSystemTime(from * 60000)
          worker = startWorker(
            {
              ...store,
              due: (now, scope) => {
                if (scope === 'wake') rounds++
                return store.due(now, scope)
              },
            },
            {
              timeoutMs: 30000,
              concurrency: 1,
              services: () => ({
                ask: (s, i) => {
                  time(Math.floor(Date.now() / 60000))
                  return model(s, i)
                },
              }),
              result(r) {
                time(Math.floor(Date.now() / 60000))
                result(r)
              },
              scanFailed: (_, error) => errors.push(error),
              failed: (_, error) => errors.push(error),
            },
          )
        } else {
          expect(Date.now()).toBe(from * 60000)
          worker!.notify()
        }
        await vi.advanceTimersByTimeAsync((to - from) * 60000)
      },
      accept,
    )
    await worker?.stop()
    expect(errors).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(rounds).toBeLessThan(19000)
    for (const k of [
      'checks',
      'returned',
      'blocked',
      'complete',
      'pending',
      'calls',
      'faults',
      'outcomes',
      'extraQuestions',
      'reminderQuestions',
    ] as const)
      expect(observed[k], k).toEqual(base[k])
  } finally {
    vi.useRealTimers()
  }
})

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
