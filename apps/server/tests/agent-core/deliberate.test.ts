import { expect, it, vi } from 'vitest'
import { deliberate, type DecideFromOptions } from '../../src/agent-core/deliberate'
import { initial, settle } from '../../src/agent-core/review'
import { application, at, period, week } from './week'
import { continuity } from './continuity'
import { auditCitation, citations } from './citations'

const now = at(1, 18, 25)
const start = () => initial('student', now)
const pick = { pick: 1, reason: '现在有用' }
const first: DecideFromOptions = async () => pick
const zone = 'Asia/Shanghai'

it('复核必须确认适用和符合本人意愿，不能改写消息，也看不到预期答案', async () => {
  for (const verdict of [
    { applicable: true, wanted: true, reason: '确认' },
    { applicable: false, wanted: true, reason: '不适用' },
    { applicable: true, wanted: false, reason: '不需要' },
    { applicable: true, wanted: true, reason: '确认', text: '改写' },
    null,
  ]) {
    const check = vi.fn(async () => verdict)
    const row = await auditCitation(citations[0]!, check)
    expect(check).toHaveBeenCalledOnce()
    expect(JSON.stringify(check.mock.calls)).not.toMatch(/expected|固定提议|需本人到场/)
    expect(row.recorded).toBe(verdict?.reason === '确认' && !('text' in verdict))
  }
})

it('至迟开工时仍有两种选择。提议不能更换对象、捏造时间或越过选项范围', async () => {
  const facts = week()
  const turn = await deliberate(start(), facts, now, zone, first)
  expect(turn?.output).toMatchObject({
    matters: ['report', 'talk'],
    text: expect.stringMatching(/19:30.*报告（90 分钟）或演示（90 分钟）/),
  })
  for (const wrong of [{ ...pick, pick: 2 }, { ...pick, text: '必须立刻做演示' }, null]) {
    const bad = await deliberate(start(), facts, now, zone, async () => wrong)
    expect(bad?.result).toContain('拒绝')
    expect(bad?.state.pending).toBeNull()
  }
  facts.version++
  facts.quietUntil = at(2, 8)
  expect(settle(turn!.state, facts, now, new Map()).state.contacts).toHaveLength(0)
  const denied = vi.fn(first)
  const quiet = await deliberate(start(), facts, now, zone, denied)
  expect(quiet?.state.pending).toBeNull()
  expect(denied).not.toHaveBeenCalled()
})

it('错过周一后只说明冲突，不再沿用过期的选择或牵涉下周的工作', async () => {
  const facts = week()
  facts.windows.push(period(5))
  facts.matters.push({
    id: 'other',
    title: '其他',
    due: at(8, 9),
    done: false,
    remaining: [{ id: 'o', minutes: 90 }],
  })
  const turn = await deliberate(start(), facts, at(2, 8), zone, first)
  expect(turn?.output).toMatchObject({
    matters: ['report', 'talk'],
    text: expect.stringContaining('没法全排下'),
  })
})

it('先提过一件事，后来有另一件争用同一时段，允许合并提醒一次', async () => {
  const facts = week()
  const talk = facts.matters.pop()!
  const earlier = await deliberate(start(), facts, now, zone, first)
  const state = settle(earlier!.state, facts, now, new Map()).state
  facts.version++
  facts.matters.push(talk)
  const changed = await deliberate(state, facts, now, zone, first)
  const combined = settle(changed!.state, facts, now, new Map()).state
  expect(combined.contacts).toHaveLength(2)
  facts.version++
  expect((await deliberate(combined, facts, now, zone, first))?.state.pending).toBeNull()
})

it('静默期间可以受托查证，撤权后连同原文一起退出可用选项', async () => {
  const facts = application()
  facts.quietUntil = at(2, 8)
  const turn = await deliberate(start(), facts, now, zone, first)
  const state = settle(turn!.state, facts, now, new Map([['official', '提前办']])).state
  expect(state.readings).toHaveLength(1)
  const decide = vi.fn<DecideFromOptions>(async () => pick)
  const quiet = await deliberate(state, facts, now, zone, decide)
  expect(quiet?.state.next).toBe(at(2, 8))
  facts.version++
  facts.grants = []
  const after = await deliberate(quiet!.state, facts, at(2, 8), zone, decide)
  expect(after?.state.pending).toBeNull()
  expect(decide).not.toHaveBeenCalled()
})

it('同一次回放中查证、安静结束、提醒、本人改变主意和截止变化能接续', async () => {
  const trace: object[] = []
  await continuity(
    [],
    async (_, prompt) =>
      JSON.parse(prompt).选项[0].引用资料编号 ? { ...pick, paragraph: 1 } : pick,
    (row) => trace.push(row),
  )
  expect(trace).toMatchObject([
    { now: at(1, 10), execution: '模拟查证完成，带回材料' },
    { now: at(1, 10), offered: 0 },
    { now: at(1, 12), offered: 2, proposal: { kind: 'contact' } },
    { now: at(1, 18, 25), offered: 1, proposal: { matters: ['project'] } },
    { offered: 0 },
    { now: at(3, 9), offered: 2 },
    { now: at(1, 19, 1), offered: 2 },
    { offered: 0 },
  ])
})

it('只引用实际读到的一整段。未知段号、变造资料、撤权后重用原文均无效', async () => {
  const facts = application()
  const turn = await deliberate(start(), facts, now, zone, first)
  const state = settle(
    turn!.state,
    facts,
    now,
    new Map([['official', '往年条件。\n今年要求。']]),
  ).state
  for (const invalid of [
    pick,
    { ...pick, paragraph: 3 },
    { ...pick, paragraph: 1, text: '已申请' },
  ]) {
    expect(
      (await deliberate(state, facts, now, zone, async () => invalid))?.state.pending,
    ).toBeNull()
  }
  const quoted = await deliberate(state, facts, now, zone, async (input) => {
    input.资料[0]!.原文![1] = '已申请'
    return { ...pick, paragraph: 2 }
  })
  const after = settle(quoted!.state, facts, now, new Map()).state
  expect(after.contacts[0]?.text).toContain('official里有这条说明「今年要求。」')
  facts.version++
  facts.grants = []
  facts.matters.push(...week().matters)
  const next = vi.fn<DecideFromOptions>(first)
  await deliberate(after, facts, now, zone, next)
  expect(next).toHaveBeenCalledOnce()
  expect(JSON.stringify(next.mock.calls)).not.toContain('今年要求')
})
