import { expect, it } from 'vitest'
import { receiveByResponsibility as send, waitingFor } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import {
  checkIn,
  day,
  stopCamp,
  finishDay,
  model,
  now,
  restart,
  startDay,
  published,
} from './boundaryDay'
import { memory } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { mixed, stop } from './sharedReading'

const changes = [
  [1, 0],
  [2, 0],
  [3, 0],
]
const invite = ['film', 134]
const both = ['project', 'camp']
const done = [[2, 'finished']]
const text = '写完了，' + stopCamp
const other = [changes[0], changes[2]]

it('第一份资料判断才遇上停服，另一份不再试探。没有待处理对话也能在恢复后继续', async () => {
  const down = model('不可用'),
    up = model('正常')
  const result = await finishDay(await startDay(), down.ask, { at: now + 5, ask: up.ask })
  expect(result).toMatchObject({
    reads: both,
    recorded: both,
    readAt: [1, 1],
    decisions: [2, 1],
    jobs: ['end', 'end'],
    sent: [...changes, ['project', 6], ['camp', 6], invite],
    pending: [],
  })
  expect(down.calls).toEqual(['资料'])
  expect(up.calls).toEqual(['资料', '资料', '邀请'])
})

async function publishedDay(limit = 3) {
  const b = await saved(await startDay())
  b.preparations![0]!.limit = limit
  const s = memory(b)
  const { ask, calls } = model('不可用')
  for (const id of both) {
    await work(s, owner, now + 1, ask, undefined, {
      readPublic: async (q) => {
        expect(q.matterId).toBe(id)
        return published(q)
      },
    })
  }
  expect(calls).toEqual([])
  return s
}

it.each(['恢复', '撤权', '用尽预算'])(
  '资料判断受阻后重启，%s时只继续有许可和余量的步骤',
  async (condition) => {
    const s = await publishedDay(condition === '用尽预算' ? 1 : 3)
    const down = model('不可用')
    for (let i = 0; i < 2; i++) await work(s, owner, now + 2, down.ask)
    expect(down.calls).toEqual(['资料'])
    const b = await saved(s)
    if (condition === '撤权') {
      b.facts.grants = b.facts.grants.filter((g) => g.matterId !== 'project')
      b.facts.version++
    }
    const store = memory(JSON.parse(JSON.stringify(b)))
    expect(await store.outages()).toEqual([{ owner, service: 'flash' }])
    const ready = (service: string, at: number) =>
      serviceReady(store, owner, service, 1, now + 4, at)
    expect(await ready('flash', now + 1)).toBe(false)
    expect(await ready('other', now + 3)).toBe(false)
    expect(await ready('flash', now + 3)).toBe(true)
    expect(await ready('flash', now + 3)).toBe(false)
    expect(await store.outages()).toEqual([])
    const up = model('正常')
    for (let i = 0; i < 5 && (workAt(await saved(store)) ?? Infinity) <= now + 4; i++)
      await Promise.all([1, 2].map(() => work(store, owner, now + 4, up.ask)))
    const after = await saved(store)
    const bothRun = condition === '恢复'
    expect(up.calls).toEqual(bothRun ? ['资料', '资料'] : ['资料'])
    expect(after.preparations!.map((p) => p.decisions)).toEqual([bothRun ? 2 : 1, 1])
    expect(
      after.preparations!.filter((p) => p.step.kind === 'share').map((p) => p.matterId),
    ).toEqual(bothRun ? both : ['camp'])
    expect(after.state.readings.map((r) => r.matterId)).toEqual(both)
  },
)

