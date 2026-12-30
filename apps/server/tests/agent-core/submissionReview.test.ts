import { expect, it } from 'vitest'
import {
  wake,
  receiveLegacy as receive,
  receiveByResponsibility,
} from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { changeReminders, inboxStatus, reviewSubmissions } from '../../src/agent-core/handoff'
import { scan } from './schoolList'
import { assessment, blank, coverage, feed, sample, task } from './evidence'
import { memory, monday } from './direct'
import { at } from './week'
import { courseStore } from './restored'
import { feedbackModel } from './responsibilityCases'
import { say } from './openConversation'

const owner = 'student'
const now = monday + 6

async function awaitingChoice() {
  const { store, courses } = await courseStore()
  const text = '观鸟记录的提醒帮我躲过了一次迟交。'
  await receiveByResponsibility(store, say(text), monday, feedbackModel(text, '帮我躲过', true))
  for (const { courseId, assignmentId } of courses)
    await feed(
      store,
      {
        ...sample,
        courseId,
        assignmentId,
        revision: 2,
        checked: now,
        due: at(2, 18),
        lock: at(2, 16),
      },
      now,
    )
  const sent = await wake(store, owner, now)
  expect(sent).toContain('古建调研')
  expect(sent).not.toContain('观鸟记录')
  const { book } = await store.load(owner)
  expect(book.inbox).toEqual([])
  return { store: memory(JSON.parse(JSON.stringify(book))), item: courses[1]! }
}

it.each(['继续', '停止'] as const)(
  '对话已结束但提醒待定，重启后主动查作业能看到提前关门，只有本人选%s才改变约定',
  async (decision) => {
    const { store, item } = await awaitingChoice()
    const before = await store.load(owner)
    const view = await reviewSubmissions(store, owner, now)
    expect(view.today).toEqual([])
    expect(view.deliveryGaps).toEqual([])
    expect(view.text).toContain('观鸟记录')
    expect(view.text).not.toMatch(/古建调研|帮我躲过|接收端/)
    expect(view.text).toContain('待你确认')
    expect(view.text).toContain('eLearning')
    expect(view.text).toContain('12-15 16:00')
    expect(view.text).toContain('12-15 18:00')
    expect(view.text).toContain('12-17 18:00')
    expect(view.text).toContain('12-19 18:00')
    expect(view.heldReminders).toMatchObject([{ matterId: matterId(item), hold: '待澄清' }])
    expect(await store.load(owner)).toEqual(before)
    const { reminders } = await inboxStatus(store, owner, now)
    expect(
      await changeReminders(
        store,
        owner,
        reminders!,
        [{ matterId: matterId(item), decision }],
        now,
      ),
    ).toBe(true)
    expect((await reviewSubmissions(store, owner, now)).heldReminders).toEqual([])
    const sent = await wake(store, owner, now)
    if (decision === '继续') expect(sent).toContain('观鸟记录')
    else expect(sent).toBeUndefined()
    expect(await wake(store, owner, now + 1)).toBeUndefined()
  },
)

it('两门课提前关门，整点回看仍看得见两处时间，原改期和暂缓都不再触发联系', async () => {
  const { store } = await awaitingChoice()
  const lock = at(2, 16)
  const before = await store.load(owner)
  expect((await reviewSubmissions(store, owner, lock - 1)).today).toHaveLength(2)
  const view = await reviewSubmissions(store, owner, lock)
  expect(view.today).toEqual([])
  expect(view.betweenDeadlines).toHaveLength(2)
  expect(view.text.match(/入口关闭时间 2026-12-15 16:00 已到/g)).toHaveLength(2)
  expect(view.text.match(/应交时间为 2026-12-15 18:00/g)).toHaveLength(2)
  expect(view.text).toContain('核对入口')
  expect(view.text).not.toMatch(/待你确认|还剩|补交|原定|要求有变/)
  expect(view.heldReminders).toEqual([])
  expect(view.deliveryGaps).toEqual([])
  expect(await reviewSubmissions(store, owner, lock + 119)).toEqual(view)
  expect((await reviewSubmissions(store, owner, lock + 120)).betweenDeadlines).toEqual([])
  expect(await store.load(owner)).toEqual(before)
  expect(await wake(store, owner, lock)).toBeUndefined()
})

