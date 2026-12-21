import { expect, it, vi } from 'vitest'
import { confirmReminders, inboxStatus, takeOver } from '../../src/agent-core/handoff'
import { receive, wake, type Store } from '../../src/agent-core/durable'
import { work, workAt } from '../../src/agent-core/worker'
import { memory, monday, evening, message, accept } from './direct'
import { scene, stalled, stop, tape, request } from './independent'
import { twoCourses, saved, later } from './recovery'
import { say } from './openConversation'
import { owner, update } from './mixedWeek'
import { matterId } from '../../src/agent-core/evidence'
import { lab } from './campus'
import { feed, task, coverage } from './evidence'

const at = monday + 7
async function exhaust(store: Store) {
  let now = monday + 2
  for (let i = 0; i < 10; i++) {
    const next = workAt(await saved(store))
    if (next === null || next > at) return
    now = Math.max(next, now)
    await work(store, owner, now, async () => null)
  }
  throw Error('后台未收敛')
}

it('本人看见待恢复、独立办妥和查阅暂停，受阻后可准确叫停，重启和竞争不重问', async () => {
  const store = memory(scene())
  await stalled(store)
  await receive(store, tape, monday + 2, async () => request)
  const before = await inboxStatus(store, owner, monday + 2)
  expect(before).toMatchObject({
    pending: [
      {
        text: stop.text,
        recovery: { kind: 'scheduled', at: monday + 2 },
        choices: [],
        questions: [],
      },
    ],
    completed: [{ id: tape.id }],
    pausedReadings: ['冬令营'],
  })
  await exhaust(store)
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  const current = await inboxStatus(restarted, owner, at)
  const pending = current.pending[0]!
  expect(pending).toMatchObject({
    issue: expect.stringContaining('确认停止查阅「冬令营」'),
    recovery: { kind: 'blocked' },
    requestsLeft: 9,
    choices: [{ kind: 'stopReading', title: '冬令营' }],
  })
  const option = pending.choices[0]!
  for (const forged of [
    { owner: 'other' },
    { text: '换一句' },
    { confirmation: 'another' },
    { grant: 'another' },
    { id: tape.id },
  ]) {
    expect(await takeOver(restarted, owner, { ...option, ...forged }, at)).toBe(false)
  }
  const results = await Promise.all([
    takeOver(restarted, owner, option, at),
    takeOver(restarted, owner, option, at),
  ])
  expect(results.filter(Boolean)).toHaveLength(1)
  expect(await takeOver(restarted, owner, option, at + 1)).toBe(false)
  expect((await inboxStatus(restarted, owner, at)).pending).toEqual([])
  const ask = vi.fn(async () => null)
  expect(await receive(restarted, stop, at, ask)).toMatchObject({
    confirmedAt: at,
    reply: expect.stringContaining('已停止查阅'),
  })
  expect(ask).not.toHaveBeenCalled()
  await wake(restarted, owner, evening)
  const b = await saved(restarted)
  expect(b.preparations![0]).toMatchObject({ notify: false, step: { kind: 'end' } })
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['art', 'stop', 'tape'])
  expect(b.state.contacts.map((c) => c.checkIn)).toEqual(['art', 'tape'])
})

it('即使同时有两项课程提醒，明确只停止一项查阅不会停止另一份委托', async () => {
  const store = await twoCourses()
  await receive(store, stop, monday, async () => null)
  await exhaust(store)
  const choice = (await inboxStatus(store, owner, at)).pending[0]!.choices.find(
    (c) => c.kind === 'stopReading',
  )!
  expect(await takeOver(store, owner, choice, at)).toBe(true)
  const b = await saved(store)
  expect(b.preparations?.map((j) => j.step.kind)).toEqual(['read', 'end'])
  expect(b.inbox).toEqual([])
  expect(b.facts.stoppedSubmissions ?? []).toEqual([])
})

