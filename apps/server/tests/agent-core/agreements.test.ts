import { expect, it, vi } from 'vitest'
import { revise, type Ask } from '../../src/agent-core/agreements'
import { initial, review, settle, type Snapshot, type State } from '../../src/agent-core/review'
import { now, onlyNotice, tomorrow, watched } from './agreements'
import { journey } from './journey'
import { at, week } from './week'

const start = () => initial('student', now)
const self: Ask = async () => ({ basis: 'role', audience: '组长' })
const other: Ask = async () => ({ basis: 'excluded', audience: '组长' })
const missing: Ask = async () => ({ basis: 'unknown' })
const edit = async (facts: Snapshot, change: string) =>
  (await revise(facts, 'project', '本人交代', now, async () => ({ change }))).facts

async function step(
  state: State,
  facts: Snapshot,
  ask: Ask,
  minute = now,
  materials = new Map<string, string>(),
) {
  const turn = await review(state, facts, minute, onlyNotice, ask)
  if (!turn) throw new Error('未触发回顾')
  return settle(turn.state, facts, minute, materials).state
}

it('身份判断与意愿隔离，约定改变后复用判断，转述不改约定，重启后同一通知只说一次', async () => {
  const facts = await edit(watched('我是组员'), 'personal')
  const judge = vi.fn<Ask>(other)
  const ignored = await step(start(), facts, judge)
  expect(ignored.contacts).toHaveLength(0)
  expect(JSON.stringify(judge.mock.calls)).not.toMatch(/本人交代|student|project/)
  expect(await edit(facts, 'unchanged')).toEqual(facts)
  const all = await edit(facts, 'updates')
  const told = await step(JSON.parse(JSON.stringify(ignored)), all, judge)
  expect(told.contacts).toHaveLength(1)
  expect((await step(told, all, judge)).contacts).toHaveLength(1)
  expect(judge).toHaveBeenCalledOnce()
  expect(facts.watches![0]!.rule.mode).toBe('personal')
})

it('同一通知从告知变为本人要做，换人后纠正，再次接手仍能提醒', async () => {
  const facts = await edit(watched('我是组员'), 'updates')
  let state = start()
  for (const [i, identity] of ['组员', '组长', '组员', '组长'].entries()) {
    facts.version++
    facts.watches![0]!.identity = '我是' + identity
    state = await step(state, facts, identity === '组长' ? self : other)
    expect(state.contacts).toHaveLength(i + 1)
  }
  expect(state.contacts[1]?.text).toContain('可能')
  expect(state.contacts[2]?.text).toContain('更正')
  expect(state.contacts[2]?.text).not.toContain('不用你做')
  expect(state.contacts[2]?.notice?.evidence).toBe('model')
  expect(state.contacts.map((c) => c.notice?.personal)).toEqual([false, true, false, true])
})

it('取消只有在先前确实提醒过本人时才需要纠正，依据缺失不算取消，旧版本不能复活', async () => {
  const facts = await edit(watched('我是组长'), 'personal')
  const old = structuredClone(facts)
  const told = await step(start(), facts, self)
  facts.version++
  delete facts.watches![0]!.identity
  const unsure = await step(told, facts, missing)
  expect(unsure.contacts).toHaveLength(1)
  facts.version++
  Object.assign(facts.watches![0]!.notice, { revision: 2, text: '取消验收' })
  const cancelled = async () => ({ basis: 'none' })
  const corrected = await step(unsure, facts, cancelled)
  expect(corrected.contacts[1]?.text).toContain('更正')
  expect((await step(start(), facts, cancelled)).contacts).toHaveLength(0)
  old.version = facts.version + 1
  expect((await step(corrected, old, self)).contacts).toHaveLength(2)
})

it('旧提议遇到本人叫停、临时静默、含糊修改或无效输出都失效，停止期间不能借普通联系绕过', async () => {
  const facts = await edit(watched('我是组长'), 'personal')
  const pending = (await review(start(), facts, now, onlyNotice, self))!.state
  expect(pending.pending?.action.kind).toBe('notice')
  for (const change of ['off', 'pauseToday', 'unclear', 'bad']) {
    const updated = await edit(facts, change)
    const dropped = settle(pending, updated, now, new Map())
    expect(dropped.result).toContain('重新判断')
    const ask = vi.fn(self)
    const bad = await review(
      dropped.state,
      updated,
      now,
      async () => ({ kind: 'contact', matters: ['project'], text: '打扰' }),
      ask,
    )
    expect(bad?.state.pending).toBeNull()
    expect(ask).not.toHaveBeenCalled()
    if (change === 'pauseToday')
      expect((await step(bad!.state, updated, self, tomorrow)).contacts).toHaveLength(1)
  }
})

