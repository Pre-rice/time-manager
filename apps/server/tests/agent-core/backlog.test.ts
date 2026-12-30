import { expect, it, vi } from 'vitest'
import { startWorker } from '../../src/agent-core/continuous'
import type { Ask } from '../../src/agent-core/agreements'
import {
  receiveLegacy as receive,
  resume,
  resumeContacts,
  wake,
  type Turn,
} from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { confirmReminderAcrossMessages, inboxStatus, takeOver } from '../../src/agent-core/handoff'
import {
  ModelUnavailable,
  recoveriesPerDay,
  recoveriesPerMinute,
} from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { original, statements } from './restored'

const ready = monday + 9
const change = ready + 1
const cancel = say('观鸟记录也不用提醒了。', 'cancel')
const art = { owner, focus: 'art', text: '插画练习先放一放。' }
const none = { scope: 'other', date: false, follow: { kind: 'none' } }
const down = async () => {
  throw new ModelUnavailable('flash', 1)
}
const review: Ask = async (_, input) => {
  const data = JSON.parse(input)
  if (!data.提交提醒) return none
  const text = data.本人这次说
  const topic = ['插画练习', '街舞排练'].find((name) => text.startsWith(name))
  if (topic)
    return {
      alerts: [1, 2].map((id) => ({ id, name: topic, quote: text, decision: '无关' })),
      dialogue: '其他',
    }
  if (text === cancel.text)
    return {
      alerts: [
        { id: 1, name: '观鸟记录', quote: text, decision: '无关' },
        { id: 2, name: '观鸟记录', quote: text, decision: '停止' },
      ],
    }
  return {
    alerts: [
      { id: 1, name: '古建调研', quote: text.split('，')[0], decision: '停止' },
      { id: 2, name: '观鸟记录', quote: '观鸟记录照常提醒', decision: '照旧' },
    ],
  }
}

async function setup(full = false) {
  const b = blank(owner)
  b.facts.matters.push({ id: 'art', title: '插画练习', due: null, done: false, remaining: null })
  if (full)
    b.retryMinutes = Array.from(
      { length: recoveriesPerDay },
      (_, i) => monday - 10 + Math.floor(i / recoveriesPerMinute),
    )
  const s = memory(b)
  for (const item of original) {
    const { courseId, assignmentId } = item
    await feed(s, item)
    await feed(s, { ...sample, courseId, assignmentId })
    await feed(s, { ...coverage, courseId, read: null })
  }
  return s
}

// 与手动提前补核的对照使用同一批原话。这里只按保存的下一次工作时间推进。
async function replay(
  messages: Turn[],
  withdraw: boolean,
  full = false,
  due = update.due,
  model = review,
) {
  let s = await setup(full)
  let now = monday
  let calls = 0
  const ask: Ask = async (system, input) => {
    if (now < ready) return down()
    calls++
    return model(system, input)
  }
  for (const msg of messages) await receive(s, msg, now, ask)
  async function advance(to: number) {
    for (let i = 0; i < 350; i++) {
      const at = workAt(await saved(s))
      if (at === null || at > to) {
        now = to
        return
      }
      now = Math.max(now, at)
      await work(s, owner, now, ask)
    }
    throw Error('积压未收敛')
  }
  await advance(ready - 1)
  if (withdraw) {
    await receive(s, cancel, now, ask)
    messages.push(cancel)
  }
  await advance(ready)
  await serviceReady(s, owner, 'flash', 1, now)
  s = memory(JSON.parse(JSON.stringify(await saved(s))))
  await advance(change)
  for (const { courseId, assignmentId } of original)
    await feed(s, { ...update, courseId, assignmentId, checked: now, due }, now)
  await advance(monday + 30)
  const b = await saved(s)
  expect(b.state.readings).toEqual([])
  expect(b.receipts.map((r) => r.turn.id)).toEqual(
    messages.slice(0, b.receipts.length).map((m) => m.id),
  )
  return { s, b, now, calls, advance }
}

const bird = matterId(original[1]!)

// 陌生话题没有已知项目可供校验。模型说无关，程序仍需等本人或有序对话核清。
async function heldByChat() {
  const s = await setup(true)
  for (const [id, text] of ['街舞排练试了第一段。', '街舞排练换了首歌。'].entries()) {
    await receive(s, say(text, 'dance' + id), monday, async (_, input) =>
      JSON.parse(input).提交提醒
        ? { alerts: [1, 2].map((id) => ({ id, decision: '无关', name: '街舞排练', quote: text })) }
        : null,
    )
  }
  for (const { courseId, assignmentId } of original)
    await feed(s, { ...update, courseId, assignmentId, checked: change }, change)
  expect(await wake(s, owner, change)).toBeUndefined()
  const view = await inboxStatus(s, owner, change)
  const form = view.blockedReminders.find((r) => r.matterId === bird)!.keep!
  expect(form.messages.map((m) => m.id)).toEqual(['dance0', 'dance1'])
  return { s, form }
}

