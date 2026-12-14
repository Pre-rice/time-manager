import { expect, it, vi } from 'vitest'
import { revise } from '../../src/agent-core/agreements'
import { initial, review, settle, type Snapshot } from '../../src/agent-core/review'
import { at } from './week'
import { evening, followThrough, mixed, scheduled } from './priorities'

const start = () => initial('student', evening)
const due = at(1, 20)
const end = at(1, 21)
const wait = async () => ({ kind: 'quiet', reason: '稍后再说' })
const send = async () => ({ kind: 'offer', index: 0 })
function alone() {
  const facts = scheduled(mixed())
  facts.matters = facts.matters.filter((m) => m.id === 'project')
  return facts
}

it('静默不算已转达。重启到点后无需模型，未核实的身份只保留疑点，执行后不重复', async () => {
  const facts = alone()
  delete facts.watches![0]!.notice.requiredGroups
  const first = await review(start(), facts, evening, wait, async () => ({ basis: 'unknown' }))
  expect(first?.state).toMatchObject({ next: due, contacts: [], pending: null })
  const restored = JSON.parse(JSON.stringify(first!.state))
  const offline = vi.fn(async () => {
    throw new Error('不可用')
  })
  expect(await review(restored, facts, due - 1, offline, offline)).toBeNull()
  const turn = await review(restored, facts, due, offline, offline)
  expect(offline).not.toHaveBeenCalled()
  const state = settle(turn!.state, facts, due, new Map()).state
  expect(state.contacts).toMatchObject([
    {
      at: due,
      text: expect.stringMatching(/还不确定.*课程通知.*组长/),
      notice: { evidence: 'unassessed' },
    },
  ])
  expect((await review(state, facts, due, send))?.state.pending).toBeNull()
  expect(settle(state, facts, due, new Map()).state.contacts).toHaveLength(1)
})

it('提前转达不重发，免打扰期间换人和修订只在恢复时转达最新版', async () => {
  const facts = alone()
  const early = await review(start(), facts, evening, send)
  const sent = settle(early!.state, facts, evening, new Map()).state
  const done = await review(sent, facts, evening, send)
  expect(done!.state.next).toBeGreaterThan(due)
  facts.version++
  facts.quietUntil = due + 15
  const watch = facts.watches![0]!
  watch.roster!.groups = ['leader']
  Object.assign(watch.notice, { revision: 2, text: '组长现在要带海报' })
  const quiet = await review(done!.state, facts, due, send)
  expect(quiet?.state).toMatchObject({ pending: null, next: due + 15 })
  const resumed = await review(quiet!.state, facts, due + 15, wait)
  const outcome = settle(resumed!.state, facts, due + 15, new Map())
  expect(outcome.state.contacts[1]).toMatchObject({
    text: expect.stringMatching(/有你的任务.*海报/),
    notice: { revision: 2 },
  })
})

it('约定只覆盖指定原文。换来源、换通知、完成或撤回都使队列失效', async () => {
  const original = alone()
  const pending = (await review(start(), original, due, wait))!.state
  const changes: ((f: Snapshot) => void)[] = [
    (f) => {
      f.watches![0]!.notice.id = 'other'
    },
    (f) => {
      f.watches![0]!.notice.source = '其他来源'
    },
    (f) => {
      f.matters[0]!.done = true
    },
    (f) => {
      f.watches![0]!.clarification = '先等等？'
    },
  ]
  const stopped = await revise(original, 'project', '不用提醒了', due, async () => ({
    change: 'off',
  }))
  for (const facts of [
    stopped.facts,
    ...changes.map((change) => {
      const facts = structuredClone(original)
      facts.version++
      change(facts)
      return facts
    }),
  ]) {
    const dropped = settle(pending, facts, due, new Map())
    expect(dropped.state.contacts).toEqual([])
    expect((await review(dropped.state, facts, due, send))?.state.pending).toBeNull()
  }
})

it('过期不补发，窗口不合法时报错，不能用普通入口绕过', async () => {
  const facts = alone()
  const pending = (await review(start(), facts, due, wait))!.state
  expect(settle(pending, facts, end, new Map()).state.contacts).toHaveLength(0)
  expect((await review(start(), facts, end, send))?.state.pending).toBeNull()
  facts.watches![0]!.rule.relay!.until = due
  await expect(review(start(), facts, evening, wait)).rejects.toThrow('转达约定无效')
})

it('整晚都选静默，有时点的原文仍转达，普通约定和排期没有被冒充为定时指令', async () => {
  const rows = vi.fn()
  const ask = vi.fn(async () => ({ pick: 0, reason: '暂缓' }))
  await followThrough(ask, rows)
  expect(rows.mock.calls.map(([row]) => row.contacts)).toEqual([
    [],
    [{ minute: 95, ids: 'project' }],
    [{ minute: 95, ids: 'project' }],
  ])
  expect(ask.mock.calls.length).toBeLessThanOrEqual(14)
})
