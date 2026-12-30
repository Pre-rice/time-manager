import { expect, it } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive, resume, wake } from '../../src/agent-core/durable'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { monday } from './direct'
import { feed, sample } from './evidence'
import { changes, later, mixedWeek, owner, replay, school, together, update } from './mixedWeek'
import { cameraChoice, release, releaseInfo, reservation } from './preparation'

const stop = { owner, id: 'stop', focus: 'project', text: changes.停查 }
const proposal = { kind: 'propose', notify: true }
const model: Ask = async (s, i) => {
  const { 本人这次说: text, 当前准备的本人交代: prior } = JSON.parse(i)
  if (s.includes('供本人以后查阅')) return { cite: [2] }
  if (!text) return cameraChoice(s, i)
  const change =
    text === changes.停查
      ? '停止准备'
      : text === changes.留存 || text === changes.改主意
        ? '只查不说'
        : undefined
  if (prior) return { change: change ?? '没有改变', quote: text }
  return {
    date: false,
    scope: 'current',
    follow: Object.values(changes).includes(text) ? { kind: 'none' } : proposal,
  }
}
it('判断本人交代期间，改期照常提醒，撤回立即执行，转述和提问都不取消原委托', async () => {
  const results: object[] = []
  for (const group of [0, 1, 2]) await mixedWeek(group, model, (row) => results.push(row))
  expect(results).toHaveLength(6)
  for (const row of results) expect(row).toMatchObject({ match: true })
})

it('收下撤回后进程中断，恢复前论文提前，恢复后不得用原来的许可继续查', async () => {
  const { store } = together(true)
  await school(store)
  await expect(
    receive(store, stop, monday, async () => {
      throw Error('中断')
    }),
  ).rejects.toThrow('中断')
  await feed(store, update, update.checked)
  expect(await wake(store, owner, update.checked)).toContain('12-15 18:00')
  const receipt = await resume(store, owner, release, model)
  expect(receipt?.reply).toContain('已停止')
  expect((await store.load(owner)).book.preparations![0]!.step).toMatchObject({
    reason: '本人已叫停',
  })
})

it('学校更新撞上最后一次读取，已获准的结果不丢，改期也不能等到资料读完', async () => {
  const { store } = together(true)
  await school(store)
  let calls = 0
  const { until, messages } = replay(store, model, async (q) => {
    if (++calls === 1) return { ...q, kind: 'pending', availableAt: release }
    await feed(store, update, release)
    expect(await wake(store, owner, release)).toContain('12-15 18:00')
    return releaseInfo(q)
  })
  await until(monday, later)
  expect(calls).toBe(2)
  expect(messages).toEqual([[release + 2, expect.stringContaining(reservation)]])
  expect((await store.load(owner)).book.state.contacts).toHaveLength(2)
})

it('同刻改期和资料已备齐只联系一次，先说论文，分别记录各自依据', async () => {
  const { store } = together(true)
  await school(store)
  const { until, messages } = replay(store, model, releaseInfo)
  await until(monday, monday + 2)
  await feed(store, update, release)
  await until(release, later)
  expect(messages).toHaveLength(1)
  expect(messages[0]![1]).toMatch(/期末论文[\s\S]*短片拍摄/)
  expect((await store.load(owner)).book.state.contacts).toHaveLength(2)
})

it('没有提前的论文按周三约定再说', async () => {
  const { store } = together()
  await school(store)
  const { until, messages } = replay(store, model, releaseInfo)
  await until(monday, later)
  expect(messages).toEqual([[later, expect.stringContaining('期末论文')]])
})

it('普通无变化的输出不能代替对在办委托的判断。没有核实前只发独立的论文提醒', async () => {
  const { store } = together(true)
  await school(store)
  const { until, messages } = replay(store, model, releaseInfo)
  await until(monday, monday + 2)
  const result = await receive(store, stop, update.checked, async () => ({
    scope: 'current',
    date: false,
    follow: { kind: 'none' },
  }))
  expect(result.outcome.kind).toBe('invalid')
  await feed(store, update, update.checked)
  await until(update.checked, release)
  expect(messages).toEqual([[update.checked, expect.stringContaining('期末论文')]])
  expect((await store.load(owner)).book.inbox).toHaveLength(1)
  await resume(store, owner, release, model)
  await until(release, later)
  expect(messages).toHaveLength(1)
})

