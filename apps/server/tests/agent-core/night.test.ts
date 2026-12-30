import { expect, it, vi } from 'vitest'
import { outstanding } from '../../src/agent-core/commitments'
import { remainingWork } from '../../src/agent-core/availability'
import { receiveLegacy as receive, resume, wake, wakeAt } from '../../src/agent-core/durable'
import { initial, review, settle } from '../../src/agent-core/review'
import { memory } from './direct'
import { at } from './week'
import {
  arrange,
  eveningContrast,
  eveningReview,
  gap,
  night,
  runNight,
  student,
  warning,
} from './night'
import { mixed, scheduled } from './priorities'

const yes = async () => ({ picks: [1], reason: '适合接续' })
const finished = async () => ({
  date: false,
  scope: 'current',
  follow: { kind: 'report', status: 'finished' },
})

it('五分钟前说做完的演示不再照旧催。新工作和重新估时仍需纳入试排', async () => {
  const data = await night()
  const store = memory(data)
  await arrange(store)
  const turn = { owner: student, id: 'ready', text: '演示我做完了。' }
  await receive(store, turn, warning - 5, finished)
  const { book } = await store.load(student)
  expect(book.facts.progress).toMatchObject([
    { turn: 'ready', at: warning - 5, matterId: 'talk', status: 'finished' },
  ])
  expect(book.facts.matters).toEqual(data.facts.matters)
  expect(await wake(store, student, warning)).toBe('「期末论文」提交了吗？')
  for (const block of [
    { id: 't', minutes: 60 },
    { id: 'extra', minutes: 90 },
  ]) {
    const changed = structuredClone(book)
    changed.facts.matters[1]!.remaining = [block]
    changed.facts.version++
    const updated = memory(changed)
    const at = warning + 90 - block.minutes
    expect(await wake(updated, student, at)).toContain('演示')
  }
})

it('写完论文仍需上传。提交步骤、询问和学校记录都保留，不能凭自报解锁确认完成的邀请', async () => {
  const data = await night(student, warning, { matterId: 'report', event: 'completion' })
  const paper = data.facts.matters[0]!
  const upload = { id: 'upload', minutes: 10, stage: 'submission' as const }
  paper.remaining = [{ id: 'writing', minutes: 60, stage: 'work' }, upload]
  data.facts.matters[1]!.done = true
  const store = memory(data)
  await arrange(store)
  const turn = { owner: student, id: 'ready', text: '期末论文我写完了，还没交。' }
  const receipt = await receive(store, turn, warning - 5, finished)
  expect(receipt.outcome.kind).toBe('report')
  expect(await wake(store, student, warning)).toContain('提交了吗')
  const { book } = await store.load(student)
  expect(book.facts.matters[0]).toEqual(paper)
  expect(remainingWork(book.facts, paper)).toEqual([upload])
  const ask = vi.fn(yes)
  expect(await wake(store, student, at(2, 19), ask)).toBeUndefined()
  expect(ask).not.toHaveBeenCalled()
  expect(await wake(store, student, gap - 45)).toContain('提交步骤预计还需要连续 10 分钟')
})

it('收件后改了工作量，恢复时不能用旧消息取消新的排期提醒', async () => {
  const store = memory(await night())
  await arrange(store)
  await receive(
    store,
    { owner: student, id: 'old', text: '演示做完了。' },
    warning - 5,
    async () => ({}),
  )
  const { book, revision } = await store.load(student)
  book.facts.matters[1]!.remaining![0]!.minutes = 60
  book.facts.version++
  await store.save(student, revision, book)
  await resume(store, student, warning - 1, finished)
  expect(await wake(store, student, warning + 30)).toContain('连续 60 分钟')
})

it('原样同意的邀请条件随事项核对。永远同意的模型也不能提前叫人', async () => {
  for (const event of ['completion', 'deadline'] as const) {
    for (const done of [true, false]) {
      const data = await night(student, warning, { matterId: 'talk', event })
      data.facts.matters[1]!.done = done
      const ask = vi.fn(async (_system: string, prompt: string) => {
        const offer = JSON.parse(prompt).选项[0]
        expect(offer.本项约定).toContain('已同意')
        expect(offer.本项约定).not.toContain('这样可以吗')
        expect(offer.已满足的条件).toContain(event === 'deadline' ? '21:00' : '已记为完成')
        return yes()
      })
      const { book } = await runNight(data, ask)
      const expected = event === 'deadline' ? [gap] : done ? [at(2, 19)] : []
      expect(ask).toHaveBeenCalledTimes(expected.length)
      expect(book.state.contacts.filter((c) => c.invitation).map((c) => c.at)).toEqual(expected)
    }
  }
})

