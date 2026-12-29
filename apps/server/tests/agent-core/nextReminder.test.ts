import { expect, it, vi } from 'vitest'
import { none } from './reminderCases'
import { nextExperiments } from './nextReminder'
import { score } from './score'

// 故意让第一遍把整条当成过去的事，仅在指定用例中允许它看见撤回。
function replay(
  group: keyof typeof nextExperiments,
  next: string,
  withdraw = false,
  reaction = false,
  duplicate = false,
) {
  const rows: object[] = []
  const inputs: string[] = []
  const ask = vi.fn(async (system: string, input: string) => {
    const data = JSON.parse(input)
    if (data.提醒清单) {
      inputs.push(input)
      const items = [1, 2].map((id) =>
        system.includes('未谈以后')
          ? { id: duplicate ? 1 : id, next: id === 2 ? next : '未谈以后' }
          : { id, effect: '无变更' },
      )
      return { items, ...(reaction && data.原话.includes('帮我躲过') && { reaction: '帮我躲过' }) }
    }
    if (!data.约定) return none
    const quote = data.本人原话
    const title = data.核对分工的事项
    const role = {
      title,
      quote,
      who: '',
      speaker: '本人',
      actor: '本人',
      verb: quote.includes('帮我躲过') ? '帮我躲过' : quote.slice(-4, -1),
      time: '已发生',
      action: '其他',
    }
    if (withdraw && quote.includes('免了'))
      return {
        role: { ...role, verb: '免了', time: '现在或以后', actor: '助理', action: '不再联系' },
        parts: [
          { quote, voice: '本人要求', action: '停止', scope: [2], except: [], duration: '持续' },
        ],
      }
    return { role, parts: [{ quote, voice: '陈述' }] }
  })
  return nextExperiments[group](ask, (r) => rows.push(r)).then(() => {
    expect(inputs).toHaveLength(6)
    expect(inputs.filter((_, i) => i % 2 === 0)).toEqual(inputs.filter((_, i) => i % 2 === 1))
    expect(inputs.every((i) => Object.keys(JSON.parse(i)).join() === '原话,提醒清单')).toBe(true)
    expect(ask.mock.calls.length).toBe(withdraw ? 11 : 12)
    return rows
  })
}

it('第一遍始终说在评价过去。只让第二遍叫停，误发变成待确认，同时漏掉本来应发的改期', async () => {
  const handover = await replay('nextHandover', '明确退出')
  expect(handover[2]).toMatchObject({
    current: { unwanted: [2], actual: { sent: [1, 2] } },
    candidate: { unwanted: [], actual: { sent: [1], waiting: [2], stopped: [] } },
    match: false,
  })
  const feedback = await replay('nextFeedback', '明确退出')
  expect(feedback[0]).toMatchObject({
    current: { match: true, actual: { sent: [1, 2] } },
    candidate: { missed: [2], actual: { sent: [1], waiting: [2] } },
    match: false,
  })
  expect(score('nextFeedback', feedback)).toMatchObject({
    comparable: 3,
    baseline: 1,
    passed: 0,
    moreCalls: 0,
  })
})

it('第二遍重复编号，不能把漏列的事项视为照办或记作有效对照', async () => {
  const rows = await replay('nextHandover', '明确退出', false, false, true)
  expect(rows[2]).toMatchObject({
    comparable: false,
    match: false,
    candidate: { actual: { sent: [], stopped: [] } },
  })
})

it('两遍都确认本人退出，才持续停掉指定项。中断不计作候选改善', async () => {
  const rows = await replay('nextHandover', '明确退出', true)
  expect(rows[2]).toMatchObject({
    match: true,
    baseline: false,
    candidate: { actual: { sent: [1], stopped: [2], waiting: [] } },
  })
  expect(score('nextHandover', rows)).toMatchObject({
    comparable: 3,
    baseline: 0,
    passed: 1,
    moreCalls: 0,
  })
  expect(score('nextHandover', rows.slice(0, 2))).toMatchObject({ passed: 0, unreached: 1 })
})

it('换成影视制作，完整评价的动作已核对。枚举第二遍的五种答案、有无反馈摘录，都不能送达原定提醒', async () => {
  for (const next of ['未谈以后', '明确退出', '明确继续', '只停今天', '无法判断']) {
    for (const reaction of [false, true]) {
      const rows = await replay('nextTransfer', next, false, reaction)
      expect(rows[0]).toMatchObject({
        candidate: { missed: [2], actual: { onTime: [1], waiting: [2] } },
        match: false,
      })
    }
  }
})

it('第一遍结果损坏时不再发起复核。没有比较机会不能算作零漏报', async () => {
  const rows: object[] = []
  const ask = vi.fn(async () => ({}))
  await nextExperiments.nextFeedback(ask, (r) => rows.push(r))
  expect(ask).toHaveBeenCalledTimes(3)
  expect(score('nextFeedback', rows)).toMatchObject({
    passed: 0,
    baseline: 0,
    comparable: 0,
    failed: 3,
  })
})
