import { expect, it, vi } from 'vitest'
import { deliberate, type DecideFromOptions } from '../../src/agent-core/deliberate'
import { initial, review, settle } from '../../src/agent-core/review'
import { at, baseline } from './week'
import { mixed, evening as now } from './priorities'

const start = () => initial('student', now)
const zone = 'Asia/Shanghai'
const choose =
  (title: string): DecideFromOptions =>
  async ({ 选项 }) => ({
    pick: 选项.find((o) => o.涉及.includes(title))?.编号 ?? 0,
    reason: '按预设条件选择',
  })

it('复现同一时刻的普通通知和排期冲突。提醒保留五分钟余量，暂缓的通知重启后可重新判断', async () => {
  const facts = mixed()
  const first = await review(start(), facts, now, baseline)
  expect(first?.state.pending?.action).toMatchObject({
    kind: 'contact',
    matters: expect.arrayContaining(['report', 'talk']),
  })
  const recorded = settle(first!.state, facts, now, new Map())
  expect(recorded.state.next).toBe(now)
  const next = await review(JSON.parse(JSON.stringify(recorded.state)), facts, now + 1, baseline)
  expect(next?.state.pending?.action.kind).toBe('notice')
  const after = settle(next!.state, facts, now + 1, new Map())
  expect(after.state.contacts.map((c) => c.at)).toEqual([now, now + 1])
  expect((await review(after.state, facts, now + 1, baseline))?.state.pending).toBeNull()
})

it.each([false, true])(
  '所有可执行项一次比较，翻转顺序 %s，选择后其余事项重新看最新事实',
  async (reverse) => {
    const facts = mixed(true)
    if (reverse) {
      facts.watches!.reverse()
      facts.matters.reverse()
    }
    const chooseNow = vi.fn(choose('出行确认'))
    const first = await deliberate(start(), facts, now, zone, chooseNow)
    const input = chooseNow.mock.calls[0]![0]
    expect(input.选项).toHaveLength(3)
    expect(input.选项.find((o) => o.涉及.includes('报告'))?.距希望提醒时刻还有几分钟).toBe(0)
    expect(input.选项.find((o) => o.涉及.includes('出行确认'))?.本人任务截止).toContain('18:30')
    expect(JSON.stringify(input)).not.toMatch(/member|leader|student|project/)
    const state = settle(first!.state, facts, now, new Map()).state
    expect(state.contacts[0]?.subjects[0]?.id).toBe('check')
    const pending = await deliberate(state, facts, now, zone, choose('报告'))
    expect(pending?.state.pending?.action.kind).toBe('contact')
    facts.version++
    facts.matters.find((m) => m.id === 'report')!.done = true
    const dropped = settle(pending!.state, facts, now, new Map())
    expect(dropped.result).toContain('重新判断')
    const changed = await deliberate(dropped.state, facts, now, zone, choose('小组作品验收'))
    expect(changed?.state.pending?.action).toMatchObject({ kind: 'notice', matterId: 'project' })
  },
)

it('明确静默有效，伪造候选、修改原文、超出编号和过期动作不能执行', async () => {
  const facts = mixed(true)
  for (const selection of [
    { kind: 'offer', index: 2 },
    { kind: 'offer', index: 0, duty: 'personal' },
    { kind: 'quiet', reason: '稍后' },
  ]) {
    const turn = await review(start(), facts, now, async () => selection)
    expect(turn?.state.pending).toBeNull()
  }
  const turn = await deliberate(start(), facts, now, zone, async (input) => {
    const selected = input.选项.find((o) => o.涉及.includes('出行确认'))!
    selected.动作 = '改成其他内容'
    return { pick: selected.编号, reason: '即将到期' }
  })
  expect(settle(turn!.state, facts, now, new Map()).state.contacts[0]?.text).toContain('乘车')
  expect(settle(turn!.state, facts, at(1, 18, 30), new Map()).state.contacts).toHaveLength(0)
  facts.quietUntil = at(1, 19)
  const decide = vi.fn(choose('出行确认'))
  expect((await deliberate(start(), facts, now, zone, decide))?.state.pending).toBeNull()
  expect(decide).not.toHaveBeenCalled()
})
