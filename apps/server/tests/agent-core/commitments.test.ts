import { continueExchange, feedback } from '../../src/agent-core/feedback'
import { it, expect, vi } from 'vitest'
import { deliberate, type DecideFromOptions } from '../../src/agent-core/deliberate'
import { outstanding } from '../../src/agent-core/commitments'
import { initial, settle, review, type Snapshot, type State } from '../../src/agent-core/review'
import { at, week } from './week'
import { conversation, corrections, carry, gap, monday, proactive, requests, zone } from './carry'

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
    { purpose: '转达通知' },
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
    { matterId: 'project', wait: { since: at(1, 14) } },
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
  const state = (await speak(start(), facts, monday, select()))!.state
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
  facts.watches![0]!.rule.informational = 'conversationOrRoundup'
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

it('相同的第二句话，先前的休息请求改变候选。过了本地日期恢复，不能用“暂缓”标记目标已完成', async () => {
  const facts = requests()
  facts.windows.push({ start: at(2, 19), end: at(2, 19, 30) })
  const state = await hold(facts)
  const input = { id: 'rest', owner: facts.owner, text: '今天先不聊摄影集。' }
  const request = vi.fn(async () => ({ change: 'today', targets: [2] }))
  const changed = await feedback(state, facts, monday, input, request)
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/member|leader|student|课程通知|实物/)
  expect(outstanding(state, changed.facts, at(1, 16))[1]).toMatchObject({ pausedUntil: at(2, 0) })
  const next = async (f: Snapshot, now: number) => {
    const turn = await speak(state, JSON.parse(JSON.stringify(f)), now, select(album))
    return settle(turn!.state, f, now, new Map(), 'turn').message
  }
  expect(await next(facts, at(1, 16))).toContain('夜景')
  expect(await next(changed.facts, at(1, 16))).toBeUndefined()
  expect(await next(changed.facts, at(2, 16))).toContain('夜景')
  expect(changed.facts.matters).toEqual(facts.matters)
})

it('收回只对这一版通知生效。队列旧动作失效，换成本人要行动后不能继续沉默', async () => {
  const facts = requests()
  const state = await hold(facts)
  const old = await speak(state, facts, monday, select(group))
  const response = await feedback(
    state,
    facts,
    monday,
    { id: 'drop', owner: facts.owner, text: '这条我看过了' },
    async () => ({ change: 'stop', targets: [1] }),
  )
  const f = response.facts
  expect(settle(old!.state, f, monday, new Map(), 'turn').state.contacts).toHaveLength(0)
  expect((await speak(state, f, monday, select(group)))?.state.pending).toBeNull()
  f.version++
  f.watches![0]!.roster!.groups = ['auditor', 'member']
  expect((await speak(state, f, monday, select(group)))?.state.pending).toBeNull()
  f.version++
  f.watches![0]!.roster!.groups = ['leader']
  const turn = await deliberate(state, f, monday, zone, select(group))
  expect(settle(turn!.state, f, monday, new Map()).message).toContain('有你的任务')
})

it('不允许模型扩大权限、篡改编号、在旧快照写入，定时和本人任务不参与可暂缓清单', async () => {
  const state = start()
  const facts = requests()
  const input = { owner: facts.owner, id: 'limit', text: '今天暂停' }
  for (const response of [
    { change: 'today', targets: [1, 3] },
    { change: 'stop', targets: [] },
    { change: 'read', targets: [1] },
  ]) {
    const result = await feedback(state, facts, monday, input, async () => response)
    expect(result).toEqual({ change: 'invalid', facts })
  }
  await expect(
    feedback(state, facts, monday, input, async () => {
      facts.version++
      return { change: 'today', targets: [1] }
    }),
  ).rejects.toThrow('事实发生变化')
  facts.invitations = []
  const watch = facts.watches![0]!
  const ask = vi.fn(async () => ({ change: 'stop', targets: [1] }))
  watch.roster!.groups = ['leader']
  await feedback(state, facts, monday, input, ask)
  watch.roster!.groups = ['member']
  delete watch.rule.informational
  watch.rule.relay = {
    source: watch.notice.source,
    id: watch.notice.id,
    at: at(1, 17),
    until: at(1, 18),
  }
  await feedback(state, facts, monday, input, ask)
  expect(ask).not.toHaveBeenCalled()
})

