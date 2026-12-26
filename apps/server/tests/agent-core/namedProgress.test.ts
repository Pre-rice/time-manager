import { expect, it, vi } from 'vitest'
import { receiveByResponsibility as send, resume } from '../../src/agent-core/durable'
import { inboxStatus } from '../../src/agent-core/handoff'
import { memory, monday } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { delivered, ids, progress, threeCourses } from './reminderClarification'

const report = async () => ({
  scope: 'current',
  date: false,
  follow: { kind: 'report', status: 'submitted' },
})
const retract = async () => ({
  scope: 'current',
  date: false,
  follow: { kind: 'retract', restore: false },
})
const correction = '建筑史 · 古建调研我还没交。'
const failed = async () => null

it.each([progress, '建筑史 · 古建调研写完了，还没提交。'])(
  '断服时核对明确点名的进度，重启后核对实际改期 %s',
  async (text) => {
    const s = await threeCourses()
    await send(s, say(text), monday, failed)
    const b = await saved(s)
    expect(b.inbox[0]!.replyScope).toMatchObject({ named: 'report' })
    const restored = memory(JSON.parse(JSON.stringify(b)))
    const sent = text === progress ? [2, 3] : [1, 2, 3]
    expect(await delivered(restored)).toMatchObject({ sent, pending: 1, onTime: true })
  },
)

it.each(['原样', '恢复询问', '误读为已交', '新询问'] as const)(
  '紧邻更正只许撤回原本那条已交记录 %s',
  async (mode) => {
    const s = await threeCourses()
    await send(s, say(progress), monday, report)
    await send(s, say(correction, 'correction'), monday + 1, failed)
    const b = await saved(s)
    expect(b.inbox[0]!.replyScope).toMatchObject({ named: 'retract' })
    const store = memory(JSON.parse(JSON.stringify(b)))
    const status = await inboxStatus(store, owner, monday + 1)
    expect(status.pending[0]!.submissions.map((t) => t.matterId)).toEqual([ids[0]])
    const ask = vi.fn(async () => {
      if (mode === '原样') return retract()
      if (mode === '误读为已交') return report()
      const follow =
        mode === '恢复询问'
          ? { kind: 'retract', restore: true }
          : { kind: 'ask', timeQuote: null, topic: 'submitted', stop: 'none' }
      return { scope: 'current', date: false, follow }
    })
    const r = await resume(store, owner, monday + 1, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(r?.outcome.kind).toBe(mode === '原样' ? 'retract' : 'clarify')
    const after = await saved(store)
    expect(after.facts.checkIns ?? []).toEqual([])
    expect(after.facts.reminderQuestions ?? []).toEqual([])
    expect(after.facts.progress?.map((p) => p.turn)).toEqual(mode === '原样' ? [] : ['change'])
  },
)

it.each([
  progress + '以后别提醒了。',
  '室友说' + progress,
  progress.replace('。', '？'),
  '古建调研我交了。',
  '生态学 · 观鸟记录我交了。',
  correction,
])('夹带撤回、非自报、重名或无前文的更正仍须核对原话 %s', async (text) => {
  const s = await threeCourses()
  const ask = vi.fn(async (_: string, input: string) => {
    expect(JSON.parse(input).约定).toHaveLength(3)
    return null
  })
  await send(s, say(text), monday, ask)
  expect(ask).toHaveBeenCalledOnce()
  expect((await saved(s)).inbox[0]!.replyScope).toBeUndefined()
  expect(await delivered(s)).toMatchObject({ sent: [], pending: 1 })
})

it.each(['换会话', '换回执', '改原话', '换对象'])(
  '恢复核对进度时不能换掉依据 %s',
  async (change) => {
    const s = await threeCourses()
    await send(s, say(progress), monday, report)
    await send(s, say(correction, 'correction'), monday + 1, failed)
    const b = await saved(s)
    const pending = b.inbox[0]!
    if (change === '换会话') pending.turn.conversation = 'other'
    if (change === '换回执') b.receipts[0]!.turn.id = 'other'
    if (change === '改原话') pending.turn.text += '以后再提醒我。'
    if (change === '换对象') pending.progressAtArrival!.item.id = ids[1]!
    const store = memory(b)
    const ask = vi.fn(retract)
    const receipt = await resume(store, owner, monday + 1, ask)
    expect(ask).not.toHaveBeenCalled()
    expect(receipt?.outcome.kind).toBe('invalid')
    expect((await saved(store)).facts.progress?.map((p) => p.turn)).toEqual(['change'])
  },
)