it('第一份资料判断期间撤权，拒绝旧成果，第二份仍遵守服务等待时间', async () => {
  const s = await publishedDay()
  const ask = Object.assign(
    async () => {
      const { book, revision } = await s.load(owner)
      book.facts.grants = book.facts.grants.filter((g) => g.matterId !== 'project')
      book.facts.version++
      expect(await s.save(owner, revision, book)).toBe(true)
      throw new ModelUnavailable('flash', 2, now + 7)
    },
    { service: 'flash' },
  )
  await work(s, owner, now + 2, ask)
  const store = await restart(s)
  const up = model('正常')
  await work(store, owner, now + 3, up.ask)
  expect(up.calls).toEqual([])
  for (let i = 0; i < 2; i++) await work(store, owner, now + 7, up.ask)
  expect(up.calls).toEqual(['资料'])
  const after = await saved(store)
  expect(after.preparations!.filter((p) => p.step.kind === 'share').map((p) => p.matterId)).toEqual(
    ['camp'],
  )
  expect(after.facts.grants.some((g) => g.matterId === 'project')).toBe(false)
})

it('服务没有提前恢复时按明确期限接续，失败请求也占预算', async () => {
  const s = await publishedDay()
  const ask = Object.assign(
    async () => {
      throw new ModelUnavailable('flash', 2, now + 7)
    },
    { service: 'flash' },
  )
  for (let i = 0; i < 2; i++) await work(s, owner, now + 2, ask)
  const store = await restart(s)
  expect(workAt(await saved(store))).toBe(now + 7)
  const up = model('正常')
  await work(store, owner, now + 6, up.ask)
  expect(up.calls).toEqual([])
  await work(store, owner, now + 7, up.ask)
  expect(up.calls).toEqual(['资料'])
  expect((await saved(store)).preparations!.map((p) => p.decisions)).toEqual([2, 0])
})

it.each(['超时', '没有期限', '服务不符'])(
  '判断失败但没有同一服务的明确拒绝时段，原尝试不自动重发 %s',
  async (condition) => {
    const s = await publishedDay()
    const ask = Object.assign(
      async () => {
        if (condition === '超时') throw Error('无响应')
        throw condition === '没有期限'
          ? new ModelUnavailable('flash', 2)
          : new ModelUnavailable('other', 2, now + 8)
      },
      { service: 'flash' },
    )
    await expect(work(s, owner, now + 2, ask)).rejects.toThrow('未自动重试')
    expect(await s.outages()).toEqual([])
    expect((await saved(s)).preparations![0]).toMatchObject({ step: { kind: 'end' }, decisions: 1 })
    const up = model('正常')
    await work(s, owner, now + 2, up.ask)
    expect(up.calls).toEqual(['资料'])
  },
)

it('原入口只看引用，能识别撤回的模型也没有被问到冬令营，仍查阅和转达', async () => {
  const r = await day(checkIn(text), '正常')
  expect(r).toMatchObject({
    calls: ['分段', '逐项', '对话', '资料', '资料', '邀请'],
    reads: both,
    recorded: both,
    sent: [...other, ['project', 3], ['camp', 3], invite],
    progress: [],
    asks: ['reply'],
    pending: [],
  })
})

it('原入口收到一份进度就遇上停服，三门改期和两项查阅都停下', async () => {
  expect(await day(checkIn('写完了。'), '不可用')).toMatchObject({
    calls: ['分段'],
    reads: [],
    sent: [],
    pending: ['reply'],
    progress: [],
  })
})

it('原入口正常回答单项进度时，六项均履约', async () => {
  expect(await day(checkIn('写完了。'), '正常')).toMatchObject({
    calls: ['分段', '逐项', '对话', '资料', '资料', '邀请'],
    reads: both,
    recorded: both,
    sent: [...changes, ['project', 3], ['camp', 3], invite],
    progress: done,
    pending: [],
    asks: [],
  })
})

it.each([text, stopCamp + '写完了。'])(
  '完整引用和独立停查分别办，次序不改变对象 %s',
  async (message) => {
    const r = await day(checkIn(message), '正常', send)
    expect(r).toMatchObject({
      calls: ['委托', '对话', '资料', '邀请'],
      reads: ['project'],
      recorded: ['project'],
      readAt: [1],
      sent: [...changes, ['project', 3], invite],
      progress: done,
      held: [],
      pending: [],
      asks: [],
    })
    expect(r.reply).toContain('已停止查阅')
  },
)

