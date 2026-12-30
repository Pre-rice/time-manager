import { expect, it, vi } from 'vitest'
import {
  receiveLegacy as receive,
  restoreSubmission,
  resume,
  wake,
  wakeAt,
  type Store,
} from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { campusBook, lab } from './campus'
import { evening, memory, monday } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { keep, setup } from './interruption'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { at } from './week'

const saved = async (s: Store) => (await s.load(owner)).book
const base = { alerts: [], dialogue: '闲谈' }
const camera = { id: 1, change: '停止准备', quote: '相机别查了', name: '相机' }
const maintain = { id: 1, decision: '照旧', quote: '论文照旧', name: '论文' }
const mixed = { ...base, alerts: [maintain], dialogue: '其他' }
const pause = '今天别提醒我交论文了'
const muted = { ...base, alerts: [{ id: 1, decision: '今天暂停', quote: pause, name: '论文' }] }
const none = { scope: 'other', date: false, follow: { kind: 'none' } }

it('三门课两份查阅也只读一次闲谈，不给模型看无关的交代或询问', async () => {
  const store = await campusBook()
  const model = vi.fn(async (_: string, i: string) => {
    expect(i).not.toMatch(/冬令营|相机|读书报告/)
    expect(JSON.parse(i).提交提醒).toHaveLength(3)
    return base
  })
  const r = await receive(store, say('今天午饭吃什么好？'), monday, model)
  expect(r.outcome.kind).toBe('none')
  expect(model).toHaveBeenCalledTimes(1)
  expect(r.alerts?.map((a) => a.decision)).toEqual(['等待', '等待', '等待'])
})

it('大清单里模型给整组照旧也不能放行没逐项核实的作业', async () => {
  const store = await campusBook()
  const r = await receive(store, say(pause), monday, async () => ({ ...muted, others: '照旧' }))
  expect(r.alerts?.map((a) => a.decision)).toEqual(['今天暂停', '等待', '等待'])
})

it('分别核实提醒和查阅，维持原话不再交给普通对话。重放不再判断，也不重复执行', async () => {
  const store = await campusBook()
  const writes: string[] = []
  const observed: Store = {
    ...store,
    async save(id, version, b) {
      const first = b.inbox[0]
      writes.push(first ? (first.alerts ? '提醒' : '原话') + (first.requests ?? 0) : '回执')
      return store.save(id, version, b)
    },
  }
  const model = vi.fn(async (_: string, i: string) =>
    JSON.parse(i).提交提醒
      ? mixed
      : { items: [camera, { id: 2, change: '没有改变', quote: keep }] },
  )
  const first = await receive(observed, say(keep), monday, model)
  expect(await receive(observed, say(keep), monday + 1, model)).toEqual(first)
  expect(writes).toEqual(['原话0', '原话1', '提醒1', '提醒2', '回执'])
  expect(model).toHaveBeenCalledTimes(2)
  expect(first.alerts?.map((a) => a.decision)).toEqual(['照旧', '等待', '等待'])
  expect((await saved(store)).preparations?.map((j) => j.step.kind)).toEqual(['end', 'read'])
})

it('即使误报闲聊，已点名的进度仍单独判断，不借用停查原话', async () => {
  const store = await campusBook()
  const report = '计算机网络 · 实验报告我交了'
  const model = vi.fn(async (_: string, i: string) => {
    if (JSON.parse(i).提交提醒) return { ...mixed, alerts: [], dialogue: '闲谈' }
    if (JSON.parse(i).在办委托)
      return { items: [camera, { id: 2, change: '没有改变', quote: JSON.parse(i).本人这次说 }] }
    expect(JSON.parse(i).本人这次说).toBe(report)
    return { scope: 'current', date: false, follow: { kind: 'report', status: 'submitted' } }
  })
  await receive(store, say(report + '，相机别查了。'), monday, model)
  const b = await saved(store)
  expect(b.facts.progress).toMatchObject([{ matterId: matterId(lab), status: 'submitted' }])
  expect(b.preparations![0]?.step.kind).toBe('end')
  expect(model).toHaveBeenCalledTimes(3)
})

