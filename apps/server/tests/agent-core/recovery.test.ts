import { expect, it, vi } from 'vitest'
import {
  receiveLegacy as receive,
  resume,
  resumeContacts,
  wake,
} from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { lab } from './campus'
import { memory, monday } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import {
  earlier,
  later,
  correction,
  initial,
  mistake,
  recovery,
  saved,
  twoCourses,
} from './recovery'

const next = say(later, 'next')
const first = say(earlier)
it('点名一项的完整进度可以继续理解，处理完以前不能放行省略项', async () => {
  const store = await twoCourses()
  const text = '计算机网络 · 实验报告我刚提交了。'
  const partial = { alerts: [{ id: 2, decision: '等待', name: '实验报告', quote: text }] }
  const result = await receive(store, say(text), monday, async (s, i) => {
    if (JSON.parse(i).提交提醒) return partial
    expect((await saved(store)).inbox[0]?.alerts?.map((a) => a.decision)).toEqual(['等待', '等待'])
    return model(s, i)
  })
  expect(result.outcome.kind).toBe('report')
  expect((await saved(store)).facts.progress?.[0]?.matterId).toBe(matterId(lab))
})

it.each([true, false])('另一项的撤回即使被省略也不能越过，引用整句 %s', async (whole) => {
  const store = await twoCourses()
  const report = '计算机网络 · 实验报告我刚提交了'
  const text = report + '，期末论文以后别再提醒我了。'
  const partial = {
    alerts: [{ id: 2, decision: '等待', name: '实验报告', quote: whole ? text : report }],
  }
  const r = await receive(store, say(text), monday, async () => partial)
  expect(r.outcome.kind).toBe('invalid')
  await feed(store, update, update.checked)
  expect(await wake(store, owner, update.checked)).toBeUndefined()
  expect((await saved(store)).inbox).toHaveLength(1)
})

const model = async (_: string, i: string) => {
  const input = JSON.parse(i)
  const text = input.本人这次说
  if (input.提交提醒) {
    if (text === later) return correction
    if (text.includes('刚说错'))
      return { alerts: [initial.alerts[0], { id: 2, decision: '等待', quote: text }] }
    if (text === earlier) return { alerts: initial.alerts.slice(0, input.提交提醒.length) }
    return {
      alerts: [
        { id: 1, decision: '照旧', quote: '论文照常提醒', name: '论文' },
        { id: 2, decision: '等待', quote: text },
      ],
    }
  }
  if (input.在办委托)
    return {
      items: input.在办委托.map(({ id, 事项 }: { id: number; 事项: string }) => {
        if (事项 === '短片拍摄' && text.includes('相机'))
          return { id, change: '停止准备', name: '相机', quote: '相机的事不用帮我查了' }
        if (事项.includes('冬令营') && text.includes('冬令营'))
          return { id, change: '停止准备', name: '冬令营', quote: '冬令营的资料不用查了' }
        return { id, change: '没有改变', quote: text }
      }),
    }
  if (text.includes('刚说错'))
    return { scope: 'current', date: false, follow: { kind: 'retract', restore: false } }
  return text.includes('刚提交')
    ? { scope: 'current', date: false, follow: { kind: 'report', status: 'submitted' } }
    : { scope: 'other', date: false, follow: { kind: 'none' } }
}

it.each(['无结果', '错引', '进度', '更正'] as const)(
  '两门课的中断和恢复，检查实际联系、进度与遗留等待 %s',
  async (name) => {
    const record = vi.fn()
    await recovery(name)(model, record)
    expect(record.mock.calls[0]![0], name).toMatchObject({ match: true })
  },
)

