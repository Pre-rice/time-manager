import { expect, it, vi } from 'vitest'
import { wake } from '../../src/agent-core/durable'
import { initial, review, settle } from '../../src/agent-core/review'
import { assess } from '../../src/agent-core/availability'
import { advance } from './conditions'
import { fresh, memory, monday } from './direct'
import { paper } from './priorities'
import { at, period } from './week'

function semester() {
  const book = fresh()
  const { facts } = book
  facts.startWarning = {
    original: '提前一小时叫我，发现已经排不下就马上说。',
    timeZone: book.prefs.timeZone,
    onConflict: true,
  }
  facts.windows = [period(2), period(3)]
  facts.bookings = []
  facts.matters[1]!.due = at(2, 21)
  return book
}

it('应交提前后两件事只能争同一个晚上。给出两种选择，不代选、不重复催', async () => {
  const store = memory(semester())
  const ask = vi.fn()
  expect(await wake(store, 'student', monday, ask)).toBeUndefined()
  const { book, revision } = await store.load('student')
  book.facts.matters[0] = paper({ due: at(2, 20, 40) })
  book.facts.version++
  await store.save('student', revision, book)
  const text = await wake(store, 'student', monday + 1, ask)
  expect(text).toContain('没法全排下')
  expect(text).toMatch(/期末论文[^。]*19:10/)
  expect(text).toMatch(/演示[^。]*19:30/)
  expect(text).toContain('eLearning 应交时间为 2026-12-15 20:40')
  const second = await store.load('student')
  second.book.facts.matters.reverse()
  second.book.facts.version++
  await store.save('student', second.revision, second.book)
  expect(await wake(store, 'student', monday + 2, ask)).toBeUndefined()
  expect(await wake(store, 'student', at(2, 20), ask)).toBeUndefined()
  expect(ask).not.toHaveBeenCalled()
  const saved = (await store.load('student')).book
  expect(saved.state.contacts).toHaveLength(1)
  expect(saved.facts.bookings).toEqual([])
  expect(saved.facts.matters.every((m) => !m.done)).toBe(true)
})

it('入口提前关闭，论文单独也放不下，仍保住另一件事的最晚起点', async () => {
  const book = semester()
  book.facts.matters[0] = paper({ lock: at(2, 20) })
  const store = memory(book)
  const text = await wake(store, 'student', at(2, 18, 25))
  expect(text).toMatch(/连续 90 分钟.*最长.*60 分钟/)
  expect(text).toContain('入口比应交时间更早关闭')
  expect(text).toMatch(/演示.*19:30/)
  expect((await store.load('student')).book.state.contacts).toHaveLength(2)
})

it('只在本人允许的时机说。模型离线、静默、另一项要求稍后和明确例外', async () => {
  for (const variant of ['原约定', '关闭', '安静', '等到明天', '排不开可提前']) {
    const book = semester()
    const { facts } = book
    facts.matters[0] = paper({ due: at(2, 21) })
    const morning = at(2, 9)
    if (variant === '原约定') delete facts.startWarning!.onConflict
    if (variant === '关闭') book.prefs.allowed = false
    if (variant === '安静') facts.quietUntil = morning
    if (variant === '等到明天' || variant === '排不开可提前')
      facts.followUps = [
        {
          id: 'later',
          matterId: 'report',
          at: morning,
          warnBeforeLostStart: variant === '排不开可提前',
        },
      ]
    const judge = vi.fn()
    const sent = await advance(memory(book), 'student', monday, morning, judge)
    expect(judge).not.toHaveBeenCalled()
    expect(sent.map(([t]) => t)).toEqual(
      variant === '原约定' || variant === '关闭'
        ? []
        : [variant === '排不开可提前' ? monday : morning],
    )
  }
})

it('缺证、未核实进展和搜索受限都不能当作冲突。另有确凿风险仍要提', async () => {
  const data = semester()
  const { facts } = data
  facts.matters[0]!.remaining = null
  facts.matters[1]!.remaining = Array.from({ length: 13 }, (_, i) => ({
    id: String(i),
    minutes: 30,
  }))
  facts.matters.push({
    id: 'reserved',
    title: '已排',
    due: at(2, 21),
    done: false,
    remaining: [{ id: 'check', minutes: 30 }],
  })
  facts.bookings.push({ start: monday - 60, end: monday - 30, blockId: 'check' })
  expect(await wake(memory(data), 'student', monday)).toBeUndefined()
  facts.matters.push({
    id: 'extra',
    title: '测量',
    due: at(2, 21),
    done: false,
    remaining: [{ id: 'x', minutes: 130 }],
  })
  const text = await wake(memory(data), 'student', monday)
  expect(text).toContain('测量')
  expect(text).not.toMatch(/期末论文|演示|已排/)
})

it('三件事的取舍只对冲突组成立，换序不改变结果', () => {
  const { facts } = semester()
  facts.windows = [period(2, 18, 21)]
  facts.matters.push({
    ...facts.matters[1]!,
    id: 'third',
    title: '第三件',
    remaining: [{ id: 'z', minutes: 75 }],
  })
  const view = assess(facts, monday)
  expect(view.plan).toEqual({
    kind: 'infeasible',
    conflict: ['r', 't', 'z'],
    alternatives: [
      { without: 'r', latestStart: at(2, 18, 15) },
      { without: 't', latestStart: at(2, 18, 15) },
      { without: 'z', latestStart: at(2, 18) },
    ],
  })
  facts.matters.reverse()
  expect(assess(facts, monday).plan).toEqual(view.plan)
})

it('执行前复查。旧提议不能带出已失效的选择，模型不能自行构造冲突', async () => {
  const { state, facts } = semester()
  facts.matters[0] = paper({ due: at(2, 20, 40) })
  const now = at(2, 19, 9)
  const pending = (await review(state, facts, now, vi.fn()))!.state
  const part = pending.pending!.action
  if (part.kind !== 'conflict') throw new Error('未发现冲突')
  part.text = '擅自改写'
  expect(settle(pending, facts, now, new Map()).message).not.toContain('擅自')
  expect(settle(pending, facts, now + 2, new Map()).message).toBeUndefined()
  const changed = { ...facts, version: facts.version + 1 }
  expect(settle(pending, changed, now, new Map()).message).toBeUndefined()
  delete facts.startWarning
  expect(settle(pending, facts, now, new Map()).message).toBeUndefined()
  const proposed = await review(initial('student', now), facts, now, async () => part)
  expect(proposed!.state.pending).toBeNull()
})

it('已经提醒过最晚起点，单纯时间流逝不再催。提早关门仍要说', async () => {
  for (const changed of [false, true]) {
    const data = semester()
    data.facts.matters[1]!.done = true
    data.facts.matters[0] = paper({ due: at(2, 21) })
    const store = memory(data)
    const text = await wake(store, 'student', at(2, 18, 25))
    expect(text).toContain('19:30')
    const { book, revision } = await store.load('student')
    if (changed) book.facts.matters[0] = paper({ due: at(2, 21), lock: at(2, 20) })
    book.facts.version++
    await store.save('student', revision, book)
    const next = await wake(store, 'student', at(2, 19, 31))
    if (changed) expect(next).toContain('入口比应交时间更早关闭')
    else expect(next).toBeUndefined()
  }
})
