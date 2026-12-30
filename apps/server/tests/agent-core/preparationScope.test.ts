import { expect, it, vi } from 'vitest'
import {
  receiveLegacy as receive,
  receiveByScope,
  receiveTogether,
  wake,
  wakeAt,
  type Book,
  type Store,
} from '../../src/agent-core/durable'
import { inboxStatus } from '../../src/agent-core/handoff'
import { project, choose } from './conditions'
import { memory, monday, evening } from './direct'
import { stop } from './independent'
import { owner, update } from './mixedWeek'
import { feed, task } from './evidence'
import { lab } from './campus'
import { pair, say } from './openConversation'
import { advancePreparation, cameraChoice, release, releaseInfo, reservation } from './preparation'
import { saved, twoCourses } from './recovery'
import { at } from './week'

const invalid = async () => null
const restart = async (s: Store) => memory(JSON.parse(JSON.stringify(await saved(s))))
const both = '冬令营不用再查了，短片拍摄也别查了。'

it.each([receiveByScope, receiveTogether])('同一句停查只核对委托 %s', async (accept) => {
  for (const withReminders of [false, true]) {
    const s = withReminders ? await twoCourses() : memory(pair())
    const ask = vi.fn(async (_system: string, input: string) => {
      const data = JSON.parse(input)
      expect(data.在办委托).toHaveLength(2)
      return {
        items: [
          { id: 1, change: '没有改变', quote: stop.text },
          { id: 2, change: '停止准备', quote: '冬令营不用再查了', name: '冬令营' },
        ],
      }
    })
    const result = await accept(s, stop, monday, ask)
    expect(result.outcome.kind).toBe('none')
    expect((await saved(s)).preparations?.map((j) => j.step.kind)).toEqual(['read', 'end'])
    expect(result.reply).not.toContain('？')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(result.requests).toBe(1)
  }
})

it.each(['冬令营不用再查了，期末论文别提醒了。', '冬令营不用再查提交了。', '冬令营不用再查了？'])(
  '整句另有含义时仍核对提醒 %s',
  async (text) => {
    const s = await twoCourses()
    const ask = vi.fn(async (_system: string, input: string) =>
      JSON.parse(input).约定 ? { parts: [{ quote: text, voice: '其他交代' }] } : null,
    )
    await receiveByScope(s, say(text), monday, ask)
    expect(ask).toHaveBeenCalledTimes(2)
    const status = await inboxStatus(s, owner, monday)
    expect(status.pending[0]!.submissions).toHaveLength(2)
    expect(status.pausedReadings).toEqual(['短片拍摄', '冬令营'])
  },
)

it('停查的判断中断，两个无关改期仍按时合并送达，换了确认则不沿用', async () => {
  const s = await twoCourses()
  await receiveByScope(s, stop, monday, invalid)
  const b = await saved(s)
  for (const changed of [false, true]) {
    const book = structuredClone(b)
    if (changed) book.preparations![1]!.confirmation = 'another'
    const store = memory(book)
    const now = monday + 10
    for (const { courseId, assignmentId } of [task, lab])
      await feed(store, { ...update, courseId, assignmentId, checked: now }, now)
    const status = await inboxStatus(store, owner, now)
    const message = await wake(store, owner, now)
    expect(status.pending[0]!.submissions).toHaveLength(changed ? 2 : 0)
    if (changed) expect(message).toBeUndefined()
    else {
      expect(message).toContain('期末论文')
      expect(message).toContain('实验报告')
      expect(message).toContain('12-15 18:00')
    }
    expect((await saved(store)).state.contacts).toHaveLength(changed ? 0 : 2)
    expect(await wake(store, owner, now + 1)).toBeUndefined()
  }
})

async function together() {
  const book = pair()
  const { facts } = await project(owner)
  book.facts.matters.push(...facts.matters)
  book.facts.invitations = facts.invitations!
  book.facts.windows = facts.windows
  return book
}

it.each(['camp', 'project'])('本人指定首个空档时，仍要检查邀请所等的前置事项 %s', async (id) => {
  const book = await together()
  const goal = book.facts.invitations![0]!
  const required = book.facts.matters.find((m) => m.id === id)!
  required.due = evening - 1
  required.remaining = []
  book.facts.timings = [
    {
      turn: 'after',
      goal: goal.matterId,
      invitation: goal.id,
      range: 'once',
      original: '等' + required.title + '截止后第一个空档叫我做毕业短片。',
      firstQuote: '第一个空档',
      wait: { event: 'deadline', matterId: id },
    },
  ]
  const s = memory(book)
  await receiveByScope(s, stop, monday, invalid)
  const messages = await advancePreparation(s, owner, cameraChoice, releaseInfo, evening)
  const invites = messages.filter(([, text]) => text.includes('毕业短片'))
  expect(invites.map(([time]) => time)).toEqual(id === 'camp' ? [] : [evening])
})

