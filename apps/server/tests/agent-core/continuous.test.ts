import { afterEach, expect, it, vi } from 'vitest'
import { startWorker } from '../../src/agent-core/continuous'
import { receiptFor, type Address, type Received } from '../../src/agent-core/delivery'
import { receiveLegacy as receive, type Store } from '../../src/agent-core/durable'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { work } from '../../src/agent-core/worker'
import { accept, evening, fresh, memory, message, monday } from './direct'
import { assessment, blank, coverage, feed, response, sample, task } from './evidence'

const { owner } = message
const options = () => ({
  timeoutMs: 30000,
  concurrency: 1,
  services: () => ({ ask: async () => accept }),
  result: vi.fn(),
  scanFailed: vi.fn(),
  failed: vi.fn(),
})

function at(ms: number) {
  vi.useFakeTimers({ now: ms, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
}
afterEach(() => vi.useRealTimers())

it.each(['拒绝', '超时', '完成'])(
  '停止时等候在途交接，%s后可按批次核对，不重复返回',
  async (mode) => {
    const s = memory()
    await receive(s, message, monday, async () => accept)
    at(evening * 60000)
    const opts = options()
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const failed = Error('观察端离线')
    opts.result.mockImplementation(async () => {
      await waiting
      if (mode === '拒绝') throw failed
    })
    const worker = startWorker(s, opts)
    await vi.advanceTimersByTimeAsync(1)
    const batch = (await s.load(owner)).book.state.contacts[0]!.batch
    expect(opts.result.mock.calls[0]![0].batch).toBe(batch)
    const stopped = vi.fn()
    const done = worker.stop().then(stopped)
    await vi.advanceTimersByTimeAsync(1)
    expect(stopped).not.toHaveBeenCalled()
    if (mode === '超时') await vi.advanceTimersByTimeAsync(opts.timeoutMs)
    release()
    await done
    expect(opts.result.mock.calls[0]![1].aborted).toBe(mode === '超时')
    if (mode === '完成') expect(opts.failed).not.toHaveBeenCalled()
    else
      expect(opts.failed.mock.calls).toEqual([
        [owner, mode === '拒绝' ? failed : Error('后台服务响应超时'), batch],
      ])
    const next = startWorker(s, opts)
    await vi.advanceTimersByTimeAsync(1)
    await next.stop()
    expect(opts.result).toHaveBeenCalledOnce()
  },
)

it('交接索引卡住不耽误到点询问，接收超时后只在下一分钟核实记录', async () => {
  const s = memory()
  await receive(s, message, monday, async () => accept)
  at(evening * 60000)
  const opts = options()
  let key: Address
  let revision = 0
  const received: Received[] = []
  const pending = vi
    .fn(async (_signal: AbortSignal) => [key])
    .mockImplementationOnce(() => new Promise(() => {}))
  const load = vi.fn(async () => ({
    ...(await s.load(owner)),
    queuedRevision: revision,
    seen: false,
    received: [...received],
  }))
  const finish = vi.fn(async () => true)
  let response: AbortSignal | undefined
  const worker = startWorker(s, {
    ...opts,
    delivery: {
      pending,
      load,
      finish,
      async enqueue(id, expected, book, batch) {
        key = { owner: id, batch }
        revision = expected + 1
        return s.save(id, expected, book)
      },
      async accept(packet, _revision, minute, _previous, _optional, signal) {
        received.push(receiptFor(packet, minute))
        response = signal
        return new Promise<boolean>(() => {})
      },
    },
  })
  await vi.advanceTimersByTimeAsync(1)
  expect(received).toMatchObject([{ owner, at: evening, positions: [1] }])
  await vi.advanceTimersByTimeAsync(opts.timeoutMs)
  expect(pending.mock.calls[0]![0].aborted).toBe(true)
  expect(response?.aborted).toBe(true)
  expect(opts.scanFailed).toHaveBeenCalledExactlyOnceWith('delivery', Error('后台服务响应超时'))
  expect(opts.failed).toHaveBeenCalledExactlyOnceWith(
    owner,
    Error('后台服务响应超时'),
    received[0]!.batch,
  )
  for (let i = 0; i < 5; i++) {
    worker.notify()
    await vi.advanceTimersByTimeAsync(5)
  }
  expect(pending).toHaveBeenCalledOnce()
  expect(load).toHaveBeenCalledOnce()
  expect(finish).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(30000)
  await worker.stop()
  expect(pending).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenCalledTimes(2)
  expect(finish).toHaveBeenCalledExactlyOnceWith(key!, revision, received, expect.any(AbortSignal))
  expect(received).toHaveLength(1)
  expect(opts.result).not.toHaveBeenCalled()
})

async function simultaneous(minutes = 90) {
  const all: Record<string, Store> = {}
  for (let i = 0; i < 8; i++) {
    const id = 'student-' + i
    const book = fresh(id)
    book.prefs.periods[0]!.end = evening + minutes
    all[id] = memory(book)
    await receive(all[id], { ...message, owner: id }, monday, async () => accept)
  }
  return accounts(all)
}

it('新交接和旧批次都卡住，其余账号仍按原分钟逐个登记，停机只等待在途任务', async () => {
  const store = await simultaneous()
  at(evening * 60000)
  const opts = options()
  const enqueue = vi.fn(store.save)
  const load = vi.fn(
    async (_key: Address, _signal: AbortSignal) => new Promise<undefined>(() => {}),
  )
  const worker = startWorker(store, {
    ...opts,
    delivery: {
      pending: async () => [{ owner: 'other', batch: 'prior' }],
      enqueue,
      load,
      accept: vi.fn(),
      finish: vi.fn(),
    },
  })
  await vi.advanceTimersByTimeAsync(500)
  expect(enqueue).toHaveBeenCalledTimes(8)
  expect(new Set(enqueue.mock.calls.map(([id]) => id)).size).toBe(8)
  expect(load).toHaveBeenCalledTimes(2)
  expect(load.mock.calls[0]![0].batch).toBe('prior')
  const done = worker.stop()
  await vi.advanceTimersByTimeAsync(opts.timeoutMs)
  await done
  expect(load).toHaveBeenCalledTimes(2)
  expect(opts.failed).toHaveBeenCalledTimes(2)
  expect(opts.result).not.toHaveBeenCalled()
})

it.each([
  [0, 1, 0, 0, 8],
  [0, 1, 2, 30, 0],
  [45, 2, 2, 30, 0],
  [45, 3, 2, 30, 6],
  [45, 3, 3, 30, 0],
  [45, 3, 2, 6, 8],
])(
  '第 %i 秒启动，交接并发 %i，前 %i 人慢 %i 秒，限时内收到 %i 份',
  async (start, slots, slow, seconds, expected) => {
    const store = await simultaneous(1)
    const opts = options()
    const outbox = new Map<string, Address & { queuedRevision: number }>()
    const received = new Map<string, Received[]>()
    const blocked = new Set<string>()
    const enqueued = new Set<string>()
    at(evening * 60000 + start * 1000)
    const worker = startWorker(store, {
      ...opts,
      deliveryConcurrency: slots,
      delivery: {
        pending: async () => [...outbox.values()],
        async enqueue(owner, v, book, batch) {
          if (!(await store.save(owner, v, book))) return false
          if (Math.floor(Date.now() / 60000) === evening) enqueued.add(owner)
          outbox.set(owner, { owner, batch, queuedRevision: v + 1 })
          return true
        },
        async load({ owner }) {
          const row = outbox.get(owner)
          if (!row) return
          return {
            ...(await store.load(owner)),
            queuedRevision: row.queuedRevision,
            seen: false,
            received: received.get(owner) ?? [],
          }
        },
        async accept(packet, _rev, minute, _prior, _optional, signal) {
          if (blocked.size < slow) blocked.add(packet.owner)
          if (blocked.has(packet.owner))
            await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
          if (signal.aborted || minute !== Math.floor(Date.now() / 60000)) return false
          const list = received.get(packet.owner) ?? []
          received.set(packet.owner, [...list, receiptFor(packet, minute)])
          return true
        },
        async finish({ owner }) {
          return outbox.delete(owner)
        },
      },
    })
    await vi.advanceTimersByTimeAsync(120000)
    await worker.stop()
    expect(enqueued.size).toBe(8)
    expect(received.size).toBe(expected)
    for (const [owner, rows] of received)
      expect(rows).toMatchObject([{ owner, at: evening, positions: [1] }])
    expect(outbox.size).toBe(0)
    expect(opts.failed).toHaveBeenCalledTimes(seconds * 1000 >= opts.timeoutMs ? slow : 0)
    expect(opts.result).not.toHaveBeenCalled()
  },
)

it.each([1, 2])(
  '交接并发 %i，一人积压六批，其他账号不等六次超时，后续扫描也能接住新批次',
  async (slots) => {
    at(evening * 60000)
    const opts = options()
    const stuck = Array.from({ length: 6 }, (_, i) => ({ owner: 'slow', batch: String(i) }))
    const waiting = [...stuck, { owner, batch: 'first' }]
    const started: string[] = []
    const worker = startWorker(memory(), {
      ...opts,
      deliveryConcurrency: slots,
      delivery: {
        pending: async () => [...waiting],
        enqueue: vi.fn(),
        async load(key) {
          started.push(key.batch)
          if (key.owner === 'slow') return new Promise<undefined>(() => {})
          waiting.splice(
            waiting.findIndex((item) => item.batch === key.batch),
            1,
          )
          return undefined
        },
        accept: vi.fn(),
        finish: vi.fn(),
      },
    })
    await vi.advanceTimersByTimeAsync(30001)
    expect(started).toEqual(['0', 'first', '1'])
    waiting.push({ owner, batch: 'later' })
    await vi.advanceTimersByTimeAsync(slots === 1 ? 60000 : 30000)
    expect(started).toContain('later')
    const stop = worker.stop()
    await vi.advanceTimersByTimeAsync(opts.timeoutMs)
    await stop
    expect(started.filter((x) => /^\d/.test(x))).toEqual(
      slots === 1 ? ['0', '1', '2', '3'] : ['0', '1', '2'],
    )
  },
)

function accounts(all: Record<string, Store>): Store {
  return {
    load: (id) => all[id]!.load(id),
    save: (id, v, b) => all[id]!.save(id, v, b),
    async due(t, scope, versions) {
      return (await Promise.all(Object.values(all).map((s) => s.due(t, scope, versions)))).flat()
    },
    async pending() {
      return (await Promise.all(Object.values(all).map((s) => s.pending()))).flat()
    },
    async outages() {
      return (await Promise.all(Object.values(all).map((s) => s.outages()))).flat()
    },
  }
}

it('后一句收到明确停服时间，后台保留前句的重试机会，同服务另一账号正常办理', async () => {
  const until = monday + 4
  const initial = fresh()
  initial.facts.matters.push({
    id: 'art',
    title: '插画练习',
    due: null,
    done: false,
    remaining: null,
  })
  const a = memory(initial)
  const b = memory(fresh('other'))
  const store = accounts({ [owner]: a, other: b })
  await receive(
    store,
    { id: 'art', text: '插画练习不用再问了。', owner, focus: 'art' },
    monday,
    async () => null,
  )
  await receive(store, { ...message, owner: 'other' }, monday, async () => null)
  await receive(store, message, monday, async () => {
    throw new ModelUnavailable('flash', 1, until)
  })
  expect(await store.outages()).toEqual([{ owner, service: 'flash' }])
  const opts = options()
  const calls: string[] = []
  at(monday * 60000)
  const worker = startWorker(store, {
    ...opts,
    services: (id) => ({
      ask: Object.assign(
        async (_: string, input: string) => {
          calls.push(id)
          if (JSON.parse(input).本人这次说 === '插画练习不用再问了。')
            return { date: false, scope: 'current', follow: { kind: 'cancel' } }
          return accept
        },
        { service: 'flash' },
      ),
    }),
  })
  try {
    await vi.advanceTimersByTimeAsync(3 * 60000)
    expect(calls).toEqual(['other'])
    expect((await a.load(owner)).book.inbox[0]?.recovery).toBeUndefined()
    expect((await b.load('other')).book.inbox).toEqual([])
    await vi.advanceTimersByTimeAsync(60000)
    expect(calls[1]).toBe(owner)
    expect((await a.load(owner)).book.receipts[0]).toMatchObject({
      turn: { id: 'art' },
      requests: 2,
    })
    expect(opts.failed).not.toHaveBeenCalled()
  } finally {
    await worker.stop()
  }
})

it('监测索引报错、查状态卡住，其他账号照常履约，取消后不接纳迟到状态', async () => {
  const all: Record<string, Store> = { [owner]: memory() }
  await receive(all[owner]!, message, monday, async () => accept)
  const down = async () => {
    throw new ModelUnavailable('flash', 1)
  }
  for (const id of ['slow', 'ready']) {
    const s = memory(fresh(id))
    all[id] = s
    await receive(s, { ...message, owner: id }, monday, down)
    for (const t of [monday + 1, monday + 5]) await work(s, id, t, down)
  }
  const s = accounts(all)
  const opts = options()
  const error = Error('索引中断')
  const outages = vi.fn(s.outages).mockRejectedValueOnce(error)
  const aborted = vi.fn()
  const calls: string[] = []
  at((evening - 1) * 60000)
  const worker = startWorker(
    { ...s, outages },
    {
      ...opts,
      status: async (id, service, signal) => {
        calls.push(id)
        if (id === 'slow') {
          signal.addEventListener('abort', aborted)
          await new Promise((resolve) => setTimeout(resolve, 45000))
        }
        return { owner: id, service, epoch: 1, at: evening }
      },
    },
  )
  await vi.advanceTimersByTimeAsync(1)
  for (let i = 0; i < 50; i++) worker.notify()
  await vi.advanceTimersByTimeAsync(59998)
  expect(opts.scanFailed.mock.calls).toEqual([['outages', error]])
  expect(outages).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(100)
  expect(calls).toEqual(['slow'])
  expect(opts.result.mock.calls.map(([r]) => r.owner)).toEqual([owner])
  await vi.advanceTimersByTimeAsync(46000)
  await worker.stop()
  expect(aborted).toHaveBeenCalledOnce()
  expect(calls).toEqual(['slow', 'ready'])
  expect(opts.failed.mock.calls).toEqual([
    ['slow', expect.objectContaining({ message: '后台服务响应超时' })],
  ])
  expect((await s.load('slow')).book.modelReady).toBeUndefined()
  expect((await s.load('ready')).book.receipts).toHaveLength(1)
  expect(outages).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('二十人同一分钟要问，空出位置就接下一人，不等下一次定时检查', async () => {
  const all: Record<string, Store> = {}
  for (let i = 0; i < 20; i++) {
    const id = 'student-' + i
    all[id] = memory(fresh(id))
    await receive(all[id], { ...message, owner: id }, monday, async () => accept)
  }
  at(evening * 60000 - 100)
  const opts = options()
  const s = accounts(all)
  const due = vi.fn(s.due)
  const worker = startWorker({ ...s, due }, opts)
  await vi.advanceTimersByTimeAsync(60000)
  await worker.stop()
  expect(opts.failed.mock.calls).toEqual([])
  expect(opts.result.mock.calls.map(([r]) => r.owner).sort()).toEqual(Object.keys(all).sort())
  for (const id of Object.keys(all))
    expect((await s.load(id)).book.state.contacts.map((c) => c.at)).toEqual([evening])
  expect(due.mock.calls.length / 2).toBeLessThanOrEqual(30)
})

it('十九个账号等待查证，最后一人的到点询问不被拖延', async () => {
  const all: Record<string, Store> = {}
  for (let i = 0; i < 19; i++) {
    const id = 'lookup-' + i
    const s = memory(blank(id))
    for (const event of [coverage, assessment, task]) await feed(s, event, monday, id)
    all[id] = s
  }
  const last = memory()
  await receive(last, message, monday, async () => accept)
  all[owner] = last
  const s = accounts(all)
  const due = vi.fn(s.due)
  const load = vi.fn(s.load)
  const opts = options()
  const calls: string[] = []
  at(evening * 60000)
  const worker = startWorker(
    { ...s, due, load },
    {
      ...opts,
      services: (id) => ({
        ask: async () => null,
        lookup: async () => {
          calls.push(id)
          return new Promise<never>(() => {})
        },
      }),
    },
  )
  await vi.advanceTimersByTimeAsync(59999)
  const sent = (await last.load(owner)).book.state.contacts.map((c) => c.at)
  await vi.advanceTimersByTimeAsync(300001)
  const stopping = worker.stop()
  await vi.advanceTimersByTimeAsync(30000)
  await stopping
  expect(load.mock.calls.length).toBeLessThanOrEqual(160)
  expect(due.mock.calls.length).toBeLessThanOrEqual(80)
  expect(opts.failed.mock.calls).toEqual([])
  expect(opts.scanFailed.mock.calls).toEqual([])
  expect(sent).toEqual([evening])
  expect(opts.result.mock.calls.map(([r]) => r.owner)).toEqual([owner, ...calls])
  expect(calls).toHaveLength(13)
  expect(new Set(calls).size).toBe(calls.length)
})

it('同一分钟已经核对过的账号，查证排队期间收到新改期也能立即提醒', async () => {
  const a = memory(blank('other')),
    b = memory(blank())
  for (const event of [coverage, assessment, task]) {
    await feed(a, event, monday, 'other')
    await feed(b, event)
  }
  const opts = options()
  const s = accounts({ other: a, [owner]: b })
  const load = vi.fn(s.load)
  at(monday * 60000)
  const worker = startWorker(
    { ...s, load },
    {
      ...opts,
      services: () => ({
        ask: async () => null,
        lookup: () => new Promise<never>(() => {}),
      }),
    },
  )
  await vi.advanceTimersByTimeAsync(11000)
  expect(load.mock.calls.filter(([id]) => id === owner)).toHaveLength(1)
  expect(opts.result).not.toHaveBeenCalled()
  await feed(b, sample)
  await feed(b, { ...sample, revision: 2, due: monday + 60 })
  worker.notify()
  await vi.advanceTimersByTimeAsync(1)
  expect(opts.result.mock.calls.map(([r]) => r.owner)).toEqual([owner])
  expect((await b.load(owner)).book.state.contacts).toMatchObject([
    { at: monday, text: expect.stringContaining('16:00') },
  ])
  const stopping = worker.stop()
  await vi.advanceTimersByTimeAsync(30000)
  await stopping
  expect(opts.failed.mock.calls).toEqual([])
  expect(opts.scanFailed.mock.calls).toEqual([])
})

it.each([false, true])('到点查询连续两次失败，恢复时重新核对期间的撤回 %s', async (cancel) => {
  const s = memory()
  await receive(s, message, monday, async () => accept)
  const opts = options()
  const error = Error('查询中断')
  const due = vi.fn(s.due).mockRejectedValueOnce(error).mockRejectedValueOnce(error)
  at(evening * 60000 - 1000)
  const worker = startWorker({ ...s, due }, opts)
  await vi.advanceTimersByTimeAsync(1000)
  expect(opts.scanFailed.mock.calls).toEqual([
    ['wake', error],
    ['wake', error],
  ])
  if (cancel)
    await receive(s, { ...message, id: 'cancel', text: '今晚不用问了。' }, evening, async () => ({
      scope: 'current',
      date: false,
      follow: { kind: 'cancel' },
    }))
  for (let i = 0; i < 50; i++) worker.notify()
  await vi.advanceTimersByTimeAsync(9999)
  expect(due).toHaveBeenCalledTimes(2)
  expect(opts.result).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(20001)
  await worker.stop()
  expect(opts.failed.mock.calls).toEqual([])
  expect(opts.result).toHaveBeenCalledTimes(cancel ? 0 : 1)
  expect((await s.load(owner)).book.state.contacts.map((c) => c.at)).toEqual(
    cancel ? [] : [evening],
  )
  expect(vi.getTimerCount()).toBe(0)
})

it('收件索引读取失败，不重发已履行的询问，下一轮继续另一人的收件', async () => {
  const a = memory(),
    b = memory(fresh('other'))
  await receive(a, message, monday, async () => accept)
  await receive(b, { ...message, owner: 'other' }, evening - 1, async () => null)
  const s = accounts({ [owner]: a, other: b })
  const opts = options()
  const error = Error('收件索引暂不可用')
  const due = vi.fn(s.due).mockImplementationOnce(s.due).mockRejectedValueOnce(error)
  at(evening * 60000)
  const worker = startWorker({ ...s, due }, opts)
  await vi.advanceTimersByTimeAsync(9999)
  expect(opts.scanFailed.mock.calls).toEqual([['work', error]])
  expect(opts.result.mock.calls.map(([r]) => r.owner)).toEqual([owner])
  await vi.advanceTimersByTimeAsync(20001)
  await worker.stop()
  expect(opts.failed.mock.calls).toEqual([])
  expect(opts.result.mock.calls.map(([r]) => [r.owner, r.kind])).toEqual([
    [owner, 'contact'],
    ['other', 'receipt'],
  ])
  expect((await b.load('other')).book.inbox).toEqual([])
})

it('慢查证占满常规位置，两人的约定照常履行，超时后不采纳迟到的答复', async () => {
  const first = memory(blank())
  const second = memory(fresh('other'))
  for (const event of [coverage, assessment, task]) await feed(first, event)
  const { book, revision } = await first.load(owner)
  book.facts.matters.push({ id: 'art', title: '插画练习', due: null, remaining: null, done: false })
  await first.save(owner, revision, book)
  await receive(first, { ...message, focus: 'art' }, monday, async () => accept)
  await receive(second, { ...message, owner: 'other' }, monday, async () => accept)
  const s = accounts({ [owner]: first, other: second })
  const calls: string[] = []
  const opts = options()
  const aborted = vi.fn()
  at(evening * 60000 - 1500)
  const worker = startWorker(s, {
    ...opts,
    services: (id) => ({
      ask: async () => null,
      lookup: async (q, signal) => {
        calls.push(id)
        signal.addEventListener('abort', aborted)
        await new Promise((resolve) => setTimeout(resolve, 40000))
        return response(q, evening)
      },
    }),
  })
  await vi.advanceTimersByTimeAsync(42000)
  await worker.stop()
  expect(calls).toEqual([owner])
  expect(aborted).toHaveBeenCalledOnce()
  expect(opts.failed.mock.calls).toEqual([])
  for (const id of [owner, 'other']) {
    const { book } = await s.load(id)
    expect(book.state.contacts.filter((c) => c.checkIn).map((c) => c.at)).toEqual([evening])
    expect(opts.result.mock.calls.filter(([r]) => r.owner === id).map(([r]) => r.text)).toEqual(
      book.state.contacts.map((c) => c.text),
    )
  }
  const school = (await first.load(owner)).book.school!
  expect(school.attempts).toMatchObject([{ result: 'unavailable' }])
  expect(school.samples).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

it('模型挂住，其他账号在有限等待后继续，迟到的判断不能写回', async () => {
  const a = memory(),
    b = memory(fresh('other'))
  await receive(a, message, monday, async () => null)
  await receive(b, { ...message, owner: 'other' }, monday, async () => null)
  const opts = options()
  const calls: string[] = []
  const aborted = vi.fn()
  at((monday + 1) * 60000)
  const worker = startWorker(accounts({ [owner]: a, other: b }), {
    ...opts,
    services: (id) => ({
      ask: async (_, __, signal) => {
        calls.push(id)
        if (id === owner) {
          signal.addEventListener('abort', aborted)
          await new Promise((resolve) => setTimeout(resolve, 45000))
        }
        return accept
      },
    }),
  })
  await vi.advanceTimersByTimeAsync(50000)
  await worker.stop()
  expect(calls).toEqual([owner, 'other'])
  expect(aborted).toHaveBeenCalledOnce()
  expect((await b.load('other')).book.receipts[0]?.outcome.kind).toBe('add')
  expect((await a.load(owner)).book).toMatchObject({ receipts: [], inbox: [{ requests: 2 }] })
  expect(opts.result.mock.calls.map(([r]) => r.owner)).toEqual(['other'])
  expect(opts.failed.mock.calls).toEqual([
    [owner, expect.objectContaining({ message: '后台服务响应超时' })],
  ])
})

it('索引尚未返回时停机，不领取新任务，重新启动后仍会履约', async () => {
  const s = memory()
  await receive(s, message, monday, async () => accept)
  const opts = options()
  at(evening * 60000)
  const worker = startWorker(s, opts)
  await worker.stop()
  worker.notify()
  expect(opts.result).not.toHaveBeenCalled()
  expect(await s.due(evening)).toEqual([owner])
  const next = startWorker(s, opts)
  await vi.advanceTimersByTimeAsync(1)
  await next.stop()
  expect(opts.result).toHaveBeenCalledOnce()
  expect(await s.due(evening)).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

it('写入发生在扫描中间，重复通知合并，不能漏掉本次变化', async () => {
  const s = memory()
  const opts = options()
  let scans = 0
  at(monday * 60000)
  const worker = startWorker(
    {
      ...s,
      async due(now, scope) {
        const found = await s.due(now, scope)
        if (scope === 'work' && ++scans === 1) {
          await receive(s, message, monday - 1, async () => null)
          for (let n = 0; n < 50; n++) worker.notify()
        }
        return found
      },
    },
    opts,
  )
  await vi.advanceTimersByTimeAsync(100)
  await worker.stop()
  expect(scans).toBe(2)
  expect(opts.result.mock.calls.map(([r]) => r.kind)).toEqual(['receipt'])
  expect(opts.failed.mock.calls).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})
