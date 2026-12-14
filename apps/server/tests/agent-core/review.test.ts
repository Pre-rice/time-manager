import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { initial, review, settle, type Decide, type State } from '../../src/agent-core/review'
import { application, at, examples, replay, week } from './week'

const monday = at(1, 10)
const start = () => initial('student', monday)
const contact: Decide = async () => ({
  kind: 'contact',
  matters: ['report'],
  text: '报告要再看看吗？',
})
const sources = new Map([['official', '本年度材料要提前五天申请。']])

describe('没有人来找助理时', () => {
  it('另有一项用时未知或单独就排不下，不应遮住前两项的机会', async () => {
    for (const remaining of [null, [{ id: 'long', minutes: 240 }]]) {
      const facts = week()
      facts.matters.push({ id: 'third', title: '第三件事', due: at(5, 10), done: false, remaining })
      const { state, trace } = await replay(facts, at(1, 19))
      const view = trace.at(-1)!.context.capacity
      expect(remaining ? view.unplaceable.map((block) => block.matterId) : view.unknown).toEqual([
        'third',
      ])
      expect(state.contacts.map((c) => c.at)).toEqual([at(1, 18, 25)])
      expect(state.contacts[0]!.subjects.map((s) => s.id).sort()).toEqual(['report', 'talk'])
    }
  })

  it.each([
    ['两件事争用周四', 1],
    ['周三多两小时', 3],
    ['周三多两段一小时', 1],
    ['只有一件事', 4],
  ] as const)('%s，在最晚开始前留出提前量和执行时间', async (name, day) => {
    const facts = examples()[name]
    const before = structuredClone(facts)
    const run = await replay(facts, at(5, 9))
    expect(run.state.contacts.map((c) => c.at)).toEqual([at(day, 18, 25)])
    expect(facts).toEqual(before)
    expect(await replay(facts, at(5, 9))).toEqual(run)
  })

  it('本人已安排、暂不打扰、用时未知，同样没发出也要能区分原因', async () => {
    const cases = examples()
    const cutoff = at(1, 19)
    const reserved = await replay(cases.两件事都已安排, cutoff)
    const quiet = await replay(cases.暂时不打扰, cutoff)
    const missing = await replay(cases.用时未知, cutoff)
    for (const run of [reserved, quiet, missing]) expect(run.state.contacts).toHaveLength(0)
    expect(reserved.trace.at(-1)?.context.capacity.reserved).toEqual(['r', 't'])
    expect(quiet.trace.at(-1)?.result).toBe('本人要求安静')
    expect(missing.trace.at(-1)?.context.capacity.unknown).toEqual(['talk'])
    expect(missing.trace.at(-1)?.result).toBe('主动静默')
  })

  it('用户手动挪课后旧唤醒失效，提前量变化也能改变时机', async () => {
    const facts = week()
    const decide = vi.fn<Decide>(async () => ({ kind: 'quiet', reason: '先观察' }))
    const first = (await review(start(), facts, monday, decide))!
    expect(first.state.next).toBe(at(1, 18, 25))
    expect(await review(first.state, facts, monday + 1, decide)).toBeNull()
    facts.version++
    facts.bookings.pop()
    facts.lead = 100
    const second = (await review(first.state, facts, monday + 2, decide))!
    expect(await review(second.state, facts, first.state.next, decide)).toBeNull()
    expect(decide).toHaveBeenCalledTimes(2)
    expect((await replay(facts, at(4, 9))).state.contacts[0]?.at).toBe(at(3, 17, 45))
  })
})