it.each([receive, receiveByScope])('整句未办结时对照实际查阅、转达和空档邀请 %#', async (enter) => {
  const store = memory(await together())
  const ask = vi.fn(invalid)
  const result = await enter(store, stop, monday, ask)
  expect(result.outcome.kind).toBe('invalid')
  expect(ask).toHaveBeenCalledTimes(1)
  const s = await restart(store)
  const status = await inboxStatus(s, owner, monday)
  const read = vi.fn(releaseInfo)
  const invite = vi.fn(choose)
  const messages = await advancePreparation(
    s,
    owner,
    (system, input) => (system.includes('候选邀请') ? invite() : cameraChoice(system, input)),
    read,
    at(5, 0),
  )
  const b = await saved(s)
  expect(b.inbox.map((e) => e.turn.id)).toEqual([stop.id])
  expect(b.receipts).toEqual([])
  expect(b.preparations![1]!.step.kind).toBe('read')
  if (enter === receive) {
    expect(status.pausedReadings).toEqual(['短片拍摄', '冬令营'])
    expect(read).not.toHaveBeenCalled()
    expect(invite).not.toHaveBeenCalled()
    expect(messages).toEqual([])
    return
  }
  expect(read.mock.calls.map(([q]) => q.matterId)).toEqual(['project'])
  expect(invite).toHaveBeenCalledTimes(1)
  expect(status.pausedReadings).toEqual(['冬令营'])
  expect(result.reply).toContain('冬令营')
  expect(result.reply).not.toContain('短片拍摄')
  expect(messages).toEqual([
    [release + 2, expect.stringContaining(reservation)],
    [evening, expect.stringContaining('选出片头的三个镜头')],
  ])
  expect(b.state.contacts).toHaveLength(2)
})

it.each([
  both,
  '那个也别查了。',
  '冬令营不用再查了，另外那个也算了。',
  '相机别查了。',
  '冬令营不用再查了？',
])('不能只看第一处标题就放行 %s', async (text) => {
  const s = memory(await together())
  await receiveByScope(s, say(text), monday, invalid)
  const read = vi.fn(releaseInfo)
  const ask = vi.fn(choose)
  expect(await advancePreparation(s, owner, ask, read)).toEqual([])
  expect(read).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
  expect((await saved(s)).inbox).toHaveLength(1)
})

it.each([true, false])(
  '查阅中收下另一句，只有无关时保留已花掉一次额度的结果，相关=%s',
  async (related) => {
    const s = memory(pair())
    const read = vi.fn(async (q: Parameters<typeof releaseInfo>[0]) => {
      await receiveByScope(s, related ? say('短片拍摄别查了。') : stop, release, invalid)
      return releaseInfo(q)
    })
    await wake(s, owner, release, cameraChoice, () => release, undefined, read)
    const b = await saved(s)
    expect(read).toHaveBeenCalledTimes(1)
    expect(b.state.readings).toHaveLength(1)
    expect(b.preparations![0]!.evidence).toHaveLength(related ? 0 : 2)
    if (related) return
    const messages = await advancePreparation(await restart(s), owner, cameraChoice, read)
    expect(messages).toEqual([[release + 2, expect.stringContaining(reservation)]])
    expect(read).toHaveBeenCalledTimes(1)
  },
)

it('已查完、待转达时又收到撤回，两条在途原话一起生效', async () => {
  const s = memory(pair())
  await receiveByScope(s, stop, monday, invalid)
  const read = vi.fn(releaseInfo)
  expect(await advancePreparation(s, owner, cameraChoice, read, release + 1)).toEqual([])
  expect((await saved(s)).preparations![0]!.step.kind).toBe('share')
  await receiveByScope(s, say('短片拍摄别查了。'), release + 2, invalid)
  expect(wakeAt(await saved(s))).toBeNull()
  expect((await inboxStatus(s, owner, release + 2)).pausedReadings).toEqual(['短片拍摄', '冬令营'])
  expect(await advancePreparation(await restart(s), owner, cameraChoice, read)).toEqual([])
  expect(read).toHaveBeenCalledTimes(1)
})

it('同名消失、换确认、旧存档和原交代中另有所指，都不能推断另一份委托安全', async () => {
  const b = pair()
  const s = memory(b)
  await receiveByScope(s, stop, monday, invalid)
  const current = await saved(s)
  const edit = (f: (b: Book) => void) => {
    const v = structuredClone(current)
    f(v)
    expect(wakeAt(v)).toBeNull()
  }
  edit((v) => {
    v.preparations![1]!.confirmation = 'new'
  })
  edit((v) => {
    v.preparations![0]!.confirmation = 'new'
  })
  edit((v) => {
    delete v.inbox[0]!.preparations
  })
  edit((v) => {
    delete v.inbox[0]!.readingOnly
  })
  edit((v) => {
    v.inbox[0]!.turn.owner = 'other'
  })
  edit((v) => {
    v.inbox[0]!.turn.focus = 'project'
  })
  edit((v) => {
    v.preparations![0]!.hold = 'wait'
  })
  edit((v) => {
    v.facts.grants[0]!.until = release
  })
  edit((v) => {
    v.facts.matters[0]!.title = '冬令营'
  })
  edit((v) => {
    v.preparations![0]!.mandate!.push('只查冬令营期间借用的要求。')
  })
  b.facts.matters[0]!.title = '冬令营'
  const ambiguous = memory(b)
  await receiveByScope(ambiguous, stop, monday, invalid)
  const later = await saved(ambiguous)
  later.facts.matters[0]!.title = '短片拍摄'
  expect(wakeAt(later)).toBeNull()
})

it('同一会话已用冬令营指代另一个目标，不能自行排除它', async () => {
  const book = await together()
  book.facts.invitations![0]!.names = [{ conversation: 'main', name: '冬令营', turn: 'old' }]
  const s = memory(book)
  await receiveByScope(s, stop, monday, invalid)
  const read = vi.fn(releaseInfo)
  const ask = vi.fn(choose)
  expect(await advancePreparation(s, owner, ask, read)).toEqual([])
  expect(read).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
})
