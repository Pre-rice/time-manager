import { it, expect, vi } from 'vitest'
import { deliberate, type DecideFromOptions } from '../../src/agent-core/deliberate'
import { outstanding } from '../../src/agent-core/commitments'
import { initial, settle, review, type Snapshot, type State } from '../../src/agent-core/review'
import { at, week } from './week'
import { carry, gap, monday, proactive, requests, zone } from './carry'

const start = () => initial('student', monday)
const select =
  (...titles: string[]): DecideFromOptions =>
  async ({ 选项 }) => ({
    picks: 选项.filter((o) => titles.some((t) => o.涉及.includes(t))).map((o) => o.编号),
    reason: '按样例选择',
  })
const album = '校园摄影集'
const group = '小组作品验收'
const speak = (
  state: State,
  facts: Snapshot,
  now: number,
  decide: DecideFromOptions,
  text = '今晚做点什么？',
) =>
  deliberate(state, facts, now, zone, decide, undefined, undefined, {
    owner: 'student',
    id: 'turn',
    text,
  })
async function hold(facts: Snapshot) {
  const turn = await deliberate(start(), facts, monday, zone, select())
  return turn!.state
}

it('相关对话能在定期回顾前接上两件事，不消耗原来的唤醒。暂缓、已选、实际记录相互独立', async () => {
  const facts = requests()
  const state = await hold(facts)
  expect(outstanding(state, facts, monday)).toMatchObject([
    { wait: { since: monday } },
    { purpose: '提议下一步' },
  ])
  const offTopic = await speak(state, facts, at(1, 14), select(), '图书馆几点开？')
  expect(offTopic?.state.next).toBe(state.next)
  expect(offTopic?.state.contacts).toEqual([])
  const decide = vi.fn(select(album))
  const later = await speak(JSON.parse(JSON.stringify(offTopic!.state)), facts, at(1, 16), decide)
  const input = decide.mock.calls[0]![0]
  expect(input.本人这次说).toContain('今晚')
  expect(input.选项).toHaveLength(2)
  expect(input.选项.every((o) => o.上次暂缓)).toBe(true)
  expect(JSON.stringify(input)).not.toMatch(/student|member|leader|first|图书馆/)
  expect(outstanding(later!.state, facts, at(1, 16))).toHaveLength(2)
  const recorded = settle(later!.state, facts, at(1, 16), new Map(), 'turn')
  expect(recorded.message).toMatch(/三张夜景.*19:00.*30 分钟/)
  expect(outstanding(recorded.state, facts, at(1, 16))).toMatchObject([
    { matterId: 'project', wait: { since: monday } },
  ])
  expect(facts.matters.every((m) => !m.done)).toBe(true)
  const reply = await speak(recorded.state, facts, at(1, 17), select(group, album))
  const end = settle(reply!.state, facts, at(1, 17), new Map(), 'turn')
  expect(end.message).toContain('组长')
  expect(end.state.next).toBe(state.next)
  expect(outstanding(end.state, facts, at(1, 17))).toEqual([])
})

it('插入的对话限本轮。切换线程、过期、账号不符、撤销都不能将候选变成主动通知', async () => {
  const facts = requests()
  const state = await hold(facts)
  const pending = (await speak(state, facts, at(1, 14), select(album)))!.state
  expect(pending.pending?.action.kind).toBe('invite')
  expect(settle(pending, facts, at(1, 14), new Map(), 'other').state.contacts).toEqual([])
  expect(settle(pending, facts, at(1, 15), new Map(), 'turn').state.contacts).toEqual([])
  await expect(
    review(state, facts, at(1, 14), async () => null, undefined, {
      id: 'turn',
      owner: 'other',
      text: '继续',
    }),
  ).rejects.toThrow()
  expect(() => outstanding(state, { ...facts, owner: 'other' }, monday)).toThrow()
  facts.version++
  facts.invitations = []
  const stale = settle(pending, facts, at(1, 14), new Map(), 'turn')
  expect(stale.state.contacts).toEqual([])
  expect(outstanding(stale.state, facts, at(1, 14)).map((o) => o.matterId)).toEqual(['project'])
})