describe('交代、变化和恢复', () => {
  function later() {
    const facts = week()
    facts.followUps.push({ id: 'later', matterId: 'report', at: at(3, 9) })
    return facts
  }

  it('周三再说。照旧就等到周三，提前到周二则重新联系，已完成就停止', async () => {
    const facts = later()
    const first = (await review(start(), facts, monday, contact))!
    expect(first.state.pending).toBeNull()
    const wed = (await review(first.state, facts, at(3, 9), contact))!
    expect(settle(wed.state, facts, at(3, 9), sources).state.contacts).toHaveLength(1)
    facts.version++
    facts.matters[0]!.due = at(2, 9)
    const early = (await review(first.state, facts, monday + 1, contact))!
    expect(settle(early.state, facts, monday + 1, sources).state.contacts).toHaveLength(1)
    facts.version++
    facts.matters[0]!.done = true
    const cancelled = settle(early.state, facts, monday + 2, sources)
    expect(cancelled.state.contacts).toHaveLength(0)
    expect(early.context.facts.matters[0]!.done).toBe(false)
    await expect(
      review(cancelled.state, early.context.facts, monday + 2, contact),
    ).rejects.toThrow()
    expect((await review(cancelled.state, facts, monday + 2, contact))!.state.pending).toBeNull()
  })

  it('决策期间手改日历，旧提议仍引用原快照，执行前强制重评', async () => {
    const facts = week()
    const cycle = (await review(start(), facts, monday, async (context) => {
      facts.version++
      facts.bookings.pop()
      return contact(context)
    }))!
    const after = settle(cycle.state, facts, monday, sources)
    expect(cycle.context.facts.bookings).toHaveLength(2)
    expect(after.state.contacts).toHaveLength(0)
    const next = (await review(after.state, facts, monday, contact))!
    expect(next.context.reason).toBe('旧提议失效')
    expect(next.context.capacity.plan).toMatchObject({ latestStart: at(3, 19, 30) })
  })

  it('把中断前的状态落盘。恢复先查时效，正常执行后重放不会重复联系', async () => {
    const facts = week()
    const dir = mkdtempSync(join(tmpdir(), 'tm-core-'))
    const path = join(dir, 'snapshot.json')
    try {
      const cycle = (await review(start(), facts, monday, contact))!
      writeFileSync(path, JSON.stringify(cycle.state))
      const restored: State = JSON.parse(readFileSync(path, 'utf8'))
      const expired = settle(restored, facts, at(2, 10), sources)
      expect(expired.state.contacts).toHaveLength(0)
      expect(expired.state.next).toBe(at(2, 10))
      const recorded = settle(restored, facts, monday + 1, sources)
      expect(settle(recorded.state, facts, monday + 2, sources).state.contacts).toHaveLength(1)
      facts.version++
      expect((await review(recorded.state, facts, monday + 2, contact))!.state.pending).toBeNull()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it('模型改输入、捏造写入工具、读取其他账号或旧版本都无法执行', async () => {
    const facts = week()
    const turn = (await review(start(), facts, monday, async (input) => {
      input.facts.bookings.length = 0
      return { kind: 'editCalendar', target: 'r' }
    }))!
    expect(facts.bookings).toHaveLength(2)
    expect(turn.state.pending).toBeNull()
    expect(turn.result).toContain('拒绝')
    const decide = vi.fn(contact)
    await expect(review(turn.state, { ...facts, owner: 'other' }, monday, decide)).rejects.toThrow()
    await expect(review(turn.state, { ...facts, version: 0 }, monday, decide)).rejects.toThrow()
    expect(decide).not.toHaveBeenCalled()
  })
})

describe('授权范围内的自主准备', () => {
  const read: Decide = async () => ({ kind: 'read', grant: 'g', source: 'official' })
  it('没有截止和事前提醒的长期目标也能先准备，再依据查到的内容联系', async () => {
    const { state, trace } = await replay(
      application(),
      at(2, 9),
      async (context) => {
        const [record] = context.readings
        if (!record) return read(context)
        if (context.contacts.length || !record.material)
          return { kind: 'quiet', reason: '没有新信息' }
        return { kind: 'contact', matters: [record.matterId], text: record.material }
      },
      sources,
    )
    expect(trace.map((step) => step.outcome)).toEqual([
      '模拟查证完成，带回材料',
      '模拟站内记录',
      '无待执行动作',
    ])
    expect(state.contacts[0]?.text).toBe(sources.get('official'))
    expect(state.readings).toHaveLength(1)
  })

  it('一次公开读取将出处带回同一个决策过程。不能继续读取或访问私人文件', async () => {
    const facts = application()
    const first = (await review(start(), facts, monday, read))!
    const loaded = settle(first.state, facts, monday, sources)
    const next = (await review(loaded.state, facts, monday, async ({ readings }) => {
      expect(readings).toEqual([
        {
          at: monday,
          grant: 'g',
          matterId: 'project',
          source: 'official',
          material: sources.get('official'),
        },
      ])
      return { kind: 'read', grant: 'g', source: 'faq' }
    }))!
    expect(next.result).toBe('读取预算耗尽')
    const denied = (await review(start(), facts, monday, async () => ({
      kind: 'read',
      grant: 'g',
      source: '私人文件',
    })))!
    expect(denied.state.pending).toBeNull()
    expect(loaded.state.contacts).toHaveLength(0)
    const failure = settle(first.state, facts, monday, new Map())
    expect(failure.result).toContain('失败')
    expect(failure.state.readings[0]?.material).toBeNull()
    expect((await review(failure.state, facts, monday, read))?.result).toBe('读取预算耗尽')
  })

  it('准备中途撤权或目标结束，恢复不读，后续也不能再读', async () => {
    const facts = application()
    const first = (await review(start(), facts, monday, read))!
    for (const change of ['撤权', '结束']) {
      const newer = structuredClone(facts)
      newer.version++
      if (change === '撤权') newer.grants = []
      else newer.matters[0]!.done = true
      const resumed = settle(first.state, newer, monday + 1, sources)
      expect(resumed.state.readings).toHaveLength(0)
      expect((await review(resumed.state, newer, monday + 1, read))!.state.pending).toBeNull()
      const alreadyRead = settle(first.state, facts, monday, sources)
      const next = await review(alreadyRead.state, newer, monday + 1, read)
      expect(next?.context.readings).toEqual([])
    }
  })
})