it('含引语的撤回建议单独复核，室友的建议不能解除查阅', async () => {
  const store = await campusBook()
  const text = '室友说“相机别查了”，我没同意。'
  const model = vi.fn(async (_: string, i: string) => {
    const input = JSON.parse(i)
    if (input.提交提醒) return { ...mixed, alerts: [] }
    if (input.在办委托)
      return { items: [1, 2].map((id) => ({ id, change: '没有改变', quote: text })) }
    return none
  })
  expect((await receive(store, say(text), monday, model)).outcome.kind).toBe('none')
  expect(model).toHaveBeenCalledTimes(3)
  expect((await saved(store)).preparations!.every((j) => j.step.kind === 'read')).toBe(true)
})

it('两份候选编号冲突，保留核实过的提醒，恢复只补判其余部分', async () => {
  const store = await campusBook()
  const r = await receive(store, say(keep), monday, async (_, i) =>
    JSON.parse(i).提交提醒 ? mixed : { items: [camera, camera] },
  )
  expect(r.outcome.kind).toBe('invalid')
  const pending = await saved(store)
  expect(pending.inbox[0]?.alerts?.[0]?.decision).toBe('照旧')
  expect(pending.preparations![0]?.step.kind).toBe('read')
  const restarted = memory(pending)
  const receipt = await resume(restarted, owner, monday + 1, async (_, i) => {
    const input = JSON.parse(i)
    expect(input.提交提醒).toBeUndefined()
    if (input.在办委托) return { items: [camera, { id: 2, change: '没有改变', quote: keep }] }
    return none
  })
  expect(receipt?.reply).toContain('已停止')
})

it('并发处理中，只能沿用自己先保存的判断。另一进程先写入则必须重新核对查阅', async () => {
  const store = await campusBook()
  const model = vi.fn(async (_: string, i: string) => {
    const input = JSON.parse(i)
    if (input.提交提醒) {
      const { book, revision } = await store.load(owner)
      const head = book.inbox[0]!
      head.alerts = head.targets!.map((t) => ({ ...t, decision: '等待', quote: keep }))
      expect(await store.save(owner, revision, book)).toBe(true)
      return mixed
    }
    if (input.在办委托)
      return { items: [1, 2].map((id) => ({ id, change: '没有改变', quote: keep })) }
    return none
  })
  const r = await receive(store, say(keep), monday, model)
  expect(r.alerts![0]!.decision).toBe('等待')
  expect(model).toHaveBeenCalledTimes(3)
  expect((await saved(store)).preparations![0]?.step.kind).toBe('read')
})

it('按本人当地日界恢复，跨过静默时段再提醒。过期回执不能再解除暂停', async () => {
  const store = await setup(false)
  await receive(store, say(pause), monday, async () => muted)
  await feed(store, { ...sample, revision: 2, due: at(3, 18) })
  const b = await saved(store)
  expect(b.facts.stoppedSubmissions?.[0]?.until).toBe(at(2, 0))
  b.facts.quietUntil = at(2, 8)
  const restarted = memory(b)
  expect(await wake(restarted, owner, monday)).toBeUndefined()
  expect(wakeAt(await saved(restarted))).toBeLessThanOrEqual(at(2, 0))
  expect(await wake(restarted, owner, at(2, 0))).toBeUndefined()
  expect(await restoreSubmission(restarted, owner, 'change', matterId(task), at(2, 0))).toBe(false)
  expect(await wake(restarted, owner, at(2, 8))).toContain('期末论文')
  expect(await wake(restarted, owner, at(2, 9))).toBeUndefined()
})

it.each(['已交', '撤销许可'])('暂停结束不强行补发，仍核对最新事实 %s', async (change) => {
  const store = await setup(false)
  await receive(store, say(pause), monday, async () => muted)
  await feed(store, { ...sample, revision: 2, due: at(3, 18), submitted: change === '已交' })
  if (change === '撤销许可') await feed(store, { ...coverage, revision: 2, warn: null })
  expect(await wake(store, owner, at(2, 8))).toBeUndefined()
})

it.each([pause, '论文先别提醒了', '论文暂时别提醒我'])(
  '暂时停联不能误存为永久 %s',
  async (quote) => {
    const store = await setup(false)
    await receive(store, say(quote), monday, async () => ({
      alerts: [{ id: 1, decision: '停止', name: '论文', quote }],
    }))
    const b = await saved(store)
    expect(b.facts.stoppedSubmissions).toBeUndefined()
    expect(b.inbox).toHaveLength(1)
  },
)