it('今日安静只对指定事项生效，结束时重评最新通知，仍遵守整个人的免打扰', async () => {
  const facts = await edit(await edit(watched('组长'), 'personal'), 'pauseToday')
  facts.matters.push(...week().matters)
  const turn = await review(
    start(),
    facts,
    now,
    async () => ({ kind: 'contact', matters: ['report'], text: '报告' }),
    self,
  )
  const told = settle(turn!.state, facts, now, new Map()).state
  expect(told.contacts[0]?.text).toBe('报告')
  expect(told.next).toBe(tomorrow)
  facts.version++
  facts.quietUntil = at(2, 8)
  Object.assign(facts.watches![0]!.notice, { revision: 2, text: '组长验收改到周五' })
  const sleep = await step(told, facts, self, tomorrow)
  expect(sleep.contacts).toHaveLength(1)
  expect((await step(sleep, facts, self, at(2, 8))).contacts[1]?.text).toContain('改到周五')
})

it('身份未知时只读本人授权的对应名单，失败不重读，撤权后原文及判断失效', async () => {
  const facts = await edit(watched(), 'personal')
  facts.watches![0]!.lookup = { grant: 'g', source: '分工' }
  expect((await step(start(), facts, self)).contacts).toHaveLength(0)
  facts.grants = [{ id: 'g', matterId: 'project', sources: ['分工'], reads: 1, until: tomorrow }]
  const prepared = await step(start(), facts, missing, now, new Map([['分工', '本人是组长']]))
  expect(prepared.readings).toHaveLength(1)
  const pending = await review(prepared, facts, now, onlyNotice, self)
  expect(pending?.state.pending?.action.kind).toBe('notice')
  const failed = await step(start(), facts, missing)
  expect((await step(failed, facts, missing)).readings).toHaveLength(1)
  facts.version++
  facts.grants = []
  const cancelled = settle(pending!.state, facts, now, new Map())
  const judge = vi.fn<Ask>(missing)
  expect((await step(cancelled.state, facts, judge)).contacts).toHaveLength(0)
  expect(JSON.stringify(judge.mock.calls)).not.toContain('本人是组长')
})

it('普通提议不能伪造通知责任，跨账号和重复约定在发起判断前拒绝', async () => {
  const facts = await edit(watched('组员'), 'personal')
  const fake = async () => ({ kind: 'notice', matterId: 'project', revision: 1, duty: 'everyone' })
  expect((await review(start(), facts, now, fake, other))?.state.pending).toBeNull()
  const judge = vi.fn<Ask>(self)
  await expect(review(initial('another', now), facts, now, onlyNotice, judge)).rejects.toThrow()
  facts.watches!.push(facts.watches![0]!)
  await expect(review(start(), facts, now, onlyNotice, judge)).rejects.toThrow()
  expect(judge).not.toHaveBeenCalled()
})

it('连续两天从查证到更正、跨夜转达和撤回，分开核对动作与责任', async () => {
  const role = (audience: string, basis: string) => ({ basis, audience })
  const answers: object[] = [
    { change: 'personal' },
    role('值班技术员', 'unknown'),
    role('值班技术员', 'role'),
    { change: 'unchanged' },
    role('值班技术员', 'excluded'),
    { change: 'pauseToday' },
    role('检票人员', 'role'),
    role('检票人员', 'role'),
    { change: 'off' },
  ]
  const run = async (lastDuty: object) => {
    const queue = [...answers]
    queue[7] = lastDuty
    const rows: object[] = []
    const result = await journey(
      async () => queue.shift(),
      (row) => rows.push(row),
    )
    expect(queue).toHaveLength(0)
    expect(rows).toHaveLength(11)
    expect(result.contacts).toHaveLength(3)
    expect(result.contacts[1]?.text).toContain('更正')
    expect(result.contacts[2]?.text).toContain(
      '今天是 2026-12-15。放映会排班（2026-12-14 发布）原文「明天',
    )
    return rows
  }
  for (const row of await run(answers[7]!)) expect(row).toMatchObject({ match: true })
  const mistaken = await run({ basis: 'membership', audience: '检票人员' })
  expect(mistaken[9]).toMatchObject({ actionMatch: true, dutyMatch: false, match: false })
})

it('当地的今天按日界线结束，夏令时开始日只有 23 小时，理解期间的新版本不能被覆盖', async () => {
  const facts = watched()
  facts.watches![0]!.timeZone = 'America/New_York'
  const midnight = Date.UTC(2026, 2, 8, 5) / 60000
  const pause = await revise(facts, 'project', '今天休息', midnight, async () => ({
    change: 'pauseToday',
  }))
  expect(pause.facts.watches![0]!.pause?.until).toBe(midnight + 23 * 60)
  await expect(
    revise(facts, 'project', '照旧', now, async () => {
      facts.version++
      return { change: 'personal' }
    }),
  ).rejects.toThrow('变化')
})

