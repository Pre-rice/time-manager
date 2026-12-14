import { expect, it, vi } from 'vitest'
import { deliberate, type DecideFromOptions } from '../../src/agent-core/deliberate'
import { initial, settle, type Snapshot } from '../../src/agent-core/review'
import { coursework } from '../../src/agent-core/submission'
import { at, period } from './week'
import { evening as now, paper, postponed } from './priorities'

const start = () => initial('student', now)
const pick: DecideFromOptions = async ({ 选项 }) => ({
  pick: 选项.find((o) => o.涉及.includes('期末论文'))?.编号 ?? 0,
  reason: '试排',
})
const turn = (facts: Snapshot, minute = now, decide = pick) =>
  deliberate(start(), facts, minute, 'Asia/Shanghai', decide)

it('交换考核和应交先后，考核和个人打算都不能替代应交。改期才触发提前联系', async () => {
  const facts = postponed(false)
  facts.matters[0] = paper({ assessment: at(2, 9), intended: at(1, 19) })
  const before = await turn(facts)
  expect(before?.state.pending).toBeNull()
  expect(before?.context.capacity.plan).toMatchObject({ latestStart: at(1, 19, 30) })
  facts.version++
  facts.matters[0] = paper({ assessment: at(5, 9), due: at(2, 9) })
  const changed = await deliberate(before!.state, facts, now, 'Asia/Shanghai', pick)
  const message = settle(changed!.state, facts, now, new Map()).state.contacts[0]!.text
  expect(message).toMatch(/周三.*来不及/)
  expect(message).toMatch(/应交时间为.*周二.*入口.*周六.*教务考核时间为.*周五.*原想.*周四/)
  facts.version++
  facts.matters[0] = paper({ due: at(2, 9), completed: true })
  expect(settle(changed!.state, facts, now, new Map()).state.contacts).toHaveLength(0)
  expect((await turn(facts))?.state.pending).toBeNull()
})

it('周三之前将失去可行起点，仅在明确约定且到达提前量时突破稍后跟进', async () => {
  const facts = postponed(true)
  expect((await turn(facts, now - 1))?.state.pending).toBeNull()
  const result = await turn(facts)
  expect(result?.output).toMatchObject({
    kind: 'contact',
    text: expect.stringMatching(/周三.*来不及.*19:30/),
  })
  facts.bookings = [period(2)]
  expect((await turn(facts))?.state.pending).toBeNull()
  facts.bookings.push(period(3))
  facts.quietUntil = at(2, 8)
  expect((await turn(facts))?.state.pending).toBeNull()
})

it('只列关闭、关闭早于应交和上次成功的旧记录保留各自含义', async () => {
  const facts = postponed(false)
  for (const [item, match] of [
    [paper({ due: null, lock: at(2, 9) }), /未列应交时间.*入口.*周二/],
    [paper({ lock: at(2, 9) }), /应交时间为.*周五.*入口.*周二.*先核实/],
    [paper({ due: at(2, 9), unavailable: true }), /暂时无法查新.*周一.*记录.*应交时间为.*周二/],
  ] as const) {
    facts.matters[0] = item
    expect(item.due).toBe(at(2, 9))
    expect((await turn(facts))?.output).toMatchObject({ text: expect.stringMatching(match) })
  }
})

it('没有应交和关闭依据时，不能拿考核当提交要求。到约定时刻交代覆盖缺口', async () => {
  const facts = postponed(true)
  facts.matters[0] = coursework(paper(), {
    courseId: 'writing',
    assignmentId: 'essay',
    assessment: at(2, 9),
    intended: null,
    unavailable: true,
    assignment: null,
    checked: null,
  })
  expect(facts.matters[0].due).toBeNull()
  const decide = vi.fn(pick)
  expect((await turn(facts, now, decide))?.state.pending).toBeNull()
  expect(decide.mock.calls[0]?.[0].选项.some((o) => o.涉及.includes('期末论文'))).toBe(false)
  expect((await turn(facts, at(3, 9)))?.output).toMatchObject({
    text: expect.stringMatching(/未能核实.*教务考核/),
  })
})