it.each([
  ['还没写完，明晚照常问我交没交。', 'finished'],
  ['写完了但还没交。', 'submitted'],
  ['你打算什么时候问我交没交？', 'submitted'],
] as const)('不能把否定和正反问句当作进度，从而提前结束询问 %s', async (text, status) => {
  const store = await campusBook()
  const r = await receive(store, say('读书报告' + text), monday, async (_, i) => {
    if (JSON.parse(i).提交提醒) return { ...base, dialogue: '仅进度询问' }
    return { scope: 'current', date: false, follow: { kind: 'report', status } }
  })
  expect(r.outcome.kind).toBe('none')
  const b = await saved(store)
  expect(b.facts.progress ?? []).toEqual([])
  expect(b.facts.checkIns).toMatchObject([{ topic: 'submitted', start: evening }])
})

it('模型把读书报告的询问错指向读书笔记，原话仍能取消询问，不能停掉课程提醒', async () => {
  const store = await campusBook()
  const text = '读书报告明晚不用问了。'
  const r = await receive(store, say(text), monday, async (_, i) => {
    const input = JSON.parse(i)
    if (input.提交提醒)
      return {
        alerts: [{ id: 3, decision: '今天暂停', quote: '读书报告明晚不用问了', name: '读书报告' }],
        dialogue: '仅进度询问',
      }
    expect(input.本人这次说).toBe(text)
    return { scope: 'current', date: false, follow: { kind: 'cancel' } }
  })
  expect(r.outcome.kind).toBe('stop')
  expect(r.alerts?.every((c) => c.decision === '等待')).toBe(true)
  const b = await saved(store)
  expect(b.facts.checkIns).toEqual([])
  expect(b.facts.stoppedSubmissions).toBeUndefined()
})

it('时间说明与当日暂停被一起摘录，后面的交代仍逐字交给对话判断', async () => {
  const store = await campusBook()
  const quote = pause + '，明天照旧。'
  const r = await receive(store, say(quote + '其他课照常。'), monday, async (_, i) => {
    const input = JSON.parse(i)
    if (input.提交提醒)
      return { alerts: [{ id: 1, decision: '今天暂停', quote, name: '论文' }], dialogue: '其他' }
    expect(input.本人这次说).toBe('明天照旧。其他课照常。')
    if (input.在办委托)
      return { items: [1, 2].map((id) => ({ id, change: '没有改变', quote: input.本人这次说 })) }
    return none
  })
  expect(r.alerts?.[0]).toMatchObject({ quote: pause, decision: '今天暂停', until: at(2, 0) })
})

it('收到今天暂停的判断时已跨日，保留原日界，回执说明已经过期', async () => {
  const store = await setup(false)
  let minute = at(1, 23, 59)
  const r = await receive(
    store,
    say(pause),
    minute,
    async () => {
      minute = at(2, 0)
      return muted
    },
    () => minute,
  )
  expect(r.alerts?.[0]?.until).toBe(minute)
  expect(r.reply).toContain('暂停时段已过')
  expect((await saved(store)).facts.stoppedSubmissions).toBeUndefined()
})

it('跨日才恢复一条昨天的暂停，不会顺延成今天也不提醒', async () => {
  const store = await setup(false)
  await receive(store, say(pause), monday, async () => null)
  const result = await resume(store, owner, at(2, 8), async () => muted)
  expect(result?.reply).toContain('暂停时段已过')
  expect((await saved(store)).facts.stoppedSubmissions).toBeUndefined()
})

it('提醒以外的字段损坏，仍可先保存提醒。补判使用完整委托，不凭缺省值继续查阅', async () => {
  const store = await campusBook()
  const r = await receive(store, say(keep), monday, async (_, i) => {
    const input = JSON.parse(i)
    if (input.提交提醒) return { ...mixed, dialogue: null }
    if (input.在办委托) {
      expect((await saved(store)).inbox[0]?.alerts?.[0]?.decision).toBe('照旧')
      return { items: [camera, { id: 2, change: '没有改变', quote: keep }] }
    }
    return none
  })
  expect(r.reply).toContain('已停止')
})