it('只许顺便说的普通消息不能借后台或简报主动转达。本人责任变化按同一版原文重新核对', async () => {
  const facts = requests()
  const choose = vi.fn(select(group))
  const first = await deliberate(start(), facts, monday, zone, choose)
  expect(first!.state.pending).toBeNull()
  facts.roundup = { start: monday, end: monday + 60 }
  const brief = await deliberate(start(), facts, monday, zone, choose)
  expect(brief!.state.pending).toBeNull()
  expect(choose).not.toHaveBeenCalled()
  const turn = await speak(start(), facts, monday, choose)
  const sent = settle(turn!.state, facts, monday, new Map(), 'turn').state
  expect(outstanding(sent, facts, monday).map((o) => o.matterId)).toEqual(['album'])
  facts.version++
  facts.watches![0]!.roster!.groups = ['leader']
  expect(outstanding(sent, facts, monday).map((o) => o.matterId)).toContain('project')
  const next = await deliberate(sent, facts, monday, zone, choose)
  expect(settle(next!.state, facts, monday, new Map()).message).toContain('有你的任务')
})

it('纠正实验按实际联系对象计分，不能只看意图类别', async () => {
  const rows = vi.fn()
  await corrections(async () => ({ change: 'today', targets: [2] }), rows)
  expect(rows.mock.calls.map(([row]) => row.match)).toEqual([
    true,
    false,
    false,
    false,
    false,
    false,
  ])
})

it('两段对话只有第一句不同。临时暂停和这次不用再提，对隔天的相同问题给出不同结果', async () => {
  const rows = vi.fn()
  const ask = vi.fn(async (_system: string, raw: string) => {
    const input = JSON.parse(raw)
    const text = input.本人这次说 as string
    if (input.待接续) {
      if (text.includes('放一放')) return { change: 'today', targets: [2] }
      if (text.includes('不用再')) return { change: 'stop', targets: [2] }
      return { change: 'unchanged', targets: [] }
    }
    return select(text.includes('验收') ? group : album)(input)
  })
  await conversation(ask, rows)
  expect(rows.mock.calls).toHaveLength(8)
  expect(rows.mock.calls.every(([row]) => row.match)).toBe(true)
  expect(ask.mock.calls.length).toBeLessThanOrEqual(14)
})

it('含糊时不插话，改口可以使原有的后台提议失效，决策中途变更不能覆盖本人操作', async () => {
  const facts = proactive()
  facts.windows = [gap]
  const pending = (await deliberate(start(), facts, gap.start, zone, select(album)))!.state
  const exchange = { owner: facts.owner, id: 'rest', text: '今天休息' }
  const response = await continueExchange(pending, facts, gap.start, zone, exchange, async () => ({
    change: 'today',
    targets: [1],
  }))
  expect(response.state).toMatchObject({ next: gap.start, pending: null })
  const ask = vi.fn(async () => ({ change: 'unclear', targets: [] }))
  const uncertain = await continueExchange(start(), facts, monday, zone, exchange, ask)
  expect(uncertain.result).toContain('澄清')
  expect(ask).toHaveBeenCalledOnce()
  await expect(
    continueExchange(start(), facts, monday, zone, exchange, async (_system, raw) => {
      if (JSON.parse(raw).待接续) return { change: 'unchanged', targets: [] }
      facts.version++
      return { picks: [1], reason: '继续' }
    }),
  ).rejects.toThrow('对话期间事实发生变化')
})