it.each(['紧接', '换会话', '插话', '要求重开询问', '新增工作量'])(
  '撤回刚才的已交自报，按原约定实际提醒 %s',
  async (mode) => {
    const store = await twoCourses()
    const at = monday + 60
    await feed(
      store,
      {
        ...coverage,
        courseId: lab.courseId,
        revision: 2,
        read: null,
        warn: null,
        reminder: { original: '提交前提醒我', lead: sample.due - at },
      },
      monday,
    )
    const reported = say('论文照旧，计算机网络 · 实验报告我刚提交了。')
    const revise = {
      ...say('我刚说错了，计算机网络 · 实验报告还没提交。论文照旧。', 'revise'),
      conversation: mode === '换会话' ? 'other' : 'main',
    }
    await receive(store, reported, monday, async (_, i) =>
      JSON.parse(i).提交提醒
        ? { alerts: [initial.alerts[0], { id: 2, decision: '等待', quote: reported.text }] }
        : null,
    )
    if (mode === '插话') await receive(store, say(later, 'between'), monday + 1, model)
    await receive(store, revise, monday + 2, model)
    const restart = memory(JSON.parse(JSON.stringify(await saved(store))))
    expect((await resume(restart, owner, monday + 3, model))?.outcome.kind).toBe('report')
    if (mode === '插话') await resume(restart, owner, monday + 3, model)
    if (mode === '新增工作量') {
      const { book, revision } = await restart.load(owner)
      book.facts.matters.find((m) => m.id === matterId(lab))!.remaining = [
        { id: 'extra', minutes: 30 },
      ]
      book.facts.version++
      await restart.save(owner, revision, book)
    }
    const independent = await wake(restart, owner, at)
    if (mode === '插话') expect(independent).toBeUndefined()
    else {
      expect(independent).toContain('期末论文')
      expect(independent).not.toContain('实验报告')
    }
    const result = await resume(restart, owner, at, async (s, i) => {
      if (mode === '要求重开询问' && !JSON.parse(i).在办委托)
        return { scope: 'current', date: false, follow: { kind: 'retract', restore: true } }
      return model(s, i)
    })
    if (mode === '紧接') {
      expect(result?.outcome.kind).toBe('retract')
      expect(await wake(restart, owner, at)).toContain('实验报告')
      expect(await receive(restart, reported, at, model)).toMatchObject({
        outcome: { kind: 'report' },
      })
      expect((await saved(restart)).facts.progress).toEqual([])
      expect(await wake(restart, owner, at + 1)).toBeUndefined()
    } else {
      expect(result?.outcome.kind).toBe('clarify')
      expect((await saved(restart)).facts.progress?.[0]?.turn).toBe(reported.id)
      expect(await wake(restart, owner, at)).toBeUndefined()
    }
  },
)

const earlierDue = (store: ReturnType<typeof memory>, at = monday + 3) =>
  feed(
    store,
    { ...update, checked: at, courseId: lab.courseId, assignmentId: lab.assignmentId },
    at,
  )

it('首句完全没有结论时，即便后到的交代也说照旧，仍要等首句核实后才可联系', async () => {
  const store = await twoCourses()
  await receive(store, first, monday, async () => null)
  const reviewed = vi.fn(model)
  const queued = await receive(store, next, monday + 1, reviewed)
  expect(queued.outcome.kind).toBe('queued')
  expect(queued.alerts?.map((a) => a.decision)).toEqual(['停止', '照旧'])
  expect(await receive(store, next, monday + 2, reviewed)).toEqual(queued)
  expect((await saved(store)).receipts.length).toBe(0)
  expect(reviewed).toHaveBeenCalledTimes(1)
  await earlierDue(store)
  expect(await wake(store, owner, monday + 3)).toBeUndefined()
  expect(await resumeContacts(store, owner, monday + 4, reviewed)).toEqual({
    id: first.id,
    complete: true,
  })
  expect(await resumeContacts(store, owner, monday + 4, reviewed)).toBeUndefined()
  expect(reviewed).toHaveBeenCalledTimes(2)
  expect(await wake(store, owner, monday + 4)).toContain('实验报告')
  expect((await saved(store)).inbox).toHaveLength(2)
})

it('后到撤回先核实，较早的慢判断返回时不得放行论文或重复核对新消息', async () => {
  const store = await twoCourses()
  const original = await receive(store, first, monday, async (s, i) => {
    if (!JSON.parse(i).提交提醒) return null
    await receive(store, next, monday + 1, model)
    return model(s, i)
  })
  expect(original.outcome.kind).toBe('invalid')
  const recovered = memory(await saved(store))
  await feed(recovered, { ...update, checked: monday + 3 }, monday + 3)
  await earlierDue(recovered)
  const sent = await wake(recovered, owner, monday + 3)
  expect(sent).toContain('实验报告')
  expect(sent).not.toContain('期末论文')
  const finish = async (s: string, i: string) => {
    expect(JSON.parse(i).提交提醒).toBeUndefined()
    return model(s, i)
  }
  await resume(recovered, owner, monday + 4, finish)
  expect(await wake(recovered, owner, monday + 4)).toBeUndefined()
  const result = await resume(recovered, owner, monday + 4, finish)
  expect(result?.reply).toContain('已停止')
  expect((await saved(recovered)).facts.stoppedSubmissions).toEqual([
    { matterId: matterId(task), turn: next.id },
  ])
  expect(await receive(recovered, next, monday + 5, finish)).toEqual(result)
})