it('本人接手前同名委托已替换，旧选项和旧原话都不能停止新委托', async () => {
  const store = memory(scene())
  await stalled(store)
  await exhaust(store)
  const choice = (await inboxStatus(store, owner, at)).pending[0]!.choices[0]!
  const { revision, book } = await store.load(owner)
  book.preparations![0]!.confirmation = 'later'
  await store.save(owner, revision, book)
  expect(await takeOver(store, owner, choice, at)).toBe(false)
  expect((await inboxStatus(store, owner, at)).pending[0]?.choices).toEqual([])
  expect((await saved(store)).preparations![0]!.step.kind).toBe('read')
})

it('混合撤回不能只办停查就丢掉后一句。保留询问风险窗口与等待上文的交代', async () => {
  const store = memory(scene())
  await stalled(store, '冬令营不用查了，明晚那个也别问了。')
  await receive(store, tape, monday + 2, async () => request)
  await exhaust(store)
  expect((await inboxStatus(store, owner, at)).pending).toMatchObject([
    {
      choices: [],
      questions: [{ title: '社团海报', start: evening, end: evening + 90, expired: false }],
    },
    { id: 'tape', recovery: { kind: 'ordered' }, choices: [] },
  ])
  expect((await inboxStatus(store, owner, evening + 90)).pending[0]?.questions[0]?.expired).toBe(
    true,
  )
  expect((await inboxStatus(store, owner, evening + 90)).pending[0]?.issue).toContain(
    '社团海报」已错过询问时段',
  )
  expect(await wake(store, owner, evening + 90)).toBeUndefined()
})