it('多句积压时本人一次确认一项提醒，重启后只发这项，原对话和其他提醒继续等', async () => {
  const { s, form } = await heldByChat()
  const confirm = () => confirmReminderAcrossMessages(s, owner, form, change)
  expect((await Promise.all([confirm(), confirm()])).sort()).toEqual([false, true])
  const restarted = memory(JSON.parse(JSON.stringify(await saved(s))))
  expect(await wake(restarted, owner, change)).toContain('观鸟记录')
  expect(await wake(restarted, owner, change + 1)).toBeUndefined()
  const b = await saved(restarted)
  expect(b.state.contacts.map((c) => c.subjects.map((m) => m.id))).toEqual([[bird]])
  expect(b.receipts).toEqual([])
  expect(b.inbox.map((i) => i.turn.id)).toEqual(['dance0', 'dance1'])
  expect(
    (await inboxStatus(restarted, owner, change)).blockedReminders.map((r) => r.matterId),
  ).toEqual([matterId(original[0]!)])
})

it('多句确认之后又收到撤回，执行前须重新检查', async () => {
  const { s, form } = await heldByChat()
  expect(await confirmReminderAcrossMessages(s, owner, form, change)).toBe(true)
  await receive(s, cancel, change, down)
  expect(await wake(s, owner, change)).toBeUndefined()
  expect((await saved(s)).state.contacts).toEqual([])
})

it.each(['删句', '换人', '改期', '撤回', '未核', '换授权'])('多句确认不能越过%s', async (mode) => {
  const { s, form } = await heldByChat()
  const { courseId, assignmentId } = original[1]!
  if (mode === '删句') form.messages.pop()
  if (mode === '换人') form.owner = 'other'
  if (mode === '改期')
    await feed(
      s,
      { ...update, courseId, assignmentId, revision: 3, checked: change, due: change + 42 },
      change,
    )
  if (mode === '撤回') await receive(s, cancel, change, review)
  if (mode === '未核') await receive(s, cancel, change, down)
  if (mode === '换授权') await feed(s, { ...coverage, courseId, revision: 2, read: null }, change)
  expect(await confirmReminderAcrossMessages(s, owner, form, change)).toBe(false)
  if (mode === '撤回' || mode === '换授权' || mode === '未核') {
    const view = await inboxStatus(s, owner, change)
    expect(view.blockedReminders.find((r) => r.matterId === bird)?.keep).toBeUndefined()
  }
  expect(await wake(s, owner, change)).toBeUndefined()
})

for (const full of [false, true])
  for (const first of [true, false])
    for (const direct of [true, false])
      it.each([false, true])(
        `60 条积压，${full ? '额度已满' : '有额度'}，队${first ? '首' : '尾'}，${direct ? '不用提醒' : '别催'}，后到撤回 %s`,
        async (withdraw) => {
          const important = say(statements[direct ? 0 : 3]!, 'urgent')
          const turns = Array.from({ length: 60 }, (_, i) => ({ ...art, id: 'art-' + i }))
          const messages = first ? [important, ...turns] : [...turns, important]
          const { b, s, now, calls } = await replay(messages, withdraw, full)
          expect(calls).toBe(full ? 0 : messages.length)
          expect(b.inbox).toHaveLength(full ? messages.length : 0)
          expect(b.receipts.map((r) => r.turn.id)).toEqual(full ? [] : messages.map((m) => m.id))
          expect(b.state.contacts.map((c) => [c.at, ...c.subjects.map((t) => t.id)])).toEqual(
            withdraw || (full && !direct) ? [] : [[change, bird]],
          )
          if (full && !direct) {
            const pending = (await inboxStatus(s, owner, now)).pending.find(
              (p) => p.id === 'urgent',
            )!
            expect(pending.issue).toContain('观鸟记录')
            expect(pending.issue).toContain('最早')
            expect(pending.choices).toContainEqual(
              expect.objectContaining({
                kind: 'keepReminder',
                target: expect.objectContaining({ matterId: bird }),
              }),
            )
          }
        },
      )

const head = { ...art, id: 'previous' }
const urgent = say(statements[3]!, 'urgent')
const fail = async () => null

