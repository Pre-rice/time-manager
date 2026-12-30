import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { deliverDue, receiveLegacy as receive, type Store } from '../../src/agent-core/durable'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { runWorker } from '../../src/agent-core/scanner'
import { serviceReady, work } from '../../src/agent-core/worker'
import { accept, evening, memory, message, monday } from './direct'
import { courses, morning } from './dialogue'
import { ordinary } from './overview'
import { period } from './week'

const { owner } = message
const start = evening - 1
const responses = {
  插画: { scope: 'other', date: false, follow: { kind: 'none' } },
  撤回: { scope: 'current', date: false, follow: { kind: 'cancel' } },
  改期: { scope: 'current', date: false, follow: { kind: 'time', timeQuote: '后天早上' } },
}
type Topic = keyof typeof responses

it('恢复索引读取失败且未设置观察端，正常履约后仍向调用方报告', async () => {
  const store = memory()
  await receive(store, message, monday, async () => accept)
  const error = Error('无法确认待交接清单')
  const enqueue = vi.fn(store.save)
  await expect(
    runWorker(store, {
      clock: () => evening,
      concurrency: 1,
      services: () => ({ ask: async () => accept }),
      next: async () => false,
      result: vi.fn(),
      failed: vi.fn(),
      delivery: {
        enqueue,
        pending: async () => {
          throw error
        },
        load: async () => undefined,
        accept: vi.fn(),
        finish: vi.fn(),
      },
    }),
  ).rejects.toBe(error)
  expect(enqueue).toHaveBeenCalledOnce()
})

async function interrupted(topic: Topic) {
  const b = courses()
  b.facts.matters.push({ id: 'art', title: '插画练习', due: null, done: false, remaining: null })
  const s = memory(b)
  await receive(s, message, monday, async () => accept)
  const next =
    topic === '插画'
      ? { owner, id: 'art', focus: 'art', text: '插画练习先放一放。' }
      : {
          ...message,
          id: 'later',
          text: topic === '撤回' ? '明晚不用再问了。' : '改到后天早上吧。',
        }
  const down = async () => {
    throw new ModelUnavailable('flash', 1)
  }
  await receive(s, next, monday, down)
  for (const t of [monday + 1, monday + 5]) await work(s, owner, t, down)
  await serviceReady(s, owner, 'flash', 1, start)
  return s
}

async function scan(s: Store, topic: Topic, delay: number, from = start) {
  let minute = from
  let release!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })
  const ask = vi.fn(async () => {
    if (minute < evening + delay) await slow
    return responses[topic]
  })
  const lookup = vi.fn(async (): Promise<never> => {
    throw Error('不应查阅')
  })
  const events: { kind: string; owner: string; text: string; at: number }[] = []
  const failed = vi.fn()
  await runWorker(s, {
    clock: () => minute,
    async next() {
      await setImmediate()
      minute++
      if (minute >= evening + delay) release()
      return minute <= (topic === '改期' ? morning : evening + 92)
    },
    concurrency: 1,
    services: () => ({ ask, lookup }),
    result: (value) => events.push({ ...value, at: minute }),
    failed,
  })
  expect(failed.mock.calls).toEqual([])
  expect(lookup).not.toHaveBeenCalled()
  expect(ask).toHaveBeenCalledTimes(1)
  const { book } = await s.load(owner)
  expect(book.inbox).toEqual([])
  expect(book.receipts.at(-1)?.requests).toBe(4)
  expect(events.filter((e) => e.kind === 'receipt')).toHaveLength(1)
  const sent = events.filter((e) => e.kind === 'contact')
  expect(sent.map((e) => e.at)).toEqual(book.state.contacts.map((c) => c.at))
  expect(sent.map((e) => 'batch' in e && e.batch)).toEqual(book.state.contacts.map((c) => c.batch))
  return sent
}

it.each([0, 1, 90])('慢判断在约定起点后 %i 分钟返回，串行等待与独立扫描对照', async (delay) => {
  for (const topic of ['插画', '撤回'] as const) {
    const serial = await interrupted(topic)
    let minute = start
    const ask = async () => {
      minute = evening + delay
      return responses[topic]
    }
    await work(serial, owner, minute, ask, () => minute)
    for (const id of await serial.due(minute, 'work')) await work(serial, id, minute, ask)
    const { book } = await serial.load(owner)
    expect(book.state.contacts.map((c) => c.at)).toEqual(
      topic === '插画' && delay < 90 ? [evening + delay] : [],
    )
    const sent = await scan(await interrupted(topic), topic, delay)
    expect(sent).toEqual(
      topic === '插画'
        ? [
            {
              kind: 'contact',
              owner,
              text: '「期末论文」做完了吗？',
              at: evening,
              batch: expect.any(String),
            },
          ]
        : [],
    )
  }
})

it('改期的判断在旧时段结束才返回，只在新时段询问', async () => {
  const sent = await scan(await interrupted('改期'), '改期', 90)
  expect(sent.map((e) => e.at)).toEqual([morning])
})

