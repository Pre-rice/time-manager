import { expect, it, vi } from 'vitest'
import { wake } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { initial, review, settle } from '../../src/agent-core/review'
import { advance, choose } from './conditions'
import { fresh, memory, monday } from './direct'
import { owner } from './mixedWeek'
import { ordinary } from './overview'
import { advancePreparation, choose as prepare, project, proof, readGuide } from './preparation'
import { mixed } from './priorities'
import { saved } from './recovery'
import { ids, threeCourses } from './reminderClarification'
import { at, period } from './week'

const first = at(1, 18, 25)
const last = at(4, 18, 25)
function plan(agreed: boolean) {
  const b = fresh()
  if (agreed)
    b.facts.startWarning = {
      original: '排不开提前说',
      timeZone: b.prefs.timeZone,
      onConflict: true,
    }
  else b.overview = ordinary().overview!
  b.facts.matters[0]!.remaining![0]!.stage = 'submission'
  b.facts.stoppedSubmissions = [{ matterId: 'report', chosenAt: monday }]
  return b
}

it.each([true, false])('停掉论文提交提醒后，按演示自己的时限提醒，明确约定 %s', async (agreed) => {
  const b = plan(agreed)
  const ask = vi.fn(choose)
  const s = memory(b)
  expect(await advance(s, owner, monday, last, ask)).toEqual([
    [last, expect.stringContaining('演示')],
  ])
  expect((await saved(s)).state.contacts[0]!.text).not.toMatch(/论文|应交|提交/)
  expect(ask).toHaveBeenCalledTimes(agreed ? 0 : 1)
})

it.each([true, false])(
  '同一个冲突里留下一项，不能把联合冲突算到它头上，明确约定 %s',
  async (agreed) => {
    const b = plan(agreed)
    b.facts.windows = [period(1)]
    const s = memory(b)
    expect(await advance(s, owner, monday, first)).toEqual([
      [first, expect.stringContaining('演示')],
    ])
    expect((await saved(s)).state.contacts[0]!.text).not.toMatch(/论文|冲突|排不下/)
  },
)

it.each(['停止', '今天暂停'] as const)(
  '本人选择%s后，回顾不借用时未知重提应交时间',
  async (decision) => {
    const s = await threeCourses()
    const form = (await inboxStatus(s, owner, monday)).reminders!
    expect(await changeReminders(s, owner, form, [{ matterId: ids[0]!, decision }], monday)).toBe(
      true,
    )
    const b = await saved(s)
    b.overview = ordinary().overview!
    b.facts.windows = []
    for (const m of b.facts.matters) m.remaining = null
    b.facts.version++
    const restarted = memory(b)
    const seen: string[] = []
    await wake(restarted, owner, monday, async (_, input) => {
      seen.push(input)
      return { picks: [1, 2], reason: '核对用时' }
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toContain('古建调研')
    expect((await saved(restarted)).state.contacts.map((c) => c.subjects[0]!.id)).toEqual(
      ids.slice(1),
    )
    expect(!!(await wake(restarted, owner, at(2, 0), choose))).toBe(decision === '今天暂停')
  },
)

it('提交提醒待澄清时不问进度。旧的主动建议在执行前也要复核', async () => {
  const { facts } = fresh()
  const state = initial(owner, monday)
  const proposed = await review(state, facts, monday, async () => ({
    kind: 'contact',
    matters: ['report'],
    text: '论文交了吗？',
  }))
  expect(proposed?.state.pending).toBeTruthy()
  facts.reminderQuestions = [{ matterId: 'report', turn: 'q', revision: 1, title: '期末论文' }]
  expect(settle(proposed!.state, facts, monday, new Map()).message).toBeUndefined()
})

it('停联不等于完成，不能把提交所需时间借给另一项邀请', async () => {
  const b = plan(false)
  b.facts.matters.pop()
  b.facts.windows = [period(1)]
  b.facts.matters.push({ id: 'album', title: '相册', due: null, done: false, remaining: null })
  b.facts.invitations = [
    {
      id: 'photos',
      matterId: 'album',
      original: '有空再约我',
      step: '挑选照片',
      minutes: 60,
      until: at(2, 0),
      timeZone: b.prefs.timeZone,
      when: 'free',
    },
  ]
  const ask = vi.fn(choose)
  const s = memory(b)
  expect(await advance(s, owner, monday, at(1, 19), ask)).toEqual([])
  expect(ask).not.toHaveBeenCalled()
})

it('停止一份作业的提醒，保留单独约好的进度询问和简报转达', async () => {
  const b = plan(true)
  b.facts.windows = [period(1)]
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: 'report',
      original: '今晚问我一次写完没',
      topic: 'finished',
      start: first,
      end: first + 30,
      stop: 'none',
    },
  ]
  const group = mixed()
  b.facts.watches = group.watches!
  b.facts.watches[0]!.rule.informational = 'conversationOrRoundup'
  b.facts.matters.push(group.matters.find((m) => m.id === b.facts.watches![0]!.matterId)!)
  b.facts.roundup = { start: first, end: first + 30 }
  const s = memory(b)
  const sent = await advance(s, owner, monday, first)
  expect(sent).toHaveLength(1)
  expect(sent[0]![1]).not.toMatch(/应交|提交入口/)
  expect((await saved(s)).state.contacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ checkIn: 'q' }),
      expect.objectContaining({ notice: expect.anything() }),
      expect.objectContaining({ startBy: at(1, 19, 30) }),
    ]),
  )
})

it('同一事项约好的公开资料查阅和转达不会被停催或排期去重吞掉', async () => {
  const b = project()
  const item = b.facts.matters[0]!
  item.submission = fresh().facts.matters[0]!.submission!
  item.due = item.submission.due
  b.facts.stoppedSubmissions = [{ matterId: item.id, chosenAt: monday }]
  b.state.contacts.push({
    at: monday - 30,
    text: '提醒开始',
    subjects: [{ id: item.id, due: item.due }],
    startBy: monday,
  })
  const s = memory(b)
  expect(await advancePreparation(s, owner, prepare, readGuide)).toEqual([
    [monday + 5, expect.stringContaining(proof)],
  ])
  expect((await saved(s)).state.readings).toHaveLength(2)
})

it('长期目标的邀请和资料转达分开履约，邀请仅限本人来聊也不影响另约的资料转达', async () => {
  const b = project()
  b.facts.invitations = [
    {
      id: 'apply',
      matterId: 'project',
      original: '聊到再说',
      step: '起草申请',
      minutes: 60,
      until: at(2, 0),
      timeZone: b.prefs.timeZone,
      when: 'conversation',
    },
  ]
  const s = memory(b)
  expect(await advancePreparation(s, owner, prepare, readGuide)).toEqual([
    [monday + 5, expect.stringContaining(proof)],
  ])
  const next = await saved(s)
  expect(next.state.contacts).toMatchObject([{ share: { grant: 'g' } }])
  expect(next.state.contacts[0]!.text).not.toContain('起草申请')
  expect(next.state.contacts[0]!.invitation).toBeUndefined()
  expect(next.facts.invitations).toEqual(b.facts.invitations)
  const forged = await review(initial(owner, monday), b.facts, monday, async () => ({
    kind: 'share',
    grant: 'g',
    matterId: 'project',
    text: '无需本人到场',
  }))
  expect(forged!.state.pending).toBeNull()
})