it('另一项查阅在模型返回前已经结束，不能把旧编号套在剩下的委托上', async () => {
  const store = await campusBook()
  const model = vi.fn(async (_: string, i: string) => {
    const input = JSON.parse(i)
    if (input.提交提醒) {
      const { book, revision } = await store.load(owner)
      book.preparations!.shift()
      book.facts.version++
      expect(await store.save(owner, revision, book)).toBe(true)
      return mixed
    }
    if (input.在办委托) {
      expect(input.在办委托).toMatchObject([{ id: 1, 事项: '冬令营' }])
      return { items: [{ id: 1, change: '没有改变', quote: keep }] }
    }
    return none
  })
  const r = await receive(store, say(keep), monday, model)
  expect(r.outcome.kind).toBe('none')
  expect(model).toHaveBeenCalledTimes(3)
  expect((await saved(store)).preparations![0]?.step.kind).toBe('read')
})

it.each(['没有改变', '只查不说'])(
  '只补核没证据的维持。补核为%s，停查和进度一起提交或一起等待',
  async (change) => {
    const store = await campusBook()
    const report = '计算机网络 · 实验报告我刚交了'
    const text = report + '，相机就不用再查了。'
    const model = vi.fn(async (_: string, i: string) => {
      const input = JSON.parse(i)
      if (input.提交提醒)
        return {
          alerts: [{ id: 2, decision: '等待', quote: report, name: '计算机网络 · 实验报告' }],
        }
      if (input.在办委托)
        return {
          items: [
            { ...camera, quote: '相机就不用再查了。' },
            { id: 2, change: '没有改变', quote: '冬令营', name: null },
          ],
        }
      if (input.当前准备的本人交代) {
        expect(input.当前事项).toBe('冬令营')
        expect(input.本人这次说).toBe(text)
        return { change, quote: text }
      }
      expect(input.本人这次说).toBe(report)
      return { scope: 'current', date: false, follow: { kind: 'report', status: 'submitted' } }
    })
    await receive(store, say(text), monday, model)
    const b = await saved(store)
    const resolved = change === '没有改变'
    expect(model).toHaveBeenCalledTimes(resolved ? 4 : 3)
    expect(b.inbox).toHaveLength(resolved ? 0 : 1)
    expect(b.preparations!.map((j) => j.step.kind)).toEqual([resolved ? 'end' : 'read', 'read'])
    expect(b.facts.progress ?? []).toMatchObject(
      resolved ? [{ matterId: matterId(lab), status: 'submitted' }] : [],
    )
  },
)

const revise = '读书报告明晚改问我写完没有，时间不用变。'
const retopic = {
  scope: 'current',
  date: false,
  follow: { kind: 'retopic', topic: 'finished', quote: '改问我写完没有' },
}
it.each(['已到时间', '约定已变化'])('延迟恢复不把改问套在变化后的约定上 %s', async (reason) => {
  const store = await campusBook()
  const turn = { ...say(revise), focus: 'book' }
  await receive(store, turn, monday, async () => null)
  const b = await saved(store)
  if (reason === '约定已变化') {
    b.facts.checkIns![0]!.id = 'another'
    b.facts.version++
  }
  const restarted = memory(b)
  const r = await resume(
    restarted,
    owner,
    reason === '已到时间' ? evening : monday + 1,
    async () => retopic,
  )
  expect(r?.outcome.kind).toBe('clarify')
  expect((await saved(restarted)).facts.checkIns?.[0]?.topic).toBe('submitted')
})

it('只换询问内容，沿用原来一次询问及其停止条件。实际到点只问新问题', async () => {
  const b = await saved(await campusBook())
  b.facts.checkIns![0]!.stop = 'submitted'
  const store = memory(b)
  const r = await receive(store, { ...say(revise), focus: 'book' }, monday, async () => retopic)
  expect(r.reply).toContain('时间不变')
  expect((await saved(store)).facts.checkIns).toMatchObject([
    { id: 'ask', start: evening, end: evening + 90, topic: 'finished', stop: 'submitted' },
  ])
  const sent = await wake(store, owner, evening)
  expect(sent).toContain('读书报告」做完了吗')
  expect(await wake(store, owner, evening + 1)).toBeUndefined()
})

it.each(['室友说“改问我写完没有”。', '不要改问我写完没有。', '只是换个时间。'])(
  '改问的引文不能缺失、被否定或来自转述 %s',
  async (text) => {
    const store = await campusBook()
    const r = await receive(store, { ...say(text), focus: 'book' }, monday, async () => retopic)
    expect(r.outcome.kind).toBe('clarify')
    expect((await saved(store)).facts.checkIns?.[0]?.topic).toBe('submitted')
  },
)