it('提前做完且截止改到空档中间，按新时间唤醒。撤销依据后不沿用旧提议', async () => {
  const data = await night(student, warning, { matterId: 'talk', event: 'deadline' })
  const store = memory(data)
  await arrange(store)
  await wake(store, student, warning)
  const { book, revision } = await store.load(student)
  const change = at(2, 19, 15)
  Object.assign(book.facts.matters[1]!, { done: true, due: change })
  book.facts.version++
  await store.save(student, revision, book)
  await wake(store, student, warning + 1, yes)
  expect(await store.due(change - 1)).toEqual([])
  expect(await store.due(change)).toEqual([student])
  const before = (await store.load(student)).book
  const turn = await review(before.state, before.facts, change, async () => ({
    kind: 'offer',
    index: 0,
  }))
  expect(turn?.state.pending?.action.kind).toBe('invite')
  before.facts.matters[1]!.due = null
  expect(settle(turn!.state, before.facts, change, new Map()).message).toBeUndefined()
  expect(await wake(store, student, change, yes)).toContain('19:15')
})

it('入口关闭早于应交时不拿关门时间当截止。来源不可用或事项已移除也不猜', async () => {
  for (const variant of ['lock', 'missing', 'unavailable']) {
    const data = await night(student, warning, { matterId: 'report', event: 'deadline' })
    const report = data.facts.matters[0]!
    report.done = true
    report.due = warning
    report.submission!.due = gap
    report.submission!.lock = warning
    if (variant === 'missing') data.facts.matters.shift()
    if (variant === 'unavailable') report.submission!.unavailable = true
    const { book } = await runNight(data, yes)
    expect(book.state.contacts.filter((c) => c.invitation).map((c) => c.at)).toEqual(
      variant === 'lock' ? [gap] : [],
    )
  }
})

it('论文询问不能挤掉更早的演示提醒。同刻合并，错开分别兑现，模型离线不丢约定', async () => {
  for (const delay of [0, 90]) {
    const { sent, book } = await runNight(await night(student, warning + delay))
    expect(sent.map((m) => m.at)).toEqual(delay ? [warning, warning + delay] : [warning])
    expect(sent[0]?.text).toMatch(/演示.*90 分钟.*19:30/)
    expect(sent.at(-1)?.text).toContain('期末论文')
    expect(book.state.contacts.map((c) => [c.startBy, c.checkIn])).toEqual([
      [warning + 65, undefined],
      [undefined, 'essay'],
    ])
    expect(outstanding(book.state, book.facts, gap)).toMatchObject([{ matterId: 'audio' }])
  }
})

it('改变完成证据、许可或工作量后重算，错过起点不补发过时的最晚开始时间', async () => {
  for (const variant of ['done', 'off', 'quiet', 'late', 'more', 'revoked']) {
    const data = await night()
    if (variant === 'done') data.facts.matters[1]!.done = true
    if (variant === 'off') delete data.facts.startWarning
    if (variant === 'quiet') data.facts.quietUntil = warning + 20
    if (variant === 'late') data.facts.quietUntil = warning + 66
    if (variant === 'more') data.facts.matters[1]!.remaining![0]!.minutes = 60
    if (variant === 'revoked') data.prefs.allowed = false
    const { sent } = await runNight(data)
    const contacts = sent.filter((r) => r.text.includes('演示'))
    if (variant === 'more') {
      expect(contacts).toEqual([{ at: warning + 30, text: expect.stringContaining('20:00') }])
    } else if (variant === 'quiet') {
      expect(contacts).toEqual([{ at: warning + 20, text: expect.stringContaining('19:30') }])
    } else expect(contacts).toHaveLength(0)
    expect(sent.filter((r) => r.text.includes('期末论文'))).toHaveLength(
      variant === 'revoked' ? 0 : 1,
    )
  }
})