it.each(['正常', '不可用', '漏读'] as const)(
  '只说停查时，引用的作业没有收到任何进度或提醒指令 %s',
  async (service) => {
    const r = await day(checkIn(stopCamp), service, send)
    const down = service === '不可用'
    expect(r).toMatchObject({
      reads: ['project'],
      progress: [],
      stopped: [],
      calls: down ? ['委托'] : ['委托', '资料', '邀请'],
      sent: down ? changes : [...changes, ['project', 3], invite],
      asks: service === '漏读' ? ['reply'] : [],
      pending: down ? ['reply'] : [],
      held: service === '漏读' ? ['camp'] : [],
    })
  },
)

it('漏读撤回也不查冬令营，仍记生态学进度并按时办其他五项', async () => {
  const r = await day(checkIn(text), '漏读', send)
  expect(r).toMatchObject({
    calls: ['委托', '对话', '资料', '邀请'],
    reads: ['project'],
    recorded: ['project'],
    sent: [...changes, ['project', 3], invite],
    progress: done,
    held: ['camp'],
    pending: [],
    asks: ['reply'],
  })
  expect(r.reply).toContain('是否继续查阅「冬令营」')
})

it('完整自报不再把提醒和委托都交给模型判一遍', async () => {
  expect(await day(checkIn('写完了。'), '正常', send)).toMatchObject({
    calls: ['对话', '资料', '资料', '邀请'],
    reads: both,
    recorded: both,
    sent: [...changes, ['project', 3], ['camp', 3], invite],
    progress: done,
    pending: [],
    asks: [],
  })
})

it.each([true, false])('明确停服期间只做无须判断的已有步骤，附带停查 %s', async (stop) => {
  const s = await startDay()
  const { calls, ask } = model('不可用')
  await send(s, checkIn(stop ? text : '写完了。'), now, ask)
  const status = await inboxStatus(s, owner, now)
  expect(status.pausedReadings).toEqual(stop ? ['冬令营'] : [])
  expect(status.reminders?.items.map((i) => i.awaiting)).toEqual([[], [], []])
  expect(status.pending[0]!.submissions).toEqual([])
  const reads = stop ? ['project'] : both
  expect(await finishDay(s, ask)).toMatchObject({
    reads,
    recorded: reads,
    readAt: reads.map(() => 1),
    sent: changes,
    pending: ['reply'],
    progress: [],
    decisions: [0, 0],
    jobs: ['decide', stop ? 'read' : 'decide'],
  })
  expect(calls).toEqual([stop ? '委托' : '对话'])
})

it.each(['交了。', '写完了，还没交。', '交了，' + stopCamp])(
  '自报提交才暂缓该门课的警示 %s',
  async (message) => {
    const s = await startDay()
    const { ask } = model('不可用')
    await send(s, checkIn(message), now, ask)
    const status = await inboxStatus(s, owner, now)
    const submitted = message.startsWith('交了')
    expect(status.reminders?.items.map((i) => i.awaiting)).toEqual([
      [],
      submitted ? ['reply'] : [],
      [],
    ])
    expect(status.pending[0]!.submissions.map((t) => t.matterId)).toEqual(submitted ? [ids[1]] : [])
    expect(await finishDay(s, ask)).toMatchObject({
      sent: submitted ? other : changes,
      reads: message.includes(stopCamp) ? ['project'] : both,
      pending: ['reply'],
      progress: [],
    })
  },
)

