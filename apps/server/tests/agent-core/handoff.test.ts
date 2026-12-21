import { expect, it, vi } from 'vitest'
import { inboxStatus, takeOver } from '../../src/agent-core/handoff'
import { receive, wake, type Store } from '../../src/agent-core/durable'
import { work, workAt } from '../../src/agent-core/worker'
import { memory, monday, evening } from './direct'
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
it('整句持续失败，本人只确认实验报告照常提醒。两门课同时改期，只提醒一次实验报告，论文仍待处理', async () => {
  const { store, choice } = await outage()
  expect(await takeOver(store, owner, choice, at)).toBe(true)
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  const now = at + 3
  for (const { courseId, assignmentId } of [task, lab])
    await feed(restarted, { ...update, courseId, assignmentId, checked: now }, now)
  const pending = (await inboxStatus(restarted, owner, now)).pending[0]!
  expect(pending.submissions).toMatchObject([{ matterId: matterId(task), due: update.due }])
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