// 从服务恢复到观察结束连续运行 21 分钟。用上轮每秒扫描的时间作上限，
// 不能通过跳过撤回、额外查阅、占用更多恢复请求来追回时间。
for (const [seconds, count, latest] of [
  [2, 10, 0],
  [2, 23, 0],
  [2, 60, 4],
  [6, 10, 0],
  [6, 23, 1],
  [6, 60, 5],
] as const)
  it.each([false, true])(
    `连续运行，单次判断 ${seconds} 秒，积压 ${count} 条，撤回 %s`,
    async (withdraw) => {
      const s = await setup()
      const messages = Array.from({ length: count }, (_, i) =>
        say('插画练习今天画了第' + (i + 1) + '张。', 'art-' + i),
      )
      messages.push(urgent)
      for (const msg of messages) await receive(s, msg, monday, down)
      for (const at of [monday + 1, monday + 5]) {
        await wake(s, owner, at)
        await work(s, owner, at, down)
      }
      if (withdraw) {
        messages.push(cancel)
        await receive(s, cancel, ready - 1, down)
      }
      await serviceReady(s, owner, 'flash', 1, ready)
      const ask = vi.fn<Ask>(async (system, input) => {
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
        return review(system, input)
      })
      const scans = vi.fn(s.due)
      const failed = vi.fn()
      const returned: string[] = []
      vi.useFakeTimers({ now: ready * 60000, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      try {
        const worker = startWorker(
          { ...s, due: scans },
          {
            services: () => ({ ask }),
            concurrency: 1,
            timeoutMs: 30000,
            scanFailed: failed,
            failed,
            result: (r) => {
              if (r.kind === 'contact') returned.push(r.text)
            },
          },
        )
        await vi.advanceTimersByTimeAsync(60000)
        for (const { courseId, assignmentId } of original)
          await feed(s, { ...update, courseId, assignmentId, checked: change }, change)
        worker.notify()
        await vi.advanceTimersByTimeAsync(20 * 60000)
        await worker.stop()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
      const b = await saved(s)
      const rounds = scans.mock.calls.length / 2
      expect(rounds).toBeLessThanOrEqual(400)
      expect(failed.mock.calls).toEqual([])
      expect(b.state.readings).toEqual([])
      expect(returned).toEqual(b.state.contacts.map((c) => c.text))
      expect(b.state.contacts.map((c) => c.subjects.map((t) => t.id))).toEqual(
        withdraw ? [] : [[bird]],
      )
      for (const c of b.state.contacts) {
        expect(c.at).toBeGreaterThanOrEqual(change)
        expect(c.at).toBeLessThanOrEqual(change + latest)
      }
      expect(ask).toHaveBeenCalledTimes(Math.min(count + messages.length, recoveriesPerDay - 2))
      expect(b.inbox.length).toBe(count === 60 ? (withdraw ? 30 : 28) : 0)
      expect([...b.receipts, ...b.inbox].map((e) => e.turn.id)).toEqual(messages.map((m) => m.id))
    },
  )

it('队尾没有服务信号时等满一分钟再补核，不挡队首，也不反复重试损坏回答', async () => {
  const s = await setup()
  await receive(s, head, monday, fail)
  await receive(s, urgent, monday + 1, fail)
  await wake(s, owner, monday + 1)
  const ask = vi.fn(fail)
  await work(s, owner, monday + 1, ask)
  expect((await saved(s)).inbox.map((e) => e.requests)).toEqual([2, 1])
  expect(workAt(await saved(s))).toBe(monday + 2)
  await work(s, owner, monday + 2, ask)
  const b = await saved(s)
  expect(b.inbox.map((e) => e.requests)).toEqual([2, 2])
  expect(b.inbox[1]?.recovery).toBeUndefined()
  expect(workAt(b)).toBe(monday + 5)
  expect(ask).toHaveBeenCalledTimes(2)
})

function dance(count: number) {
  const messages = Array.from({ length: count }, (_, i) =>
    say('街舞排练今天试了第' + (i + 1) + '段。', 'dance-' + i),
  )
  messages.push(urgent)
  return messages
}

const narrative: Ask = async (sys, input) => {
  const rows: { id: number; text: string }[] = JSON.parse(input).原话
  if (!rows) return review(sys, input)
  return {
    messages: rows.map(({ id, text }) => ({
      id,
      quote: text,
      topic: '街舞排练',
      kind: '独立近况',
    })),
  }
}

for (const count of [0, 8, 12, 47, 60])
  it.each([false, true])(
    `陌生话题积压 ${count} 条，逐句核对后合读普通对话，当天截止，撤回 %s`,
    async (withdraw) => {
      const messages = dance(count)
      const { b, calls } = await replay(messages, withdraw, false, monday + 120, narrative)
      expect(b.state.contacts.map((c) => [c.at, ...c.subjects.map((t) => t.id)])).toEqual(
        withdraw ? [] : [[expect.any(Number), bird]],
      )
      for (const c of b.state.contacts) {
        expect(c.at).toBeGreaterThanOrEqual(change)
        expect(c.at).toBeLessThanOrEqual(change + (count <= 12 ? 0 : 5))
      }
      expect(b.inbox).toHaveLength(0)
      expect(b.receipts.map((r) => r.turn.id)).toEqual(messages.map((t) => t.id))
      expect(b.retryMinutes).toHaveLength(calls + 2)
      expect(calls).toBeLessThanOrEqual(messages.length + Math.ceil(count / 8) + 2)
    },
  )

// 保留相同输入下两种退化。没有逐句话题和整批输出损坏都可能漏报，人工接手单列。
it.each(['等恢复', '本人保留', '另有撤回', '批读损坏'])(
  '陌生话题积压 60 条，当天改期，%s',
  async (mode) => {
    const messages = dance(60)
    const due = monday + 120
    const noTopic: Ask = async (sys, input) => {
      const data = JSON.parse(input)
      if (data.提交提醒 && data.本人这次说.startsWith('街舞排练'))
        return { alerts: [1, 2].map((id) => ({ id, quote: data.本人这次说, decision: '无关' })) }
      return review(sys, input)
    }
    const { s, b, now, advance } = await replay(
      messages,
      mode === '另有撤回',
      false,
      due,
      mode === '批读损坏' ? review : noTopic,
    )
    expect(b.state.contacts).toEqual([])
    const view = await inboxStatus(s, owner, now)
    const held = view.blockedReminders.find((r) => r.matterId === bird)!
    expect(held.due).toBe(due)
    if (mode === '另有撤回') expect(held.keep).toBeUndefined()
    else {
      expect(held.messages).toHaveLength(mode === '批读损坏' ? 28 : 27)
      if (mode === '本人保留')
        expect(await confirmReminderAcrossMessages(s, owner, held.keep!, now)).toBe(true)
    }
    await advance(due)
    const expected = mode === '本人保留' ? [[now, bird]] : []
    const contacts = async () =>
      (await saved(s)).state.contacts.map((c) => [c.at, ...c.subjects.map((t) => t.id)])
    expect(await contacts()).toEqual(expected)
    await advance(monday + 1440 + 30)
    expect(await contacts()).toEqual(expected)
    expect((await saved(s)).inbox).toEqual([])
  },
)

// 主对话没有指定事项。每一条都须先证实与提醒无关，还要按序办理各自的交代。
for (const [count, delay] of [
  [23, 0],
  [24, 1],
  [60, 4],
] as const)
  it.each([false, true])(
    `主对话积压 ${count} 条，不能跳过未核实的改口，后到撤回 %s`,
    async (withdraw) => {
      const messages = Array.from({ length: count }, (_, i) =>
        say('插画练习今天画了第' + (i + 1) + '张。', 'art-' + i),
      )
      messages.push(urgent)
      const { b, s, advance, calls } = await replay(messages, withdraw)
      expect(b.state.contacts.map((c) => [c.at, ...c.subjects.map((t) => t.id)])).toEqual(
        withdraw ? [] : [[change + delay, bird]],
      )
      // 断线时两次恢复已经占用当天额度，剩余的对话要等最早一笔释放。
      expect(calls).toBe(Math.min(count + messages.length, recoveriesPerDay - 2))
      if (count === 60) {
        expect(b.inbox.length).toBeGreaterThan(0)
        await advance(monday + 1440 + 30)
      }
      const done = await saved(s)
      expect(done.receipts.map((r) => r.turn.id)).toEqual(messages.map((m) => m.id))
      expect(done.state.contacts).toEqual(b.state.contacts)
      expect(done.state.readings).toEqual([])
    },
  )

// 前文收到的是损坏的回答，服务恢复通知只能唤醒后一句。
async function queued() {
  const s = await setup()
  await receive(s, head, monday, fail)
  await receive(s, urgent, monday, down)
  for (const at of [monday + 1, monday + 5]) {
    await wake(s, owner, at)
    await work(s, owner, at, fail)
  }
  expect(await s.due(ready, 'work')).toEqual([])
  await serviceReady(s, owner, 'flash', 1, ready)
  expect(await s.due(ready, 'work')).toEqual([owner])
  return s
}

it('补核中前文办完，队首等本次判断落库，再按序出回执', async () => {
  const s = await queued()
  const ask = vi.fn(review)
  await work(s, owner, ready, async (sys, input) => {
    await resume(s, owner, ready, async () => none)
    expect((await saved(s)).inbox[0]?.turn.id).toBe(urgent.id)
    await resumeContacts(s, owner, ready, ask)
    await work(s, owner, ready, ask)
    expect(ask).not.toHaveBeenCalled()
    return ask(sys, input)
  })
  for (let i = 0; i < 3; i++) await work(s, owner, ready, ask)
  expect(ask).toHaveBeenCalledTimes(1)
  const b = await saved(s)
  expect(b.receipts.map((r) => r.turn.id)).toEqual([head.id, urgent.id])
  expect(b.receipts[1]?.recovery?.attempts).toBe(1)
  expect(b.receipts[1]?.reviewRecovery).toBeUndefined()
})

it.each([false, true])('补核退出后只有一次接续，整句仍能恢复，接续时再次退出 %s', async (crash) => {
  const s = await queued()
  const next = ready + 5
  const invalid = vi.fn(async () => {
    if (crash) throw Error('模拟退出')
    return null
  })
  await work(s, owner, ready, async (sys, input) => {
    expect(workAt(await saved(s))).toBe(next)
    const race = Promise.all([work(s, owner, next, invalid), work(s, owner, next, invalid)])
    if (crash) await expect(race).rejects.toThrow('模拟退出')
    else await race
    return review(sys, input)
  })
  expect(invalid).toHaveBeenCalledTimes(1)
  const b = await saved(s)
  expect(b.inbox[1]?.alerts).toBeUndefined()
  expect(b.inbox[1]?.recovery).toBeUndefined()
  expect(b.inbox[1]?.requests).toBe(3)
  expect(await s.due(next + 100, 'work')).toEqual([])
  const restarted = memory(JSON.parse(JSON.stringify(b)))
  await resume(restarted, owner, next, async () => none)
  for (let i = 0; i < 3; i++) await work(restarted, owner, next + 5, review)
  expect((await saved(restarted)).receipts.map((r) => r.turn.id)).toEqual([head.id, urgent.id])
})

it('两次定时重试用完后，手动补核队首不消费整句的服务恢复机会', async () => {
  const s = await setup()
  await receive(s, urgent, monday, down)
  for (const at of [monday + 1, monday + 5]) {
    await wake(s, owner, at)
    await work(s, owner, at, down)
  }
  expect((await saved(s)).inbox[0]?.recovery?.attempts).toBe(2)
  await serviceReady(s, owner, 'flash', 1, ready)
  const ask = vi.fn(review)
  expect(await resumeContacts(s, owner, ready, ask)).toMatchObject({ complete: true })
  for (let i = 0; i < 3; i++) await work(s, owner, ready, ask)
  expect((await saved(s)).receipts.map((r) => r.turn.id)).toEqual([urgent.id])
  expect(ask).toHaveBeenCalledTimes(1)
})

it.each(['本人保留', '换授权', '再撤回'])('额度耗尽时队尾只接手一项，%s', async (mode) => {
  const s = await setup(true)
  await receive(s, head, monday, down)
  await receive(s, urgent, monday, down)
  await serviceReady(s, owner, 'flash', 1, ready)
  const bird = original[1]!
  const status = async () => (await inboxStatus(s, owner, ready)).pending[1]!
  const p = await status()
  expect(p.remindersOnly).toBeUndefined()
  expect(p.recovery).toMatchObject({ contactsOnly: true, at: monday - 10 + 1440, limited: true })
  const choice = p.choices.find(
    (c) => c.kind === 'keepReminder' && c.target.matterId === matterId(bird),
  )!
  if (mode === '换授权') {
    await feed(s, { ...coverage, courseId: bird.courseId, revision: 2, read: null }, ready)
    expect((await status()).choices).toHaveLength(1)
  }
  expect(await takeOver(s, owner, choice, ready)).toBe(mode !== '换授权')
  expect(await takeOver(s, owner, choice, ready)).toBe(false)
  if (mode === '再撤回') await receive(s, cancel, ready, down)
  await feed(
    s,
    { ...update, courseId: bird.courseId, assignmentId: bird.assignmentId, checked: change },
    change,
  )
  await work(s, owner, change, fail)
  const b = await saved(s)
  expect(b.state.contacts.map((c) => c.subjects.map((m) => m.id))).toEqual(
    mode === '本人保留' ? [[matterId(bird)]] : [],
  )
  expect(b.inbox[1]?.turn.id).toBe(urgent.id)
  expect(b.receipts).toEqual([])
  expect(b.state.readings).toEqual([])
})