it('错引的维持只补查缺失的一项。并发补核后到的答案不能覆盖先保存的撤回', async () => {
  const store = await twoCourses()
  const turn = say(later)
  const wrong = { alerts: [mistake.alerts[0], correction.alerts[1]] }
  expect((await receive(store, turn, monday, async () => wrong)).outcome.kind).toBe('invalid')
  const recovered = memory(JSON.parse(JSON.stringify(await saved(store))))
  await resumeContacts(recovered, owner, monday + 1, async (_, i) => {
    expect(JSON.parse(i).提交提醒).toEqual([{ id: 1, 事项: '学术写作 · 期末论文' }])
    await resumeContacts(recovered, owner, monday + 1, async () => ({
      alerts: [correction.alerts[0]],
    }))
    return { alerts: [{ ...correction.alerts[0], decision: '等待' }] }
  })
  const result = await resume(recovered, owner, monday + 2, model)
  expect(result?.reply).toContain('已停止')
  expect((await saved(recovered)).facts.stoppedSubmissions).toEqual([
    { matterId: matterId(task), turn: turn.id },
  ])
})

it.each(['指向不清', '撤回错引', '课程换版', '重复编号', '查核异常'])(
  '仍不能排除后到交代影响时不联系 %s',
  async (caseName) => {
    const store = await twoCourses()
    await receive(store, first, monday, async (_, i) => (JSON.parse(i).提交提醒 ? initial : null))
    const text = caseName === '指向不清' ? '那个还是别提醒了。' : later
    const check = receive(store, say(text, next.id), monday + 1, async () => {
      if (caseName === '查核异常') throw Error('模拟中断')
      if (caseName === '指向不清')
        return { alerts: [1, 2].map((id) => ({ id, decision: '等待', quote: text })) }
      if (caseName === '撤回错引')
        return {
          alerts: [{ ...correction.alerts[0], quote: '论文别提醒了' }, correction.alerts[1]],
        }
      if (caseName === '重复编号') return { alerts: [correction.alerts[0], correction.alerts[0]] }
      return correction
    })
    if (caseName === '查核异常') await expect(check).rejects.toThrow('模拟中断')
    else expect((await check).outcome.kind).toBe('queued')
    if (caseName === '课程换版')
      await feed(
        store,
        { ...coverage, courseId: lab.courseId, revision: 2, read: null },
        monday + 2,
      )
    await earlierDue(store)
    expect(await wake(store, owner, monday + 3)).toBeUndefined()
    expect((await saved(store)).inbox).toHaveLength(2)
  },
)

it.each(['提交时间', '工作量', '新进度', '同名作业', '新询问'])(
  '收件后本作业有变化，不借用其他事项的恢复机制覆盖它 %s',
  async (kind) => {
    const store = await twoCourses()
    const turn = say('计算机网络 · 实验报告我刚提交了。')
    await receive(store, turn, monday, async () => null)
    const { book, revision } = await store.load(owner)
    const id = matterId(lab)
    const item = book.facts.matters.find((m) => m.id === id)!
    if (kind === '工作量') item.remaining = [{ id: 'new', minutes: 10 }]
    if (kind === '同名作业')
      book.facts.matters.push({
        id: 'other',
        title: item.title,
        due: null,
        done: false,
        remaining: null,
      })
    if (kind === '提交时间') item.due = monday + 60
    if (kind === '新进度')
      book.facts.progress = [
        { matterId: id, turn: 'new', status: 'finished', at: monday + 1, blocks: [] },
      ]
    if (kind === '新询问')
      book.facts.checkIns = [
        {
          matterId: id,
          id: 'new',
          start: monday + 30,
          end: monday + 60,
          topic: 'submitted',
          stop: 'none',
          original: '问一次',
        },
      ]
    book.facts.version++
    await store.save(owner, revision, book)
    await resume(store, owner, monday + 2, async (s, i) =>
      JSON.parse(i).提交提醒
        ? { alerts: [1, 2].map((id) => ({ id, decision: '等待', quote: turn.text })) }
        : model(s, i),
    )
    const b = await saved(store)
    expect(b.facts.progress).toEqual(book.facts.progress)
    if (kind === '新询问') expect(b.facts.checkIns?.[0]?.id).toBe('new')
    expect(b.receipts[0]?.outcome.kind).toBe('clarify')
  },
)