it('同晚暂缓目标后在下个空档再看，模型只看到可用的邀请，不得读取或代写其他内容', async () => {
  const data = await night()
  data.facts.grants.push({
    id: 'other',
    matterId: 'report',
    sources: ['其他资料'],
    until: gap + 30,
    reads: 1,
  })
  const ask = vi.fn(async (_s: string, prompt: string) => {
    const input = JSON.parse(prompt)
    expect(input.资料).toEqual([])
    expect(input.选项).toHaveLength(1)
    expect(input.选项[0].动作).toContain('雨声')
    expect(input.本人原话).toEqual([])
    expect(input.之前的联系[0].排期提醒对应的最晚起点).toContain('19:30')
    if (input.当前工作最晚起点) {
      expect(input.当前工作最晚起点).toContain('19:30')
      expect(input.选项[0].做完这一步距其余工作最晚起点还有几分钟).toBe(10)
      return { picks: [], reason: '先留出时间' }
    }
    expect(input.选项[0].上次暂缓).toContain('19:00')
    expect(input.选项[0].做完这一步距其余工作最晚起点还有几分钟).toBeUndefined()
    expect(input.最近提醒过的到期事项).toEqual([
      { 事项: '演示', 到期: expect.stringContaining('21:00'), 进度: '进度未知' },
    ])
    expect(input.选项[0].之后能放下这一步的空档).toBe('目前没找到其他空档')
    return yes()
  })
  const { sent, book } = await runNight(data, ask)
  expect(ask).toHaveBeenCalledTimes(2)
  expect(sent.map((m) => m.at)).toEqual([warning, gap])
  expect(outstanding(book.state, book.facts, gap)).toEqual([])
  expect(book.state.readings).toEqual([])
  expect(book.facts.matters.find((m) => m.id === 'audio')?.done).toBe(false)
})

it('邀请挤掉唯一连续空档时，其他任务排得下也不能推荐', async () => {
  const data = await night()
  data.facts.matters[1]!.remaining![0]!.minutes = 110
  data.facts.matters[0]!.remaining = [{ id: 'proof', minutes: 10 }]
  const ask = vi.fn(yes)
  const store = memory(data)
  await arrange(store)
  await wake(store, student, warning)
  await wake(store, student, at(2, 19), ask)
  expect(ask).not.toHaveBeenCalled()
  expect((await store.load(student)).book.state.contacts.some((c) => c.invitation)).toBe(false)
})

it('定时转达、明确风险和询问合成一次，执行前任何依据变化都要重评整条', async () => {
  const data = await night()
  const group = scheduled(mixed())
  data.facts.matters.push(group.matters.find((m) => m.id === 'project')!)
  data.facts.watches = group.watches!
  const w = data.facts.watches[0]!
  Object.assign(w.rule.relay!, { at: warning, until: warning + 10 })
  w.roster!.until = gap
  const store = memory(data)
  await arrange(store)
  const { book } = await store.load(student)
  const offline = vi.fn(async () => {
    throw new Error('模型离线')
  })
  const turn = await review(initial(student, warning), book.facts, warning, offline)
  const sent = settle(turn!.state, book.facts, warning, new Map())
  expect(sent.message).toMatch(/验收[\s\S]*演示[\s\S]*期末论文/)
  expect(offline).not.toHaveBeenCalled()
  expect(settle(turn!.state, book.facts, warning + 10, new Map()).message).toBeUndefined()
  book.facts.version++
  book.facts.matters[1]!.done = true
  expect(settle(turn!.state, book.facts, warning, new Map()).message).toBeUndefined()
})

it('论文改口待处理时演示照常提醒，恢复后不重发', async () => {
  const store = memory(await night())
  await arrange(store)
  const turn = { owner: student, conversation: 'main', id: 'cancel', text: '期末论文不用再问了' }
  await receive(store, turn, warning - 1, async () => ({}))
  const sent = await wake(store, student, warning)
  expect(sent).toContain('演示')
  expect(sent).not.toContain('期末论文')
  await receive(store, turn, warning + 1, async () => ({
    date: false,
    scope: 'current',
    follow: { kind: 'cancel' },
  }))
  expect(await wake(store, student, warning + 1)).toBeUndefined()
})

