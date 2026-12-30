import { expect, it, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { pollOutages } from '../../src/agent-core/continuous'
import { receiveLegacy as receive, resume, type Store } from '../../src/agent-core/durable'
import { confirmReminders, inboxStatus } from '../../src/agent-core/handoff'
import {
  ModelUnavailable,
  requestLimit,
  suspendedService,
} from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { accept, memory, message, monday, evening } from './direct'
import { owner } from './mixedWeek'
import { saved } from './recovery'
import { say } from './openConversation'
import { blank, coverage, feed, sample, task } from './evidence'

const now = monday + 5
const ready = (store: Store, epoch = 2, at = now) => serviceReady(store, owner, 'flash', epoch, at)
const down = async () => {
  throw new ModelUnavailable('flash', 2)
}
async function blocked(ask: Ask = down) {
  const store = memory()
  await receive(store, message, monday, ask)
  for (const at of [monday + 1, now]) await work(store, owner, at, ask)
  expect(workAt(await saved(store))).toBeNull()
  return store
}

it('只有可信状态与故障相符时才登记，旧快照不能借扫描时间恢复，新故障也不能提前放行', async () => {
  const store = await blocked()
  const item = { owner, service: 'flash', epoch: 2, at: now }
  let minute = now
  const failed = vi.fn()
  const notify = vi.fn()
  const poll = (status: typeof item) =>
    pollOutages(store, {
      concurrency: 1,
      timeoutMs: 3000,
      clock: () => minute,
      failed,
      notify,
      status: async () => status,
    })
  const before = await store.load(owner)
  for (const change of [
    { owner: 'other' },
    { service: 'other' },
    { epoch: 0 },
    { at: now + 3 },
    { epoch: 1 },
    { at: now - 1 },
  ])
    await poll({ ...item, ...change })
  expect(failed).toHaveBeenCalledTimes(4)
  expect(notify).not.toHaveBeenCalled()
  expect(await store.load(owner)).toEqual(before)
  await poll(item)
  await work(store, owner, now + 1, async () => {
    throw new ModelUnavailable('flash', 3)
  })
  minute = now + 2
  await poll(item)
  expect(await store.outages()).toEqual([{ owner, service: 'flash' }])
  expect(await store.due(now + 2, 'work')).toEqual([])
  expect(notify).toHaveBeenCalledOnce()
  await poll({ ...item, epoch: 3, at: now + 1 })
  expect(await store.due(now + 2, 'work')).toEqual([owner])
  expect(await store.outages()).toEqual([])
  expect(notify).toHaveBeenCalledTimes(2)
})

it('查询中本人已重办，迟到的恢复状态不改写其他待办，也不产生新机会', async () => {
  const store = await blocked()
  const failed = vi.fn()
  const notify = vi.fn()
  await pollOutages(store, {
    concurrency: 1,
    timeoutMs: 3000,
    clock: () => now,
    failed,
    notify,
    status: async () => {
      await resume(store, owner, now, async () => accept)
      await receive(store, { ...message, id: 'other', text: '明天改个时间' }, now, async () => null)
      return { owner, service: 'flash', epoch: 2, at: now }
    },
  })
  expect(failed).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
  const book = await saved(store)
  expect(book.receipts.map((r) => r.turn.id)).toEqual([message.id])
  expect(book.inbox.map((e) => e.turn.id)).toEqual(['other'])
  expect(book.modelReady).toBeUndefined()
  expect(await store.outages()).toEqual([])
})

it('恢复信号不重试损坏的回答、仿造服务状态或需要本人澄清的回执', async () => {
  for (const answer of [
    null,
    { service: 'flash', epoch: 2 },
    { ...accept, follow: { kind: 'ask', timeQuote: null, topic: 'finished', stop: 'none' } },
  ]) {
    const s = await blocked(async () => answer)
    await ready(s)
    expect(await s.due(now, 'work')).toEqual([])
    expect((await saved(s)).receipts.length).toBe(Number(!!answer && 'follow' in answer))
  }
})

it('账号、服务、故障序号必须相符。同分钟先断后恢复，重启和重复信号只消耗一次', async () => {
  const s = await blocked()
  await expect(serviceReady(s, 'other', 'flash', 2, now)).rejects.toThrow('账号')
  await serviceReady(s, owner, 'another', 10, now)
  await ready(s, 1)
  expect(await s.due(now, 'work')).toEqual([])
  expect((await inboxStatus(s, owner, now)).pending[0]?.issue).toContain('恢复后')
  await ready(s)
  const store = memory(JSON.parse(JSON.stringify(await saved(s))))
  expect(await ready(store)).toBe(false)
  const ask = vi.fn(down)
  await Promise.all([work(store, owner, now, ask), work(store, owner, now, ask)])
  expect(ask).toHaveBeenCalledTimes(1)
  await ready(store, 3)
  expect(await store.due(evening, 'work')).toEqual([])
  expect((await saved(store)).inbox[0]?.requests).toBe(4)
})

it('核验比断线回执先写入时仍可接续，之后迟到的失败不能覆盖新判断', async () => {
  const s = memory()
  await receive(s, message, monday, async () => {
    await ready(s, 2, monday)
    return down()
  })
  expect(await s.due(monday, 'work')).toEqual([owner])
  await work(s, owner, monday, async () => {
    await resume(s, owner, monday, async () => accept)
    throw new ModelUnavailable('flash', 3, monday + 30)
  })
  expect(suspendedService(await saved(s), 'flash', monday + 1)?.retryAfter).toBe(monday + 30)
  await ready(s, 3)
  expect(suspendedService(await saved(s), 'flash', now)).toBeUndefined()
  expect((await saved(s)).inbox).toEqual([])
  expect(await s.due(monday, 'work')).toEqual([])
  expect(await work(s, owner, evening, down)).toMatchObject({ kind: 'contact' })
})

it('反复断线、跨日恢复仍共用上限，新故障不能用旧信号恢复', async () => {
  const s = await blocked()
  const ask = vi.fn(async () => {
    throw new ModelUnavailable('flash', 3 + ask.mock.calls.length - 1)
  })
  for (let i = 0; i < requestLimit; i++) {
    const at = now + i * 1440
    await ready(s, 2 + i, at)
    await work(s, owner, at, ask)
    expect(await s.due(at, 'work')).toEqual([])
  }
  expect(ask).toHaveBeenCalledTimes(requestLimit - 3)
  expect(await s.outages()).toEqual([])
  const pending = (await inboxStatus(s, owner, now + requestLimit * 1440)).pending[0]!
  expect(pending.requestsLeft).toBe(0)
  expect(pending.issue).toContain('自动重试已停止')
})

it.each([
  ['领取前', 1, 4],
  ['领取后', 1, 4],
  ['登记额度后', 1, 5],
  ['写回前', 2, 5],
  ['写回后', 1, 4],
] as const)(
  '服务恢复后在%s退出，重启只按已存事实接续，不退还已登记的判断',
  async (stage, calls, requests) => {
    const s = await blocked()
    await ready(s)
    const fault: Store = {
      ...s,
      save: async (account, version, book) => {
        const entry = book.inbox[0]
        const step = !entry ? '写回' : entry.requests === 4 ? '登记额度' : '领取'
        if (stage === step + '前') throw Error('退出')
        const saved = await s.save(account, version, book)
        if (stage === step + '后') throw Error('退出')
        return saved
      },
    }
    const ask = vi.fn(async () => accept)
    await expect(work(fault, owner, now, ask)).rejects.toThrow('退出')
    const restarted = memory(JSON.parse(JSON.stringify(await saved(s))))
    expect(await ready(restarted)).toBe(false)
    const next = workAt(await saved(restarted))
    expect(next).toBe(stage === '领取前' ? now : stage === '写回后' ? evening : now + 5)
    if (next !== evening)
      await Promise.all([work(restarted, owner, next!, ask), work(restarted, owner, next!, ask)])
    expect(ask).toHaveBeenCalledTimes(calls)
    expect((await saved(restarted)).receipts[0]?.requests).toBe(requests)
    expect(await work(restarted, owner, evening, ask)).toMatchObject({ kind: 'contact' })
    expect(await work(restarted, owner, evening, ask)).toBeUndefined()
    expect((await saved(restarted)).state.contacts).toHaveLength(1)
  },
)

it('能正常返回的损坏判断没有接续机会，接续进程也退出时不会无限唤醒', async () => {
  for (const crash of [false, true]) {
    const s = await blocked()
    await ready(s)
    const invalid = vi.fn(async () => {
      if (crash) throw Error('退出')
      return null
    })
    if (crash) {
      await expect(work(s, owner, now, invalid)).rejects.toThrow('退出')
      await expect(work(s, owner, now + 5, invalid)).rejects.toThrow('退出')
    } else await work(s, owner, now, invalid)
    expect(workAt(await saved(s))).toBeNull()
    expect(invalid).toHaveBeenCalledTimes(crash ? 2 : 1)
  }
})

it('接续已开始，旧进程迟到的成功不能覆盖新一轮尚未办妥的结果', async () => {
  const s = await blocked()
  await ready(s)
  await expect(
    work(s, owner, now, async () => {
      await work(s, owner, now + 5, async () => null)
      return accept
    }),
  ).rejects.toThrow('期间记录已变化')
  expect((await saved(s)).receipts).toEqual([])
  expect(workAt(await saved(s))).toBeNull()
})

it.each([-1, 0, 1, 89, 90, 91])(
  '服务恢复的判断在约定起点后 %i 分钟返回，回执与届时恢复一致',
  async (offset) => {
    const s = await blocked()
    let minute = evening - 1
    await ready(s, 2, minute)
    const done = evening + offset
    const result = await work(
      s,
      owner,
      minute,
      async () => {
        minute = done
        return accept
      },
      () => minute,
    )
    const b = await saved(s)
    expect(b.receipts[0]?.at).toBe(monday)
    expect(b.receipts[0]?.outcome.kind).toBe(offset < 0 ? 'add' : 'clarify')
    expect(result?.text).toContain(offset < 0 ? '已安排' : '还没安排')
    const contact = await work(s, owner, Math.max(evening, done), down)
    expect(contact?.kind).toBe(offset < 0 ? 'contact' : undefined)
    expect((await saved(s)).state.contacts).toHaveLength(Number(offset < 0))
  },
)

it('写回竞争跨过时限也重新核验，不再问模型，不承诺过期询问', async () => {
  const s = memory()
  let minute = monday
  const racing: Store = {
    ...s,
    save: async (account, version, b) => {
      if (minute === monday && b.receipts.length) {
        minute = evening + 90
        return false
      }
      return s.save(account, version, b)
    },
  }
  const ask = vi.fn(async () => accept)
  const result = await receive(racing, message, monday, ask, () => minute)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(result.outcome.kind).toBe('clarify')
  expect(workAt(await saved(s))).toBeNull()
})

it('收件处理时钟倒退，保留原话和已用额度，不写成功回执', async () => {
  const s = memory()
  let minute = monday + 1
  await expect(
    receive(
      s,
      message,
      monday,
      async () => {
        minute = monday
        return accept
      },
      () => minute,
    ),
  ).rejects.toThrow('时间无效')
  expect(await saved(s)).toMatchObject({ inbox: [{ requests: 1 }], receipts: [] })
})

it('恢复后仍处理后到的撤回，不复活已经错过的询问', async () => {
  for (const late of [false, true]) {
    const s = await blocked()
    const at = late ? evening + 100 : now
    if (!late) await receive(s, { ...message, id: 'next', text: '明晚不用再问了。' }, at, down)
    await ready(s, 2, at)
    await work(s, owner, at, async () => accept)
    if (!late)
      await work(s, owner, at + 1, async () => ({
        scope: 'current',
        date: false,
        follow: { kind: 'cancel' },
      }))
    const book = await saved(s)
    expect(book.inbox).toEqual([])
    expect(book.receipts.at(-1)?.outcome.kind).toBe(late ? 'clarify' : 'stop')
    expect(book.facts.checkIns).toEqual([])
    expect(await work(s, owner, evening + 101, down)).toBeUndefined()
  }
})

it.each(['先确认', '先恢复', '换授权'])('服务恢复和本人接手不能相互覆盖 %s', async (mode) => {
  const s = memory(blank())
  for (const e of [task, sample, { ...coverage, read: null }]) await feed(s, e)
  const turn = say('期末论文别提醒我了。')
  await receive(s, turn, monday, down)
  for (const at of [monday + 1, now])
    for (let i = 0; i < 3 && (workAt(await saved(s)) ?? Infinity) <= at; i++)
      await work(s, owner, at, down)
  const form = (await inboxStatus(s, owner, now)).pending[0]!.remindersOnly!
  const confirm = () =>
    confirmReminders(
      s,
      owner,
      form,
      [{ matterId: form.targets[0]!.matterId, decision: '照旧' }],
      now,
    )
  if (mode === '先确认') expect(await confirm()).toBe(true)
  if (mode === '换授权') await feed(s, { ...coverage, revision: 2, read: null }, now)
  await ready(s)
  expect(await confirm()).toBe(false)
  const ask = vi.fn(async () => ({
    alerts: [{ id: 1, name: '期末论文', decision: '停止', quote: turn.text }],
  }))
  for (let i = 0; i < 3 && (workAt(await saved(s)) ?? Infinity) <= now; i++)
    await work(s, owner, now, ask)
  const b = await saved(s)
  expect(b.receipts).toHaveLength(1)
  expect(b.facts.stoppedSubmissions ?? []).toHaveLength(Number(mode === '先恢复'))
  expect(ask).toHaveBeenCalledTimes(Number(mode !== '先确认'))
  expect(b.state.readings).toEqual([])
})