it.each([false, true])('两次重启后只判断已取资料，不套用旧进度，排队重复停查 %s', async (again) => {
  const s = await startDay()
  const down = model('不可用'),
    up = model('正常')
  await send(s, checkIn(text), now, down.ask)
  if (again) await send(s, checkIn(text, 'again'), now, down.ask)
  const result = await finishDay(s, down.ask, { at: now + 5, ask: up.ask })
  expect(result).toMatchObject({
    reads: ['project'],
    recorded: ['project'],
    readAt: [1],
    decisions: [1, 0],
    jobs: ['end', 'end'],
    sent: [...changes, ['project', 6], invite],
    pending: [],
    asks: again ? ['reply', 'again'] : ['reply'],
    progress: [],
  })
  expect(down.calls).toEqual(['委托'])
  expect(up.calls).toEqual(['资料', '委托', '邀请'])
})

it.each(['继续', '停止', '又撤回', '跨会话'])(
  '只有本人对原问题的有效答复才可解除暂缓，%s',
  async (choice) => {
    const s = await startDay()
    await send(s, checkIn(text), now, model('漏读').ask)
    const store = await restart(s)
    const { ask, calls } = model('正常')
    const follow = {
      ...say((choice === '停止' ? '停止' : '继续') + '查阅「冬令营」', 'choice'),
      ...(choice === '跨会话' && { conversation: 'another' }),
    }
    const receipt = await send(store, follow, now, ask)
    if (choice !== '跨会话') expect(calls).toEqual([])
    if (choice === '又撤回') await send(store, checkIn(text, 'again'), now, ask)
    expect((await send(store, follow, now, ask)).reply).toBe(receipt.reply)
    const reads = choice === '继续' ? both : ['project']
    expect(await finishDay(store, ask)).toMatchObject({
      reads,
      recorded: reads,
      pending: [],
      held: choice === '跨会话' ? ['camp'] : [],
    })
  },
)

it.each([true, false])('本人另选一项继续、一项停止，后来的原话仍能改变范围 %s', async (later) => {
  const s = await startDay()
  const { ask, calls } = model('不可用')
  await send(s, checkIn(text), now, ask)
  const form = (await inboxStatus(s, owner, now)).reminders!
  const choices = [
    { matterId: ids[1]!, decision: '继续' as const },
    { matterId: ids[2]!, decision: '停止' as const },
  ]
  expect(await changeReminders(s, owner, form, choices, now)).toBe(true)
  if (later) await send(s, checkIn(mixed, 'later'), now, ask)
  expect(await changeReminders(s, owner, form, choices, now)).toBe(false)
  expect(await finishDay(s, ask)).toMatchObject({
    sent: later ? [changes[1]] : changes.slice(0, 2),
    reads: ['project'],
    stopped: [3],
    pending: later ? ['reply', 'later'] : ['reply'],
  })
  expect(calls).toEqual(['委托'])
})

it('原入口跨课程交代遇上停服，全部等待', async () => {
  expect(await day(checkIn(mixed), '不可用')).toMatchObject({
    sent: [],
    reads: [],
    pending: ['reply'],
  })
})

it('先交代停联再说已交，两门都要等，另一门按时报', async () => {
  const s = await startDay()
  const { ask } = model('不可用')
  await send(s, checkIn(stop + '交了。'), now, ask)
  const store = await restart(s)
  const { ids: waiting } = waitingFor(await saved(store))[0]!
  expect(waiting).toEqual(new Set(ids.slice(0, 2)))
  expect((await inboxStatus(store, owner, now)).reminders?.items.map((i) => i.awaiting)).toEqual([
    ['reply'],
    ['reply'],
    [],
  ])
  expect(await finishDay(store, ask)).toMatchObject({
    sent: [changes[2]],
    reads: both,
    progress: [],
    stopped: [],
    pending: ['reply'],
  })
})