it('跨日回看先列今天仍来得及的，再按另一时刻排序，不能把晚关门当作宽限期', async () => {
  const s = memory(blank())
  const t = at(3, 9)
  for (const [id, due, lock] of [
    ['1', at(1, 22), at(3, 15)],
    ['2', at(2, 22), at(3, 12)],
    ['3', at(3, 18), at(3, 18)],
  ] as const) {
    await feed(s, { ...task, exam: undefined, assignmentId: id, title: '练习' + id })
    await feed(s, { ...sample, assignmentId: id, due, lock })
  }
  const view = await reviewSubmissions(s, owner, t)
  expect(view.today).toMatchObject([{ due: at(3, 18) }])
  expect(view.betweenDeadlines.map((r) => r.evidence.lock)).toEqual([at(3, 12), at(3, 15)])
  expect(view.text.match(/练习\d/g)).toEqual(['练习3', '练习2', '练习1'])
  expect(view.text).toContain('应交时间 2026-12-15 22:00 已到')
  expect(view.text).toContain('入口关闭时间为 2026-12-16 12:00')
  expect(view.text).toContain('核对课程要求')
  expect(view.text).not.toMatch(/还能|可以补交|已迟交|还剩/)
  expect((await reviewSubmissions(s, owner, at(3, 18))).betweenDeadlines).toEqual([])
})

it('缺时刻不借用教务日期，查新失败时保留上次记录，核实已交后收起', async () => {
  const s = memory(blank())
  await feed(s, task)
  await feed(s, assessment)
  const t = sample.due
  await feed(s, { ...sample, lock: null })
  expect((await reviewSubmissions(s, owner, t)).betweenDeadlines).toEqual([])
  await feed(s, { ...sample, due: null, lock: t, revision: 2, checked: t }, t)
  expect((await reviewSubmissions(s, owner, t)).betweenDeadlines).toEqual([])
  await feed(s, { ...sample, revision: 3, checked: t + 1 }, t + 1)
  await feed(s, { ...task, revision: 4 }, t + 2)
  const view = await reviewSubmissions(s, owner, t + 2)
  expect(view.betweenDeadlines).toMatchObject([{ platform: '未核实' }])
  expect(view.text).toContain('上次记录')
  expect(view.text).toContain('12-17 18:01')
  expect(view.text).toContain('12-19 18:00')
  expect(view.text).not.toMatch(/12-18|未提交/)
  await feed(s, { ...sample, submitted: true, revision: 4, checked: t + 3 }, t + 3)
  expect((await reviewSubmissions(s, owner, t + 3)).betweenDeadlines).toEqual([])
})

it.each(['已交', '过期', '换约', '查新失败'])(
  '%s后不再把先前改期当成待决定的新警示',
  async (mode) => {
    const { store, item } = await awaitingChoice()
    const { courseId, assignmentId } = item
    const t = mode === '过期' ? at(2, 16) : now + 1
    if (mode === '换约') await feed(store, { ...coverage, courseId, revision: 2, read: null }, t)
    if (mode === '查新失败') await feed(store, { ...item, revision: 3 }, t)
    if (mode === '已交')
      await feed(
        store,
        { ...sample, courseId, assignmentId, revision: 3, checked: t, submitted: true },
        t,
      )
    const view = await reviewSubmissions(store, owner, t)
    expect(view.text).not.toMatch(/原定|要求有变/)
    if (mode === '查新失败') {
      expect(view.text).toContain('未核实')
      expect(view.heldReminders).toMatchObject([{ hold: '待澄清', platform: '未核实' }])
    } else expect(view.heldReminders).toEqual([])
  },
)