it('本次判断依赖的事项变了，不能用旧判断消费队首，也不自动再问一次模型', async () => {
  const { store } = together(true)
  let attempts = 0
  await expect(
    receive(store, stop, monday, async (s, i) => {
      attempts++
      const { book, revision } = await store.load(owner)
      book.facts.matters[0]!.title = '另一部短片'
      book.facts.version++
      await store.save(owner, revision, book)
      return model(s, i)
    }),
  ).rejects.toThrow('消息仍待判断')
  expect(attempts).toBe(1)
  expect(await store.pending()).toEqual([owner])
  expect(await store.due(release)).toEqual([])
})

it('收件后委托已另行确认，旧撤回不能替新委托作决定', async () => {
  const { store } = together(true)
  await receive(store, stop, monday, async () => null)
  const { book, revision } = await store.load(owner)
  book.preparations![0]!.confirmation = 'another'
  book.facts.version++
  await store.save(owner, revision, book)
  expect((await resume(store, owner, release, model))?.reply).toContain('未改动')
  expect((await store.load(owner)).book.preparations![0]!.step.kind).toBe('decide')
})

it('只留存时不能把模型夹带的动作或越界编号当作有效摘录', async () => {
  for (const output of [{ cite: [2], notify: true }, { cite: [3] }, { cite: [2, 2] }]) {
    const { store } = together(true)
    const { messages, until } = replay(
      store,
      async (s, i) => (JSON.parse(i).资料?.length ? output : model(s, i)),
      releaseInfo,
    )
    await receive(store, { ...stop, text: changes.留存 }, monday, model)
    await until(monday, release)
    const job = (await store.load(owner)).book.preparations![0]!
    expect(job.step.kind).toBe('end')
    expect(job.selected).toBeUndefined()
    expect(messages).toEqual([])
  }
})

it('入口先关也得马上说，已交则不催，改期在周三之后就等到约定时刻', async () => {
  for (const [change, expected] of [
    [{ due: sample.due, lock: update.due }, update.checked],
    [{ submitted: true }, null],
    [{ due: later + 120 }, later],
  ] as const) {
    const { store } = together()
    await school(store)
    const { messages, until } = replay(store, model, releaseInfo)
    await until(monday, update.checked - 1)
    await feed(store, { ...update, ...change }, update.checked)
    await until(update.checked, later)
    expect(messages.map(([at]) => at)).toEqual(expected ? [expected] : [])
    if (expected === update.checked) expect(messages[0]![1]).toContain('入口比应交时间更早关闭')
  }
})

it('修订和学校变更并发时可以确认同一委托，修订前的判断不能直接联系', async () => {
  const { store, text, limit, edition } = together()
  await school(store)
  const turn = { id: 'start', owner, focus: 'project', text, conversation: 'main' }
  const draft = await receive(store, turn, monday, model)
  if (draft.outcome.kind !== 'propose') throw Error('未提出委托')
  const approval = { turn: turn.id, limit, edition, notify: true, proposal: draft.outcome }
  expect(await confirmPreparation(store, owner, approval, monday)).toBe(true)
  const { messages, until } = replay(store, model, releaseInfo)
  await until(monday, monday + 2)
  const edit = { ...turn, id: 'edit', text: '再加个条件，必须本人到场的才告诉我。' }
  const r = await receive(store, edit, update.checked, async () => {
    await feed(store, update, update.checked)
    await until(update.checked, update.checked)
    return { change: '追加限制', quote: edit.text }
  })
  if (r.outcome.kind !== 'propose' || !r.outcome.previous) throw Error('未提出修订')
  await until(update.checked, release)
  expect(messages).toEqual([[update.checked, expect.stringContaining('期末论文')]])
  expect(await confirmPreparation(store, owner, approval, release)).toBe(false)
  expect(
    await confirmPreparation(
      store,
      owner,
      { ...approval, turn: edit.id, proposal: r.outcome },
      release,
    ),
  ).toBe(true)
  await until(release, later)
  expect(messages[1]?.[1]).toContain(reservation)
})

it('同一会话收件后插入独立提醒，不能抹去收到提问时的上文', async () => {
  const { store } = together(true)
  await school(store)
  const turn = { ...stop, conversation: 'main', id: 'old', text: changes.留存 }
  await receive(store, turn, update.checked - 1, model)
  let calls = 0
  const result = await receive(
    store,
    { ...turn, id: 'question', text: changes.提问 },
    update.checked,
    async (s, i) => {
      calls++
      if (calls === 1) {
        await feed(store, update, update.checked)
        expect(await wake(store, owner, update.checked)).toContain('期末论文')
      } else expect(JSON.parse(i).上一轮.本人).toBe(turn.text)
      return model(s, i)
    },
  )
  expect(calls).toBe(2)
  expect(result.outcome.kind).toBe('none')
  expect((await store.load(owner)).book.preparations![0]!.notify).toBe(false)
})