async function outage() {
  const store = await twoCourses()
  await receive(store, say(later), monday, async () => null)
  await exhaust(store)
  const status = (await inboxStatus(store, owner, at)).pending[0]!
  expect(status.submissions.map((m) => m.matterId)).toEqual([matterId(task), matterId(lab)])
  const choice = status.choices.find(
    (c) => c.kind === 'keepReminder' && c.target.matterId === matterId(lab),
  )!
  expect(choice).toBeDefined()
  return { store, choice }
}
const stopPaper = { matterId: matterId(task), decision: '停止' } as const
const keepLab = { matterId: matterId(lab), decision: '照旧' } as const
const both = [stopPaper, keepLab]
async function blockedReminders() {
  const b = await saved(await twoCourses())
  b.preparations = []
  const store = memory(b)
  await receive(store, say(later), monday, async () => null)
  await exhaust(store)
  const p = (await inboxStatus(store, owner, at)).pending[0]!
  expect(p.remindersOnly?.targets).toHaveLength(2)
  return { store, form: p.remindersOnly!, choices: p.choices }
}
it('逐项确认必须与本账号整份原话和当前约定一致。竞争、重启和重发只生效一次', async () => {
  const { store, form } = await blockedReminders()
  for (const invalid of [[], [stopPaper], [stopPaper, stopPaper], [...both, keepLab]]) {
    expect(await confirmReminders(store, owner, form, invalid, at)).toBe(false)
  }
  for (const forged of [
    { owner: 'someone' },
    { text: '另一句' },
    { targets: form.targets.slice(1) },
  ]) {
    expect(await confirmReminders(store, owner, { ...form, ...forged }, both, at)).toBe(false)
  }
  expect((await saved(store)).facts.stoppedSubmissions ?? []).toEqual([])
  const race = () => confirmReminders(store, owner, form, both, at)
  expect((await Promise.all([race(), race()])).filter(Boolean)).toHaveLength(1)
  const next = await saved(store)
  expect(next.inbox).toEqual([])
  expect(next.facts.stoppedSubmissions).toEqual([{ matterId: matterId(task), turn: form.id }])
  const restarted = memory(JSON.parse(JSON.stringify(next)))
  expect(await confirmReminders(restarted, owner, form, both, at + 1)).toBe(false)
  const model = vi.fn(async () => null)
  const r = await receive(restarted, say(later), at + 1, model)
  expect(model).not.toHaveBeenCalled()
  expect(r.reply).toMatch(/期末论文.*已停止。\n.*实验报告.*不变/)
  expect(r).toMatchObject({ confirmedAt: at, alerts: both })
})
it('逐项确认不能冲掉单项接手或用旧选择越过后来收到的撤回', async () => {
  const { store, choices, form } = await blockedReminders()
  const keep = choices.find(
    (c) => c.kind === 'keepReminder' && c.target.matterId === keepLab.matterId,
  )!
  await takeOver(store, owner, keep, at)
  expect(await confirmReminders(store, owner, form, both, at)).toBe(false)
  const current = async () => (await inboxStatus(store, owner, at + 1)).pending[0]!.remindersOnly!
  const conflict = [stopPaper, { ...keepLab, decision: '停止' as const }]
  expect(await confirmReminders(store, owner, await current(), conflict, at + 1)).toBe(false)
  await receive(store, say('实验报告也不用提醒了。', 'second'), at + 1, async () => null)
  expect(await confirmReminders(store, owner, await current(), both, at + 1)).toBe(true)
  await feed(
    store,
    { ...update, courseId: lab.courseId, assignmentId: lab.assignmentId, checked: at + 2 },
    at + 2,
  )
  expect(await wake(store, owner, at + 2)).toBeUndefined()
  expect((await saved(store)).inbox.map((e) => e.turn.id)).toEqual(['second'])
})
it('另有查阅、询问一起受阻，或课程约定换版，不能把整句结清为提醒操作', async () => {
  const { store: reading } = await outage()
  expect((await inboxStatus(reading, owner, at)).pending[0]?.remindersOnly).toBeUndefined()
  const { store, form } = await blockedReminders()
  await feed(store, { ...coverage, courseId: lab.courseId, revision: 2, read: null }, at + 1)
  expect(await confirmReminders(store, owner, form, both, at + 1)).toBe(false)
  expect((await inboxStatus(store, owner, at + 1)).pending[0]?.remindersOnly).toBeUndefined()
  const b = await saved(await twoCourses())
  b.preparations = []
  b.facts.matters.push({ id: 'art', title: '社团海报', done: false, due: null, remaining: null })
  const withQuestion = memory(b)
  await receive(
    withQuestion,
    { ...message, focus: 'art', text: '明晚问我海报做好了吗。' },
    monday,
    async () => accept,
  )
  await receive(withQuestion, say('那个也别问了。'), monday + 1, async () => null)
  await exhaust(withQuestion)
  const p = (await inboxStatus(withQuestion, owner, at)).pending[0]!
  expect(p.questions).toHaveLength(1)
  expect(p.remindersOnly).toBeUndefined()
})
it('整句持续失败，本人只确认实验报告照常提醒。两门课同时改期，只提醒一次实验报告，论文仍待处理', async () => {
  const { store, choice } = await outage()
  expect(await takeOver(store, owner, choice, at)).toBe(true)
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  const now = at + 3
  for (const { courseId, assignmentId } of [task, lab])
    await feed(restarted, { ...update, courseId, assignmentId, checked: now }, now)
  const pending = (await inboxStatus(restarted, owner, now)).pending[0]!
  expect(pending.submissions).toMatchObject([{ matterId: matterId(task), due: update.due }])
  expect(pending.issue).toContain('期末论文')
  expect(pending.issue).not.toContain('实验报告')
  expect(pending.choices).toHaveLength(1)
  const sent = await wake(restarted, owner, now)
  expect(sent).toContain('实验报告')
  expect(sent).not.toContain('期末论文')
  expect(await wake(restarted, owner, now + 1)).toBeUndefined()
  const b = await saved(restarted)
  expect(b.inbox[0]?.alerts).toMatchObject([{ confirmedAt: at, matterId: matterId(lab) }])
  expect(b.receipts).toEqual([])
  expect(b.state.contacts).toHaveLength(1)
})
it.each(['另一条撤回', '课程约定换版'])('只确认一句不会越过%s', async (change) => {
  const { store, choice } = await outage()
  await takeOver(store, owner, choice, at)
  if (change === '另一条撤回')
    await receive(store, say('实验报告别催了。', 'new'), at + 1, async () => null)
  else await feed(store, { ...coverage, courseId: lab.courseId, read: null, revision: 2 }, at + 1)
  await feed(
    store,
    { ...update, courseId: lab.courseId, assignmentId: lab.assignmentId, checked: at + 2 },
    at + 2,
  )
  expect(await wake(store, owner, at + 2)).toBeUndefined()
})