it('改课保留之前的等待，通知修订换掉旧依据。撤回后原文不在候选中', async () => {
  const facts = requests()
  const state = await hold(facts)
  facts.version++
  facts.windows = []
  expect(outstanding(state, facts, monday)[0]?.wait?.since).toBe(monday)
  facts.version++
  Object.assign(facts.watches![0]!.notice, { revision: 2, text: '改到周四验收' })
  expect(outstanding(state, facts, monday)[0]?.wait).toBeUndefined()
  const ask = vi.fn(select(group))
  const next = await speak(state, facts, monday + 1, ask)
  expect(ask.mock.calls[0]![0].选项[0]?.动作).toContain('改到周四')
  facts.version++
  facts.watches![0]!.rule = { mode: 'off', original: '不再转达' }
  expect(settle(next!.state, facts, monday + 1, new Map(), 'turn').state.contacts).toEqual([])
  const after = await speak(state, facts, monday + 2, ask)
  expect(after?.state.pending).toBeNull()
  expect(ask).toHaveBeenCalledOnce()
})

it('同一个空档，有主动邀请许可才会自行醒来。临时挪课后不能继续引用旧时段', async () => {
  const facts = proactive()
  facts.windows = [gap]
  const waiting = await hold(facts)
  expect(waiting.next).toBe(gap.start)
  const active = await deliberate(waiting, facts, gap.start, zone, select(album))
  expect(active?.state.pending?.action.kind).toBe('invite')
  facts.version++
  facts.bookings = [gap]
  expect(settle(active!.state, facts, gap.start, new Map()).state.contacts).toEqual([])
  facts.bookings = []
  facts.invitations![0]!.when = 'conversation'
  expect((await hold(facts)).next).toBeGreaterThan(gap.start)
  const fake = await review(start(), facts, gap.start, async () => ({
    kind: 'invite',
    id: 'first',
    matterId: 'album',
    start: gap.start,
  }))
  expect(fake?.state.pending).toBeNull()
})

it('保留有截止的工作段，碎片时间不可合并。增加完整空档后才提出下一步', async () => {
  const facts = proactive()
  facts.matters.push(week().matters[0]!)
  facts.windows = [
    { start: gap.start, end: gap.start + 90 },
    { start: at(2, 9), end: at(2, 9, 15) },
    { start: at(2, 10), end: at(2, 10, 15) },
  ]
  const choose = vi.fn(select(album))
  await speak(start(), facts, monday, choose)
  expect(choose).not.toHaveBeenCalled()
  facts.windows.push({ start: at(3, 9), end: at(3, 9, 30) })
  const turn = await speak(start(), facts, monday, choose)
  expect(turn?.state.pending?.action).toMatchObject({ kind: 'invite', start: at(3, 9) })
})

it('几天没来仍按已约定的简报转达，先等免打扰结束。没有授权、分工未知或过期都不自动汇入', async () => {
  const facts = requests()
  const now = at(3, 8)
  facts.roundup = { start: now, end: now + 60 }
  facts.quietUntil = now + 10
  const state = await hold(facts)
  const quiet = await deliberate(state, facts, now, zone, select(group))
  expect(quiet?.state).toMatchObject({ pending: null, next: now + 10 })
  const noModel = vi.fn(select())
  const ready = await deliberate(quiet!.state, facts, now + 10, zone, noModel)
  expect(noModel).not.toHaveBeenCalled()
  const sent = settle(ready!.state, facts, now + 10, new Map())
  expect(sent.message).toContain('验收')
  expect(
    (await deliberate(sent.state, facts, now + 10, zone, select(group)))?.state.pending,
  ).toBeNull()
  expect((await deliberate(state, facts, now + 60, zone, select()))?.state.pending).toBeNull()
  facts.watches![0]!.roster!.complete = false
  expect((await deliberate(state, facts, now + 10, zone, select()))?.state.pending).toBeNull()
  delete facts.roundup
  facts.watches![0]!.roster!.complete = true
  expect((await deliberate(state, facts, now + 10, zone, select()))?.state.pending).toBeNull()
})

it('固定策略走完所有分支，三天没打开时由核心找到空档，不靠回放指定唤醒', async () => {
  const rows = vi.fn()
  const ask = vi.fn(async (_system: string, input: string) => {
    const q = JSON.parse(input).本人这次说
    return select(q ? (q.includes('喜欢') ? album : q.includes('组') ? group : '') : album)(
      JSON.parse(input),
    )
  })
  await carry(ask, rows)
  expect(rows.mock.calls.every(([row]) => row.match)).toBe(true)
  expect(rows.mock.calls.filter(([row]) => row.message).map(([row]) => row.actual)).toEqual([
    ['album'],
    ['project'],
    ['project'],
    ['album'],
    ['project'],
  ])
  expect(ask.mock.calls.length).toBeLessThanOrEqual(14)
})