it('慢判断期间关闭主动联系或过期才启动扫描都不能询问', async () => {
  const base = await interrupted('插画')
  const s: Store = {
    ...base,
    async due(now, scope) {
      if (now === evening && scope === 'wake') {
        const { revision, book } = await base.load(owner)
        book.prefs.allowed = false
        await base.save(owner, revision, book)
      }
      return base.due(now, scope)
    },
  }
  expect(await scan(s, '插画', 90)).toEqual([])
  expect(await scan(await interrupted('插画'), '插画', 90, evening + 90)).toEqual([])
})

it('失效账号占满常规并发数，另一人仍在首轮履约且不用获取模型服务', async () => {
  const s = memory()
  await receive(s, message, monday, async () => accept)
  const attempts: string[] = []
  const results: string[] = []
  let tick = 0
  await runWorker(
    {
      ...s,
      async due(t, scope) {
        return ['失效账号', ...(await s.due(t, scope))]
      },
    },
    {
      clock: () => evening,
      next: async () => {
        await setImmediate()
        return ++tick < 3
      },
      services: (id) => {
        attempts.push(id)
        return { ask: async () => null }
      },
      result: (r) => results.push(r.owner + ' ' + tick),
      failed: (id) => results.push('失败 ' + id),
      concurrency: 1,
    },
  )
  expect(attempts).toEqual(Array(3).fill('失效账号'))
  expect(results.sort()).toEqual([owner + ' 0', ...Array(3).fill('失败 失效账号')])
})

it.each([0, 1, 90])(
  '一般回顾拖到起点后 %i 分钟才完成，不占用已约询问，也不重复回顾',
  async (delay) => {
    const b = ordinary()
    b.facts.windows = [period(2), period(4)]
    b.facts.bookings = []
    b.facts.matters.push({ id: 'art', title: '插画练习', due: null, done: false, remaining: null })
    const s = memory(b)
    await receive(s, { ...message, focus: 'art' }, monday, async () => accept)
    let minute = evening - 36
    let release!: () => void
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    const calls: number[] = []
    const events: string[] = []
    const failed = vi.fn()
    await runWorker(s, {
      clock: () => minute,
      concurrency: 1,
      services: () => ({
        ask: async () => {
          calls.push(minute - evening)
          await slow
          return { picks: [], reason: '保持安静' }
        },
      }),
      result: (r) => events.push([minute - evening, r.text].join(' ')),
      failed,
      async next() {
        await setImmediate()
        minute++
        if (minute >= evening + delay) release()
        return minute <= evening + 92
      },
    })
    expect(failed.mock.calls).toEqual([])
    expect(events).toEqual(['0 「插画练习」做完了吗？'])
    const { book } = await s.load(owner)
    expect(book.state.contacts.map((c) => c.at)).toEqual([evening])
    expect(book.state.readings).toEqual([])
    expect(calls).toEqual([-35, Math.max(31, delay + 1)])
    expect(book.overview?.attempts).toHaveLength(2)
  },
)

it.each(['撤回', '关闭联系', '另一个进程先问'])(
  '独立履约写入前发生%s，重新核对后不返回任何消息',
  async (mode) => {
    const s = memory()
    await receive(s, message, monday, async () => accept)
    const before = await s.load(owner)
    expect(await deliverDue(s, owner, () => evening - 1)).toBeUndefined()
    expect(await s.load(owner)).toEqual(before)
    const save = vi.fn(async () => {
      if (mode === '撤回') {
        await receive(
          s,
          { ...message, id: 'cancel', text: '别问了。' },
          evening,
          async () => responses.撤回,
        )
      } else if (mode === '关闭联系') {
        const { book, revision } = await s.load(owner)
        book.prefs.allowed = false
        await s.save(owner, revision, book)
      } else {
        expect(await deliverDue(s, owner, () => evening)).toContain('做完')
      }
      return false
    })
    expect(await deliverDue({ ...s, save }, owner, () => evening)).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(1)
    expect((await s.load(owner)).book.state.contacts).toHaveLength(
      Number(mode === '另一个进程先问'),
    )
  },
)

it('查到对话到期和领取之间已到询问时间，留给下一次唤醒，不能两边一起办', async () => {
  const s = await interrupted('插画')
  const ask = vi.fn(async () => responses.插画)
  const result = vi.fn()
  const failed = vi.fn()
  let minute = start
  await runWorker(
    {
      ...s,
      async due(now, scope) {
        if (scope === 'work') minute = evening
        return s.due(now, scope)
      },
    },
    {
      clock: () => minute,
      next: async () => false,
      services: () => ({ ask }),
      result,
      failed,
      concurrency: 1,
    },
  )
  expect([result, failed, ask].map((f) => f.mock.calls.length)).toEqual([0, 0, 0])
  expect(await s.due(evening)).toEqual([owner])
  expect((await s.load(owner)).book.inbox[0]?.requests).toBe(3)
})
