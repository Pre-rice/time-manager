import { expect, it, vi } from 'vitest'
import { confirmReminders, inboxStatus, inboxSummary, takeOver } from '../../src/agent-core/handoff'
import {
  receiveLegacy as receive,
  receiveByScope,
  wake,
  type Store,
} from '../../src/agent-core/durable'
import { work, workAt } from '../../src/agent-core/worker'
import { memory, monday, evening, message, accept } from './direct'
import { scene, stalled, stop, tape, request } from './independent'
import { twoCourses, saved, later } from './recovery'
import { say } from './openConversation'
import { owner, update } from './mixedWeek'
import { matterId } from '../../src/agent-core/evidence'
import { lab } from './campus'
import { feed, task, coverage, sample, assessment } from './evidence'
import { dayInputs } from './acceptance'

const at = monday + 7
it.each([
  [dayInputs.pause, true],
  ['计算机网络 · 实验报告照旧，期末论文不用再提醒我提交了。', true],
  ['实验报告照常提醒，期末论文不用提醒，实验报告也别提醒。', false],
  ['实验报告照常提醒，计算机网络 · 实验报告不用提醒。', false],
  ['期末论文不用提醒，实验报告照常提醒？', false],
  ['期末论文不用提醒实验报告照常提醒。', false],
  ['“实验报告照常提醒”，期末论文不用提醒。', false],
  ['期末论文不用提醒，实验报告照常提醒，那个也算了。', false],
  ['期末论文不用提醒，报告照常提醒。', false],
] as const)('无人接手时，只有整句可核对且明确维持的旧约定才继续 %s', async (text, keep) => {
  const store = await twoCourses()
  await receive(store, say(text), monday, async () => null)
  await exhaust(store)
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  for (const { courseId, assignmentId } of [task, lab])
    await feed(restarted, { ...update, courseId, assignmentId, checked: at + 1 }, at + 1)
  const result = await wake(restarted, owner, at + 1)
  expect(result).toEqual(keep ? expect.stringContaining('实验报告') : undefined)
  expect(result ?? '').not.toContain('期末论文')
  expect(await wake(restarted, owner, at + 2)).toBeUndefined()
  const b = await saved(restarted)
  expect(b.inbox).toHaveLength(1)
  expect(b.facts.stoppedSubmissions ?? []).toEqual([])
  expect(b.state.readings).toEqual([])
  expect(b.receipts).toEqual([])
})

it.each(['同名', '换版', '新撤回', '前文未明', '旧存档'] as const)(
  '原话里的维持不能绕过%s',
  async (change) => {
    const store = await twoCourses()
    const fail = async () => null
    if (change === '前文未明') await receive(store, say('这个也别再发了。', 'old'), monday, fail)
    await receive(store, say(dayInputs.pause), monday, fail)
    await exhaust(store)
    if (change === '同名') await feed(store, { ...lab, assignmentId: 'other' }, at)
    if (change === '换版')
      await feed(store, { ...coverage, courseId: lab.courseId, revision: 2, read: null }, at)
    if (change === '新撤回') await receive(store, say('第二个也取消吧。', 'new'), at, fail)
    const b = await saved(store)
    if (change === '旧存档') delete b.inbox[0]!.unchanged
    const restarted = memory(JSON.parse(JSON.stringify(b)))
    await feed(
      restarted,
      { ...update, courseId: lab.courseId, assignmentId: lab.assignmentId, checked: at + 1 },
      at + 1,
    )
    expect(await wake(restarted, owner, at + 1)).toBeUndefined()
  },
)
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
it('本人先确认论文，另一项已重申的约定仍可按时履行', async () => {
  const store = await twoCourses()
  await receive(store, say('期末论文照旧，实验报告照常提醒。'), monday, async () => null)
  await exhaust(store)
  const before = (await inboxStatus(store, owner, at)).pending[0]!
  const paper = before.choices.find(
    (c) => c.kind === 'keepReminder' && c.target.matterId === stopPaper.matterId,
  )!
  expect(await takeOver(store, owner, paper, at)).toBe(true)
  const after = (await inboxStatus(store, owner, at)).pending[0]!
  expect(after.unchanged).toMatchObject([{ matterId: keepLab.matterId, quote: '实验报告照常提醒' }])
  await feed(
    store,
    { ...update, courseId: lab.courseId, assignmentId: lab.assignmentId, checked: at + 1 },
    at + 1,
  )
  expect(await wake(store, owner, at + 1)).toContain('实验报告')
})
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
it('判断服务中断后本人能看清提交依据和变化，不将回看计作主动联系', async () => {
  const store = await twoCourses()
  await receiveByScope(store, say(later), monday, async () => null)
  await exhaust(store)
  const event = { ...update, checked: at, lock: update.due - 120 }
  await feed(store, event, at)
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  const read = async (now: number) => (await inboxStatus(restarted, owner, now)).pending[0]!
  const before = await saved(restarted)
  const status = await read(at)
  expect(status.submissions[0]).toMatchObject({
    due: event.lock,
    deadline: '入口关闭',
    evidence: {
      source: 'eLearning',
      checked: at,
      unavailable: false,
      due: event.due,
      lock: event.lock,
      previous: { due: sample.due, lock: sample.lock },
      assessment: assessment.at,
    },
  })
  expect(status.issue).toContain('当前入口关闭时间为 2026-12-15 16:00')
  expect(status.issue).toContain('应交时间为 2026-12-15 18:00')
  expect(status.issue).toContain('原定入口关闭时间为 2026-12-19 18:00')
  expect(status.issue).toContain('原定应交时间为 2026-12-17 18:00')
  expect(status.issue).toContain('教务考核时间为 2026-12-18 18:00')
  expect(status.issue).toContain('2026-12-14 15:07')
  expect(await saved(restarted)).toEqual(before)
  expect(await wake(restarted, owner, at)).toBeUndefined()
  expect((await saved(restarted)).state.contacts).toEqual([])

  await feed(restarted, { ...task, revision: 3 }, at + 1)
  const stale = await read(at + 1)
  expect(stale.submissions[0]?.evidence).toMatchObject({ unavailable: true, checked: at })
  expect(stale.issue).toContain('暂时无法查新')
  expect(stale.issue).not.toContain('当前入口关闭')
  expect(stale.issue).not.toContain('原定入口关闭')
  const summary = await inboxSummary(restarted, owner, at + 1)
  expect(summary.items[0]).toMatchObject({ stale: true, changed: false, deadline: '入口关闭' })
  expect(summary.text).toContain('未能查新，2026-12-15 16:00 入口关闭')
  await feed(restarted, { ...event, checked: at + 2, revision: 3, lock: null }, at + 2)
  const next = await read(at + 2)
  expect(next.issue).toContain('当前应交时间为 2026-12-15 18:00')
  expect(next.issue).toContain('未列入口关闭时间')
  expect(next.issue).toContain('原定入口关闭时间为 2026-12-15 16:00')
  expect(next.issue).not.toContain('原定应交时间')
  expect(next.requestsLeft).toBe(status.requestsLeft)
})