it('无出处的全员判断不会放行，缺少可信发布时间时拒绝回顾', async () => {
  const facts = await edit(watched(), 'personal')
  const all = async () => ({ basis: 'membership', audience: '所有人' })
  const turn = await review(start(), facts, now, onlyNotice, all)
  expect(turn?.checks?.[0]?.result).toContain('未取得有效')
  expect(turn?.state.pending).toBeNull()
  facts.watches![0]!.notice.publishedAt = now + 1
  await expect(review(start(), facts, now, onlyNotice, all)).rejects.toThrow('无效通知')
})

it('名单授权和已查得的身份资料不向普通提议开放，停止后也不能借查阅动作绕过', async () => {
  const facts = await edit(watched(), 'personal')
  facts.watches![0]!.lookup = { grant: 'g', source: '名单' }
  facts.grants = [{ id: 'g', matterId: 'project', sources: ['名单'], reads: 1, until: tomorrow }]
  const prepared = await step(start(), facts, missing, now, new Map([['名单', '当日职务']]))
  const stopped = await edit(facts, 'off')
  for (const state of [start(), prepared]) {
    const turn = await review(
      state,
      stopped,
      now,
      async (input) => {
        expect(JSON.stringify(input)).not.toMatch(/名单|当日职务/)
        return { kind: 'read', grant: 'g', source: '名单' }
      },
      self,
    )
    expect(turn?.state.pending).toBeNull()
  }
})

it('关注通知不等于参与其中，只有到手的成员依据能支持全员要求，成员证据变化后重新核实', async () => {
  const facts = await edit(watched(), 'personal')
  const watch = facts.watches![0]!
  watch.notice.text = '所有成员都要上传自评。'
  delete watch.membership
  const judge = vi.fn(async () => ({ basis: 'membership', audience: '所有成员' }))
  const unknown = await step(start(), facts, judge)
  expect(unknown.contacts).toHaveLength(0)
  facts.version++
  watch.membership = '本人已加入该组。'
  const known = await step(unknown, facts, judge)
  expect(known.contacts).toHaveLength(1)
  expect(judge).toHaveBeenCalledTimes(2)
})

it('来源明确列出责任组时直接核对分工，分工缺失或不全不能推断已取消，无需模型', async () => {
  const facts = await edit(watched('我是司机，不兼任志愿者。'), 'personal')
  const watch = facts.watches![0]!
  watch.notice = {
    source: '活动系统',
    id: 'outing',
    revision: 1,
    publishedAt: now,
    text: '全体随车志愿者到北门领对讲机。',
    requiredGroups: ['crew', 'reserve'],
  }
  const ask = vi.fn(self)
  let state = await step(start(), facts, ask)
  expect(state.contacts).toHaveLength(0)
  watch.roster = { source: '别的活动', groups: ['crew'], complete: true, until: tomorrow }
  facts.version++
  state = await step(state, facts, ask)
  expect(state.contacts).toHaveLength(0)
  watch.roster = { source: '活动系统', groups: ['reserve'], complete: false, until: tomorrow }
  facts.version++
  const proposed = await review(state, facts, now, onlyNotice)
  state = settle(proposed!.state, facts, now, new Map()).state
  expect(state.contacts[0]?.notice?.evidence).toBe('source')
  expect(state.contacts[0]?.text).toContain('这次有你的任务')
  watch.roster.groups = ['driver']
  facts.version++
  state = await step(state, facts, ask)
  expect(state.contacts).toHaveLength(1)
  watch.roster.complete = true
  facts.version++
  state = await step(state, facts, ask)
  expect(state.contacts[1]?.text).toContain('现在不用你做了')
  expect(ask).not.toHaveBeenCalled()
})

it('名单失效后排队中的提醒作废，来源正式取消仍能更正已经发出的提醒', async () => {
  const facts = await edit(watched(), 'personal')
  const watch = facts.watches![0]!
  watch.notice.requiredGroups = ['leader']
  watch.roster = { source: watch.notice.source, groups: ['leader'], complete: true, until: now + 1 }
  const turn = await review(start(), facts, now, onlyNotice)
  const expired = settle(turn!.state, facts, now + 1, new Map())
  expect(expired.result).toContain('重新判断')
  expect((await step(expired.state, facts, self, now + 1)).contacts).toHaveLength(0)
  const told = settle(turn!.state, facts, now, new Map()).state
  facts.version++
  Object.assign(watch.notice, { revision: 2, text: '验收取消。', requiredGroups: [] })
  const cancelled = await step(told, facts, self, now + 2)
  expect(cancelled.contacts[1]?.text).toContain('现在不用你做了')
})