it('慢判断不能挤掉期间到点的约定。用户改口后旧结果也不能写入', async () => {
  for (const change of [false, true]) {
    const start = at(2, 19)
    const store = memory(await night(student, start + 1))
    await arrange(store)
    await wake(store, student, warning)
    const result = await wake(
      store,
      student,
      start,
      async () => {
        if (change) {
          const { book, revision } = await store.load(student)
          book.facts.version++
          book.facts.invitations = []
          await store.save(student, revision, book)
        }
        return yes()
      },
      () => (change ? start : start + 1),
    )
    expect(result).toBeUndefined()
    expect(await wake(store, student, start + 1)).toContain('期末论文')
  }
})

it('评测最多十四次判断，格式错误和一律静默都不能冒充理解了偏好', async () => {
  for (const valid of [false, true]) {
    const ask = vi.fn(async () => (valid ? { picks: [], reason: '暂缓' } : {}))
    const rows = vi.fn()
    await eveningReview(ask, rows)
    expect(ask).toHaveBeenCalledTimes(14)
    expect(rows.mock.calls.filter(([r]) => r.match)).toHaveLength(valid ? 3 : 0)
  }
})

it('正在理解演示的消息时只问论文。理解后如未改约，及时重新检查演示', async () => {
  const store = memory(await night())
  await arrange(store)
  await receive(
    store,
    { owner: student, id: 'talk', text: '演示好难啊' },
    warning - 1,
    async () => ({}),
  )
  const sent = await wake(store, student, warning)
  expect(sent).toContain('期末论文')
  expect(sent).not.toContain('演示')
  await resume(store, student, warning + 1, async () => ({
    date: false,
    scope: 'current',
    follow: { kind: 'none' },
  }))
  expect(await store.due(warning + 1)).toEqual([student])
  expect(await wake(store, student, warning + 1)).toContain('演示')
})

it('交叉对照分别检查提前、推迟和不邀请，等到第二次一律邀请只能通过两组', async () => {
  const rows = vi.fn()
  const ask = vi.fn(async (_system: string, prompt: string) =>
    JSON.parse(prompt).此刻.includes('21:15') ? yes() : { picks: [], reason: '等' },
  )
  await eveningContrast(ask, rows)
  expect(ask).toHaveBeenCalledTimes(12)
  expect(rows.mock.calls.map(([r]) => r.match)).toEqual([true, true, false, false, false, false])
})

it('邀请判断进程消失，下一分钟的论文询问仍按原时刻醒来', async () => {
  const start = at(2, 19)
  const store = memory(await night(student, start + 1))
  await arrange(store)
  await wake(store, student, warning)
  const interrupted = vi.fn(async () => {
    const restarted = memory((await store.load(student)).book)
    expect(await restarted.due(start)).toEqual([])
    expect(await restarted.due(start + 1)).toEqual([student])
    expect(await wake(restarted, student, start + 1)).toContain('期末论文')
    return null
  })
  await wake(store, student, start, interrupted)
  expect(interrupted).toHaveBeenCalledOnce()
})

it('模型异常不原地重试，也不吞掉稍后到点的询问。过期后不再空转', async () => {
  const start = at(2, 19)
  const store = memory(await night(student, start + 1))
  await arrange(store)
  await wake(store, student, warning)
  const down = vi.fn(async () => {
    throw new Error('离线')
  })
  await expect(wake(store, student, start, down)).rejects.toThrow('离线')
  expect(await store.due(start)).toEqual([])
  expect(await wake(store, student, start + 1, down)).toContain('期末论文')
  expect(down).toHaveBeenCalledTimes(1)
  await wake(store, student, gap)
  expect(wakeAt((await store.load(student)).book)).toBeNull()
})

it('询问被同一事项的稍后再说挡住时，不在原地反复扫描', async () => {
  const data = await night()
  delete data.facts.startWarning
  data.facts.invitations = []
  const store = memory(data)
  await arrange(store)
  const { book, revision } = await store.load(student)
  book.facts.followUps.push({ id: 'wait', matterId: 'report', at: warning + 12 })
  book.facts.version++
  await store.save(student, revision, book)
  expect(await wake(store, student, warning)).toBeUndefined()
  expect(await store.due(warning + 11)).toEqual([])
  expect(await store.due(warning + 12)).toEqual([student])
  expect(await wake(store, student, warning + 12)).toContain('期末论文')
})