it('本人已交自报后不催确认，只有更新的未交证据才同时列出改期和回执分歧', async () => {
  const { store, item } = await awaitingChoice()
  const t = now + 1
  await receive(
    store,
    { owner, id: 'report', focus: matterId(item), text: '我已经交了。' },
    t,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status: 'submitted' },
    }),
  )
  const first = await reviewSubmissions(store, owner, t)
  expect(first.heldReminders).toEqual([])
  expect(first.text).toContain('你说已交')
  const closed = await reviewSubmissions(store, owner, at(2, 16))
  expect(closed.betweenDeadlines.map((r) => r.matterId)).not.toContain(matterId(item))
  expect(closed.text).toContain('你说已交')
  const { courseId, assignmentId } = item
  await feed(
    store,
    { ...sample, courseId, assignmentId, revision: 3, checked: t + 1, due: at(2, 12) },
    t + 1,
  )
  const latest = await reviewSubmissions(store, owner, t + 1)
  expect(latest.heldReminders).toMatchObject([{ hold: '待澄清', mismatch: true }])
  expect(latest.text).toContain('12-15 12:00')
  expect(latest.text).toContain('核对提交回执')
  expect(latest.text.match(/观鸟记录/g)).toHaveLength(1)
  const due = await reviewSubmissions(store, owner, at(2, 12))
  expect(due.betweenDeadlines).toMatchObject([{ mismatch: true }])
  expect(due.text).toContain('核对提交回执')
  expect(due.text.match(/观鸟记录/g)).toHaveLength(1)
})

const course = { ...coverage, read: null, reminder: { original: '提前两天提醒', lead: 2880 } }
const start = sample.due - course.reminder.lead
async function alerted() {
  const s = memory(blank())
  await feed(s, course)
  await feed(s, task)
  await feed(s, sample)
  await wake(s, owner, start)
  return s
}

it.each(['改期', '换约', '本人重定', '停联', '清单冲突', '平台已交', '缺依据', '仅改期'])(
  '%s后保留历史登记时间，旧催交不作为这次时限的交接依据',
  async (mode) => {
    const s = await alerted()
    const time = start + 1
    const before = await reviewSubmissions(s, owner, time)
    expect(before.deliveryGaps[0]!.reminder).toMatchObject({
      delivery: { status: '未核实' },
      acknowledged: undefined,
    })
    if (mode === '换约') await feed(s, { ...course, revision: 2 }, time)
    if (mode === '改期' || mode === '平台已交' || mode === '仅改期') {
      await feed(
        s,
        { ...sample, checked: time, revision: 2, due: at(5, 18), submitted: mode === '平台已交' },
        time,
      )
      if (mode === '仅改期') expect(await wake(s, owner, time)).toContain('有变')
    }
    if (mode === '清单冲突') await scan(s, 'unsubmitted', time)
    if (mode === '停联' || mode === '本人重定') {
      const form = (await inboxStatus(s, owner, time)).reminders!
      expect(
        await changeReminders(
          s,
          owner,
          form,
          [{ matterId: matterId(task), decision: mode === '停联' ? '停止' : '继续' }],
          time,
        ),
      ).toBe(true)
    }
    const { book } = await s.load(owner)
    if (mode === '缺依据') delete book.state.contacts[0]!.basis
    const view = await reviewSubmissions(memory(book), owner, time)
    const row = view.rows.find((r) => r.matterId === matterId(task))!
    expect(row.lastAlertRecordedAt).toBe(mode === '仅改期' ? time : start)
    expect(row.reminder).toBeUndefined()
    expect(view.text.includes('按当前安排不会再催交')).toBe(mode === '换约' || mode === '本人重定')
    expect(view.deliveryGaps).toEqual([])
    expect(view.text).not.toContain('接收端')
  },
)