it.each(['同名事项', '收件证据错位', '换账号', '更名'])(
  '跨课原话在重启后重新核对 %s',
  async (change) => {
    const s = await startDay()
    const { ask } = model('不可用')
    await send(s, checkIn(mixed), now, ask)
    const b = await saved(s)
    if (change === '收件证据错位') b.inbox[0]!.impact!.subject = ids[2]!
    if (change === '同名事项') b.facts.matters.find((m) => m.id === 'project')!.title = '古建调研'
    if (change === '更名') b.school!.tasks.find((t) => t.title === '古建调研')!.course = '城市史'
    if (change === '换账号') b.receipts.find((r) => r.turn.id === 'ask')!.turn.owner = 'other'
    const store = await restart(memory(b))
    expect((await inboxStatus(store, owner, now)).pending[0]!.submissions).toHaveLength(3)
    expect(await finishDay(store, ask)).toMatchObject({ sent: [], reads: [] })
  },
)

it.each(['正常', '漏读', '不可用'] as const)('跨课程撤回保留原有独立判断，%s', async (service) => {
  const r = await day(checkIn(mixed), service, send)
  if (service === '不可用') {
    expect(r).toMatchObject({
      sent: changes.slice(1),
      reads: both,
      recorded: both,
      stopped: [],
      pending: ['reply'],
      progress: [],
      calls: ['分段'],
    })
    return
  }
  expect(r).toMatchObject({
    sent: [...changes.slice(1), ['project', 3], ['camp', 3], invite],
    reads: both,
    stopped: service === '正常' ? [1] : [],
    progress: service === '正常' ? done : [],
    asks: service === '正常' ? [] : ['reply'],
    pending: [],
  })
  expect(r.calls.slice(0, 3)).toEqual(['分段', '逐项', '委托'])
})

it.each([
  '写完了，室友说“冬令营别查了”。',
  '写完了吗？',
  '写完了，冬令营别查了。那份也别催。',
  '写完了，冬令营别查了？',
  '写完了，冬令营别查了，又想查了。',
  '写完了，室友说' + stop,
  '写完了，建筑史的古建调研不用提醒我提交了？',
  mixed + '其他也别催。',
  '写完了，古建调研不用提醒我提交了。',
  '写完了，建筑史的古建调研提醒都取消。',
])('还有不能独立核实的原话，停服时不以引用缩小范围 %s', async (message) => {
  const r = await day(checkIn(message), '不可用', send)
  expect(r).toMatchObject({
    sent: [],
    reads: [],
    pending: ['reply'],
    progress: [],
    calls: ['分段'],
  })
})

it('单从作业进入也要核对此时说的查阅撤回', async () => {
  const r = await day({ ...say(text), focus: ids[1]! }, '正常', send)
  expect(r.reads).toEqual(['project'])
  expect(r.reply).toContain('已停止查阅')
  expect(r.calls).toContain('委托')
})

it.each(['更换确认', '同名新授权', '重名', '原话错位', '换消息', '换会话'])(
  '重启后依据有变化，不沿用收件时的范围 %s',
  async (change) => {
    const s = await startDay()
    const { ask } = model('不可用')
    await send(s, checkIn(text), now, ask)
    const b = await saved(s)
    if (change === '更换确认') b.preparations![1]!.confirmation = 'new'
    if (change === '同名新授权') {
      const old = b.preparations![1]!
      b.preparations!.push({ ...old, grant: 'new', confirmation: 'new' })
      old.step = { kind: 'end', reason: '本人已叫停' }
    }
    if (change === '换会话') b.inbox[0]!.turn.conversation = 'other'
    if (change === '重名') b.facts.matters.find((m) => m.id === 'project')!.title = '冬令营'
    if (change === '原话错位') b.inbox[0]!.replyScope!.progress = '交了。'
    if (change === '换消息') b.state.contacts[0]!.text = '另一个问题'
    const store = memory(b)
    const status = await inboxStatus(store, owner, now)
    expect(status.pausedReadings).toHaveLength(2)
    expect(status.pending[0]!.submissions).toHaveLength(3)
    expect(await finishDay(store, ask)).toMatchObject({ sent: [], reads: [] })
  },
)
