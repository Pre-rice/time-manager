import { expect, it, vi } from 'vitest'
import {
  receiveLegacy as receive,
  restoreSubmission,
  resume,
  wake,
  type Store,
} from '../../src/agent-core/durable'
import type { Ask } from '../../src/agent-core/agreements'
import { assess } from '../../src/agent-core/availability'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { matterId } from '../../src/agent-core/evidence'
import { memory } from './direct'
import { feed, coverage, task, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { release } from './preparation'
import {
  advance,
  afterStart,
  ambiguous,
  interrupt,
  keep,
  mixed,
  now,
  setup,
  stop,
} from './interruption'

const keepItem = { id: 1, decision: '照旧', quote: '论文照旧', name: '论文' }
const review =
  (decision: string, quote: string, name = '论文') =>
  async () => ({ alerts: [{ id: 1, decision, quote, name }] })
const same = async () => ({ alerts: [keepItem] })
const withdraw = review('停止', stop.slice(0, -1))
const saved = async (store: Store) => (await store.load(owner)).book
const restart = async (store: Store) => memory(JSON.parse(JSON.stringify(await saved(store))))
const finish = async (_: string, i: string) => {
  const input = JSON.parse(i)
  if (input.提交提醒) throw Error('不重复判断提醒')
  if (!input.在办委托) return { scope: 'other', date: false, follow: { kind: 'none' } }
  const quote = input.本人这次说
  return {
    items: [
      quote.includes('相机别查了')
        ? { id: 1, change: '停止准备', quote: '相机别查了', name: '相机' }
        : { id: 1, change: '没有改变', quote },
      { id: 2, change: '没有改变', quote },
    ],
  }
}

it('改期无需等待其余判断。跨过最晚开始后恢复只停相机，不重复发或查', async () => {
  const initial = await setup()
  await interrupt(initial, keep, same)
  const store = await restart(initial)
  expect(await advance(store)).toEqual([[now, expect.stringContaining('12-15 18:00')]])
  const pending = await saved(store)
  expect(pending.state.readings).toEqual([])
  expect(assess(pending.facts, now).plan).toMatchObject({
    kind: 'feasible',
    latestStart: afterStart - 1,
  })
  const r = await resume(store, owner, afterStart, finish)
  expect(r?.reply).toContain('已停止')
  const b = await saved(store)
  expect(b.inbox).toEqual([])
  expect(b.preparations!.map((p) => p.step.kind)).toEqual(['end', 'read'])
  expect((await receive(store, say(keep), afterStart, finish)).reply).toBe(r?.reply)
  expect(await wake(store, owner, afterStart)).toBeUndefined()
  expect((await saved(store)).state.contacts).toHaveLength(1)
})

it('同时点名别的事项，停联仍跨过中断和后续改期，不动查阅权限', async () => {
  const store = await setup()
  await interrupt(store, mixed, withdraw)
  expect(await advance(store)).toEqual([])
  const restored = await restart(store)
  const r = await resume(restored, owner, afterStart, finish)
  expect(r?.reply).toContain('提交提醒和改期警示已停止')
  const b = await saved(restored)
  expect(b.facts.stoppedSubmissions).toEqual([{ matterId: matterId(task), turn: 'change' }])
  expect(b.preparations!.every((p) => p.step.kind === 'read')).toBe(true)
  expect(b.school!.courses[0]!.read).toEqual(coverage.read)
  await feed(
    restored,
    { ...sample, revision: 3, checked: afterStart, due: update.due - 30 },
    afterStart,
  )
  expect(await wake(restored, owner, afterStart)).toBeUndefined()
  expect((await saved(restored)).state.contacts).toEqual([])
})

it('后到的撤回也要挡住旧的维持结论，按序恢复前后都不发', async () => {
  const store = await setup()
  await interrupt(store, keep, same)
  await expect(receive(store, say(stop, 'next'), now, withdraw)).resolves.toMatchObject({
    outcome: { kind: 'queued' },
  })
  expect(await advance(store)).toEqual([])
  await resume(store, owner, afterStart, finish)
  expect(await wake(store, owner, afterStart)).toBeUndefined()
  expect((await resume(store, owner, afterStart, withdraw))?.reply).toContain('已停止')
  expect((await saved(store)).inbox).toEqual([])
})

const uncertain: [string, Ask][] = [
  [ambiguous, review('等待', ambiguous, '那个')],
  ['别按论文照旧。', same],
  ['论文。', review('停止', '论文。')],
  [mixed, review('无关', mixed, '短片拍摄')],
  [
    '短片拍摄照旧论文的提交提醒都取消。',
    review('无关', '短片拍摄照旧论文的提交提醒都取消。', '短片拍摄'),
  ],
  ['室友说“论文照旧”。', same],
  ['室友说“论文别提醒了”，我没同意。', review('照旧', '室友说“论文别提醒了”，我没同意。')],
  [keep, async () => null],
  [keep, async () => ({ alerts: [] })],
  [keep, async () => ({ alerts: [keepItem, keepItem] })],
  [stop, review('停止', '提醒都取消', '提醒')],
]
it.each(uncertain)('不明确、损坏或截取的判断不能放行或直接撤销 %s', async (text, answer) => {
  const store = await setup()
  await interrupt(store, text, answer)
  expect(await advance(store)).toEqual([])
  const b = await saved(store)
  expect(b.inbox).toHaveLength(1)
  expect(b.facts.stoppedSubmissions).toBeUndefined()
  expect(b.state.readings).toEqual([])
})

it('无关判断只给了一个字，不足以提前放行，但余下的对话还能处理', async () => {
  const store = await setup()
  const text = '不用继续查了。'
  const r = await receive(store, say(text), now, async (_, i) => {
    if (JSON.parse(i).提交提醒) return review('无关', text, '查')()
    expect((await saved(store)).inbox[0]?.alerts?.[0]?.decision).toBe('等待')
    return { items: [1, 2].map((id) => ({ id, change: '指向不明', quote: text })) }
  })
  expect(r.reply).toContain('冬令营')
  expect((await saved(store)).inbox).toEqual([])
  expect(await advance(store)).toHaveLength(1)
})

it.each(['短片拍摄', '相机'])('只谈另一个已知事项 %s 可以继续提醒', async (name) => {
  const store = await setup()
  const text = name + '别查了。'
  await interrupt(store, text, review('无关', text, name))
  expect(await advance(store)).toHaveLength(1)
})

it('核对时只给出本次原话中重合的提示词，不能凭近义改写放行', async () => {
  const store = await setup()
  const text = '相机别查了。'
  await interrupt(store, text, async (_, i) => {
    expect(JSON.parse(i).原话中可能的称呼).toEqual(['相机'])
    expect(i).not.toMatch(/冬令营|组长|短片拍摄/)
    return review('无关', text, '相机查找')()
  })
  expect(await advance(store)).toEqual([])
})

it.each(['授权', '标题', '静默', '已交'])('本次照旧不能绕过最新事实或偏好 %s', async (change) => {
  const store = await setup()
  await interrupt(store, keep, same)
  if (change === '授权') await feed(store, { ...coverage, revision: 2 }, now)
  if (change === '标题') await feed(store, { ...task, title: '结课论文', revision: 2 }, now)
  if (change === '静默') {
    const { book, revision } = await store.load(owner)
    book.facts.quietUntil = afterStart + 10
    book.facts.version++
    await store.save(owner, revision, book)
  }
  if (change === '已交') {
    await feed(store, { ...update, submitted: true }, now)
    expect(await wake(store, owner, now)).toBeUndefined()
  } else expect(await advance(store)).toEqual([])
})

it('自报已交即使被误判为取消，也不能丢掉进度或永久停联', async () => {
  const store = await setup(false)
  const text = '学术写作 · 期末论文已经交了'
  const result = await receive(store, say(text), now, async (_, i) => {
    if (JSON.parse(i).提交提醒) return review('停止', text)()
    expect(i).toContain(text)
    return { scope: 'current', date: false, follow: { kind: 'report', status: 'submitted' } }
  })
  expect(result.outcome.kind).toBe('report')
  const b = await saved(store)
  expect(b.facts.progress?.[0]?.status).toBe('submitted')
  expect(b.facts.stoppedSubmissions).toBeUndefined()
  expect(b.receipts[0]!.alerts![0]!.decision).toBe('等待')
})

it('判断中改期，不能声称已记下旧版本的进度', async () => {
  const store = await setup(false)
  const text = '学术写作 · 期末论文我写完了'
  const ask = vi.fn(async (_: string, i: string) => {
    if (JSON.parse(i).提交提醒) {
      await feed(store, update, now)
      return review('等待', text)()
    }
    return { scope: 'current', date: false, follow: { kind: 'report', status: 'finished' } }
  })
  const r = await receive(store, say(text), now, ask)
  expect(r.reply).toContain('还没记下')
  expect((await saved(store)).facts.progress ?? []).toEqual([])
  expect(ask).toHaveBeenCalledTimes(2)
})

it('只允许本人撤销当前这次停联，旧回执或已换版的许可不能重开', async () => {
  const store = await setup(false)
  const id = matterId(task)
  await receive(store, say(stop), now, withdraw)
  await feed(store, update, now)
  expect(await wake(store, owner, now)).toBeUndefined()
  expect(await restoreSubmission(store, owner, 'change', id, now)).toBe(true)
  expect(await wake(store, owner, now)).toContain('期末论文')
  await receive(store, say(stop, 'again'), now, withdraw)
  expect(await restoreSubmission(store, owner, 'change', id, now)).toBe(false)
  await feed(store, { ...coverage, revision: 2 }, now)
  expect(await restoreSubmission(store, owner, 'again', id, now)).toBe(false)
})

it('两项作业同时提前，只提醒本人明确保留的那一项，按编号而非返回顺序核对', async () => {
  const store = await setup()
  const assignmentId = '345'
  await feed(store, { ...task, assignmentId, title: '阅读摘要', exam: undefined })
  await feed(store, { ...sample, assignmentId })
  const quote = '摘要的提交提醒取消'
  await interrupt(store, '论文照旧，' + quote + '。', async () => ({
    alerts: [{ id: 2, decision: '停止', quote, name: '摘要' }, keepItem],
  }))
  await feed(store, { ...update, assignmentId }, now)
  const messages = await advance(store)
  expect(messages).toEqual([[now, expect.stringContaining('期末论文')]])
  expect(messages[0]![1]).not.toContain('阅读摘要')
  await resume(store, owner, afterStart, finish)
  expect((await saved(store)).facts.stoppedSubmissions).toEqual([
    { matterId: matterId({ ...task, assignmentId }), turn: 'change' },
  ])
})

it('两项作业共用简称，不能替本人决定停止哪篇论文', async () => {
  const store = await setup()
  const assignmentId = '345'
  await feed(store, { ...task, assignmentId, title: '课程论文', exam: undefined })
  await feed(store, { ...sample, assignmentId })
  const r = await receive(store, say(stop), now, async () => ({
    alerts: [
      { id: 1, decision: '停止', quote: stop, name: '论文' },
      { id: 2, decision: '无关', quote: stop, name: '论文' },
    ],
  }))
  expect(r.outcome.kind).toBe('invalid')
  expect(await advance(store)).toEqual([])
  expect((await saved(store)).facts.stoppedSubmissions).toBeUndefined()
})

it('沿用的提交提醒不解除同一事项的进度询问，按原提醒时间履行', async () => {
  const store = await setup()
  const start = now + 5
  await feed(
    store,
    {
      ...coverage,
      revision: 2,
      warn: null,
      reminder: { original: '提前提醒我交作业', lead: sample.due - start },
    },
    now,
  )
  const { book, revision } = await store.load(owner)
  book.facts.checkIns = [
    {
      id: 'check',
      matterId: matterId(task),
      original: '问我写完了没',
      start,
      end: start + 60,
      topic: 'finished',
      stop: 'none',
    },
  ]
  book.facts.version++
  await store.save(owner, revision, book)
  await interrupt(store, keep, same)
  expect(await wake(store, owner, now)).toBeUndefined()
  expect(await wake(store, owner, start)).toContain('期末论文')
  expect((await saved(store)).state.contacts.map((c) => !!c.alert)).toEqual([true])
  expect((await saved(store)).facts.checkIns![0]!.awaiting).toBe(true)
})

it('同一句停止论文提醒并提出新委托，确认只允许使用剩余原话', async () => {
  const store = await setup(false)
  const request = '帮我看看冬令营的要求，查到存着就好'
  const { outcome } = await receive(store, say(stop + request), now, async (_, i) =>
    JSON.parse(i).提交提醒
      ? withdraw()
      : { scope: 'current', date: false, follow: { kind: 'propose', notify: false } },
  )
  if (outcome.kind !== 'propose') throw Error('缺少新提议')
  expect(outcome.original).toBe(request)
  expect((await saved(store)).facts.stoppedSubmissions).toHaveLength(1)
  const approval = { turn: 'change', edition: '2027年', notify: false, limit: 3, proposal: outcome }
  expect(await confirmPreparation(store, owner, approval, now)).toBe(true)
  expect((await saved(store)).preparations![0]!.mandate).toEqual([request])
})

it('并发核对保存的首个判断生效，恢复不能再次推翻', async () => {
  const store = await setup()
  await interrupt(store, keep, async () => {
    await interrupt(store, keep, same)
    return review('等待', keep)()
  })
  await feed(store, update, now)
  const race = await Promise.all([wake(store, owner, release), wake(store, owner, release)])
  expect(race.filter(Boolean)).toHaveLength(1)
  expect((await saved(store)).inbox[0]!.alerts![0]!.decision).toBe('照旧')
})