it('暂停当天不追问，到期前回看说明旧提醒不会重发，不能拿旧约定当作当前回复入口', async () => {
  const s = await alerted()
  const form = (await inboxStatus(s, owner, start + 1)).reminders!
  await changeReminders(
    s,
    owner,
    form,
    [{ matterId: matterId(task), decision: '今天暂停' }],
    start + 1,
  )
  expect((await reviewSubmissions(s, owner, start + 2)).text).not.toContain('原约定')
  const next = at(3, 9)
  expect(await wake(s, owner, next)).toBeUndefined()
  const view = await reviewSubmissions(s, owner, next)
  expect(view.text).toContain('按当前安排不会再催交')
  expect(view.rows[0]!.reminder).toBeUndefined()
  expect(view.rows[0]!.previousOnly).toBe(true)
})

it('普通进度不会冒充直接回复。写完还要交，自报提交后不再把交接缺口提到前面', async () => {
  const s = await alerted()
  for (const status of ['finished', 'submitted'] as const) {
    const t = start + (status === 'finished' ? 1 : 2)
    const text = status === 'finished' ? '写完了' : '交了'
    await receive(s, { owner, id: status, focus: matterId(task), text }, t, async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status },
    }))
    const view = await reviewSubmissions(s, owner, t)
    expect(view.rows[0]!.reminder?.replied).toBe(false)
    expect(view.rows[0]!.reported?.status).toBe(status)
    expect(view.deliveryGaps).toHaveLength(status === 'finished' ? 1 : 0)
    expect(view.text).toContain(status === 'finished' ? '你说已做完' : '你说已交')
  }
  await feed(s, { ...sample, revision: 2, checked: start + 3 }, start + 3)
  const conflict = await reviewSubmissions(s, owner, start + 3)
  expect(conflict.rows[0]!.mismatch).toBe(true)
  expect(conflict.text).toContain('请核对提交回执')
  await receive(
    s,
    { owner, id: 'correct', focus: matterId(task), text: '说错了，期末论文还没交。' },
    start + 4,
    async () => ({ date: false, scope: 'current', follow: { kind: 'retract', restore: false } }),
  )
  const corrected = await reviewSubmissions(s, owner, start + 4)
  expect(corrected.deliveryGaps[0]!.reported?.status).toBe('finished')
  expect(corrected.text).not.toContain('你说已交')
})

it('查阅进行中与已经超时分开显示，失败后不给本人展示服务异常原文', async () => {
  const s = memory(blank())
  await feed(s, task)
  await feed(s, coverage)
  let minute = now
  const stages: string[] = []
  await wake(
    s,
    owner,
    now,
    undefined,
    () => minute,
    async () => {
      const [attempt] = (await s.load(owner)).book.school!.attempts
      for (const time of [now, attempt!.expires]) {
        minute = time
        stages.push((await reviewSubmissions(s, owner, minute)).gaps[0]!.reason)
      }
      throw Error('合成异常')
    },
  )
  expect(stages).toEqual(['等待查阅结果', '查阅已超时'])
  const view = await reviewSubmissions(s, owner, minute)
  expect(view.gaps[0]!.reason).toBe('上次查阅中断')
  expect(JSON.stringify(view)).not.toContain('合成异常')
})
const second = { ...task, courseId: '999', assignmentId: '012', course: '统计学', exam: undefined }
const extra = {
  ...coverage,
  courseId: '999',
  read: { grant: '查统计', until: monday + 12, reads: 1 },
}
async function first() {
  const s = memory(blank())
  await feed(s, coverage)
  await feed(s, task)
  await feed(s, { ...sample, submitted: true })
  return s
}