it.each(['应交', '入口关闭'])(
  '跨天受阻后仍能看到已过的%s时间，不补发、不复用旧操作',
  async (kind) => {
    const { store } = await blockedReminders()
    const limit = update.due
    const event = kind === '应交' ? update : { ...update, due: limit + 120, lock: limit }
    await feed(store, event, event.checked)
    const status = async (s: Store, now: number) => (await inboxStatus(s, owner, now)).pending[0]!
    const before = await status(store, limit - 1)
    expect(before.issue).toContain('当前' + kind + '时间为')
    const keep = before.choices.find(
      (c) => c.kind === 'keepReminder' && c.target.matterId === stopPaper.matterId,
    )!
    expect(keep).toBeDefined()
    const first = await inboxStatus(store, owner, limit - 1)
    expect(first.blockedReminders.find((r) => r.matterId === stopPaper.matterId)?.single).toEqual(
      keep,
    )
    expect(first.summary.items[0]).toMatchObject({ deadline: kind, due: limit, canKeep: true })
    const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
    const after = await status(restarted, limit)
    expect(after.issue).toContain('期末论文」已过记录中的' + kind + '时间')
    const missed = await inboxSummary(restarted, owner, limit)
    expect(missed.items.at(-1)).toMatchObject({
      matterId: stopPaper.matterId,
      expired: true,
      dueNow: false,
      canKeep: false,
      canChange: false,
    })
    expect(missed.text).toContain(kind + '，已过期，不补发')
    expect(after.submissions).toMatchObject([{ expired: true, due: limit }, { expired: false }])
    expect(after.requestsLeft).toBe(before.requestsLeft)
    expect(after.choices).toMatchObject([
      { kind: 'keepReminder', target: { matterId: keepLab.matterId } },
    ])
    expect(await takeOver(restarted, owner, keep, limit)).toBe(false)
    expect(await confirmReminders(restarted, owner, before.remindersOnly!, both, limit)).toBe(false)
    expect(await wake(restarted, owner, limit)).toBeUndefined()
    expect((await saved(restarted)).state.contacts).toEqual([])
    await feed(
      restarted,
      { ...event, revision: 3, checked: limit + 1, due: limit + 240, lock: limit + 360 },
      limit + 1,
    )
    const reopened = await status(restarted, limit + 1)
    expect(reopened.submissions[0]).toMatchObject({ expired: false, due: limit + 240 })
    expect(reopened.issue).not.toContain('已过')
    const latest = await inboxSummary(restarted, owner, limit + 1)
    expect(latest.items[0]).toMatchObject({
      matterId: stopPaper.matterId,
      due: limit + 240,
      expired: false,
      canKeep: true,
    })
    expect(latest.text).not.toContain('已过期')
    expect(await takeOver(restarted, owner, keep, limit + 1)).toBe(false)
    expect(await wake(restarted, owner, limit + 1)).toBeUndefined()
  },
)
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