it('清单为空、已知一份交了、另一门只有约定、额外平台记录先到，均不能声称全交了', async () => {
  const empty = await reviewSubmissions(memory(blank()), owner, now)
  expect(empty.text).toContain('还没有')
  const s = await first()
  const one = await reviewSubmissions(s, owner, now)
  expect(one.rows[0]!.platform).toBe('已提交')
  await feed(s, extra)
  const two = await reviewSubmissions(s, owner, now)
  expect(two.withoutTasks).toEqual([second.courseId])
  const event = {
    ...sample,
    courseId: second.courseId,
    assignmentId: second.assignmentId,
    due: now + 10,
  }
  await feed(s, event)
  const orphan = await reviewSubmissions(s, owner, now)
  expect(orphan.text).toContain('课程 999 的作业 012')
  expect(orphan.text).toContain('15:16')
  expect(orphan.unmatched).toMatchObject([{ assignmentId: second.assignmentId, due: now + 10 }])
  const later = await reviewSubmissions(s, owner, now + 10)
  expect(later.text).toContain('课程 999 的作业 012')
  expect(later.text).toContain('15:16 已到')
  expect(later.text).toContain('12-19 18:00')
  expect(new Set([empty, one, two, orphan].map((r) => r.text)).size).toBe(4)
  for (const r of [empty, one, two, orphan]) expect(r.text).toContain('无法确认所有课程')
  await feed(s, second)
  const tied = await reviewSubmissions(s, owner, now)
  expect(tied.withoutTasks).toEqual([])
  expect(tied.unmatched).toEqual([])
  expect(tied.today.map((r) => r.title)).toEqual(['统计学 · 期末论文'])
  expect(tied.text).toContain('15:16')
})

it.each(['待核实', '查阅授权已到期', '没有查阅授权', '未能核实', '查阅次数已用完'])(
  '作业缺口为%s，查看不额外查阅、不展示授权内容',
  async (reason) => {
    const s = await first()
    await feed(s, second)
    const read =
      reason === '没有查阅授权'
        ? null
        : reason === '查阅授权已到期'
          ? { ...extra.read, until: now }
          : extra.read
    await feed(s, { ...extra, read })
    if (reason === '未能核实' || reason === '查阅次数已用完') {
      await wake(
        s,
        owner,
        now,
        undefined,
        () => now,
        async () => {
          throw Error('合成失败细节')
        },
      )
      if (reason === '查阅次数已用完') await feed(s, { ...second, revision: 2 }, now)
    }
    const before = await s.load(owner)
    const view = await reviewSubmissions(s, owner, now)
    expect(view.gaps).toEqual([{ matterId: matterId(second), reason }])
    expect(view.text).toContain(reason)
    expect(view.rows[0]!.platform).toBe('未核实')
    expect(JSON.stringify(view)).not.toMatch(/查统计|合成失败细节/)
    expect(await s.load(owner)).toEqual(before)
  },
)

it('重开后只按当前有效时限列出今天尚能处理的作业，区分入口、本人自报及次日边界', async () => {
  const s = await first()
  const updated = { ...sample, revision: 2, checked: now, lock: at(1, 21) }
  await feed(s, updated, now)
  await receive(
    s,
    { owner, id: 'report', focus: matterId(task), text: '交了' },
    now + 1,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status: 'submitted' },
    }),
  )
  const view = await reviewSubmissions(s, owner, now + 1)
  expect(view.text).toContain('你说已交')
  expect(view.text).not.toContain('之后核实')
  expect(view.text).toContain('入口关闭时间为 2026-12-14 21:00')
  expect(view.today).toHaveLength(1)
  expect((await reviewSubmissions(s, owner, updated.lock)).today).toHaveLength(0)
  await feed(s, { ...updated, revision: 3, checked: now + 2, lock: at(2, 0) }, now + 2)
  const later = await reviewSubmissions(s, owner, now + 2)
  expect(later.today).toEqual([])
  expect(later.rows[0]!.mismatch).toBe(true)
  expect(later.text).toContain('之后核实时平台仍显示未提交')
})
