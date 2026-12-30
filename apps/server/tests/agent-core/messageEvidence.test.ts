import { expect, it, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive, wake, type Store } from '../../src/agent-core/durable'
import { conversationBatch } from '../../src/agent-core/messageEvidence'
import { requestLimit } from '../../src/agent-core/responsibilities'
import { work } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample, task } from './evidence'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'

const now = monday + 1
const notes = [
  ['天台盆栽', '天台盆栽冒出了三片新叶。'],
  ['手冲咖啡', '手冲咖啡的水温有点高。'],
  ['图书馆', '图书馆新到了好多漫画。'],
] as const
const ordinary = { scope: 'other', date: false, follow: { kind: 'none' } }
const rows = () => notes.map(([topic, quote], i) => ({ id: i + 1, quote, topic, kind: '独立近况' }))

async function queued(size = 1) {
  const s = memory(blank(owner))
  for (let i = 0; i < size; i++) {
    const courseId = String(800 + i),
      assignmentId = String(700 + i)
    await feed(s, {
      ...task,
      courseId,
      assignmentId,
      course: '专题' + i,
      title: '调研小结' + i,
      exam: undefined,
    })
    await feed(s, { ...sample, courseId, assignmentId })
    await feed(s, { ...coverage, courseId, read: null })
  }
  // 第一轮逐条核过提醒，普通对话在第一条中断。恢复时不应再问一遍提醒。
  for (const [topic, quote] of notes)
    await receive(s, say(quote, topic), monday, async (_, input) => {
      if (!JSON.parse(input).提交提醒) return null
      return size > 2
        ? { alerts: [], otherTopic: topic }
        : { alerts: [{ id: 1, decision: '无关', name: topic, quote }] }
    })
  await wake(s, owner, now)
  return s
}

async function drain(s: Store, model: Ask) {
  for (let i = 0; i < 6 && (await saved(s)).inbox.length; i++) await work(s, owner, now, model)
  const b = await saved(s)
  expect(b.inbox).toEqual([])
  expect(b.receipts.map((r) => r.turn.id)).toEqual(notes.map(([topic]) => topic))
  expect(b.state.contacts).toEqual([])
  expect(b.state.readings).toEqual([])
  return b
}

it.each([1, 4])(
  '有 %i 项提交提醒，两个执行者只合读一次，按序出回执，重启仍能接续',
  async (size) => {
    const s = await queued(size)
    const prior = await saved(s)
    const ask = vi.fn<Ask>(async (_, input) => {
      const data = JSON.parse(input)
      expect(data.已约提交提醒).toHaveLength(size)
      expect(data.原话).toEqual(notes.map(([, text], i) => ({ id: i + 1, text })))
      const b = await saved(s)
      expect(b.retryMinutes).toEqual([now])
      expect(b.inbox.map((e) => e.requests)).toEqual(prior.inbox.map((e) => e.requests! + 1))
      return { messages: rows() }
    })
    await Promise.all([work(s, owner, now, ask), work(s, owner, now, ask)])
    const b = await saved(s)
    expect(b.receipts).toHaveLength(1)
    expect(b.inbox.map((e) => e.narrative?.topic)).toEqual(['手冲咖啡', '图书馆'])
    expect(b.inbox.every((e) => e.alerts?.every((a) => a.decision === '等待'))).toBe(true)
    const done = await drain(memory(JSON.parse(JSON.stringify(b))), ask)
    expect(ask).toHaveBeenCalledOnce()
    expect(
      done.receipts.every((e) => e.narrative === undefined && e.otherTopic === undefined),
    ).toBe(true)
  },
)

it('登记合读后进程退出，重启逐句恢复，不能重复合读或丢失回执', async () => {
  const s = await queued()
  await expect(
    work(s, owner, now, async () => {
      throw Error('进程退出')
    }),
  ).rejects.toThrow('进程退出')
  const b = await saved(s)
  expect(b.inbox.every((e) => e.narrative === null)).toBe(true)
  const restarted = memory(JSON.parse(JSON.stringify(b)))
  const ask = vi.fn(async () => ordinary)
  for (let i = 0; i < 6; i++) await work(restarted, owner, now + 4, ask)
  const done = await saved(restarted)
  expect(ask).toHaveBeenCalledTimes(3)
  expect(done.receipts.map((r) => r.turn.id)).toEqual(notes.map(([topic]) => topic))
  expect(done.retryMinutes).toHaveLength(4)
})

it.each(['删句', '错引', '错序', '同号', '只说全无关', '截断'])(
  '合读%s，退回逐条处理，不能把后文当作已核实',
  async (mode) => {
    const s = await queued()
    const fallback: string[] = []
    const model = vi.fn<Ask>(async (_, input) => {
      const data = JSON.parse(input)
      if (!data.原话) {
        fallback.push(data.本人这次说)
        return ordinary
      }
      const messages = rows()
      if (mode === '删句') messages.pop()
      if (mode === '错引') messages[1]!.quote = messages[0]!.quote
      if (mode === '错序') messages.reverse()
      if (mode === '同号') messages[2]!.id = 2
      if (mode === '只说全无关') return { kind: '全无关' }
      if (mode === '截断') return '{"messages":['
      return { messages }
    })
    const b = await drain(s, model)
    expect(fallback).toEqual(notes.map(([, text]) => text))
    expect(b.retryMinutes).toHaveLength(4)
    expect(model).toHaveBeenCalledTimes(4)
  },
)

it.each(['需上文', '需澄清', '涉及安排', '话题不同', '换版'])(
  '第二句%s，仍须独立处理',
  async (mode) => {
    const s = await queued()
    const fallback: string[] = []
    const model: Ask = async (_, input) => {
      const data = JSON.parse(input)
      if (!data.原话) {
        fallback.push(data.本人这次说)
        return ordinary
      }
      const messages = rows()
      if (mode === '话题不同') Object.assign(messages[1]!, { topic: '手冲' })
      else if (mode !== '换版') messages[1]!.kind = mode
      return { messages }
    }
    await work(s, owner, now, model)
    if (mode === '换版') {
      const { book, revision } = await s.load(owner)
      book.facts.version++
      await s.save(owner, revision, book)
    }
    await drain(s, model)
    expect(fallback).toEqual(notes.slice(1, mode === '换版' ? 3 : 2).map(([, text]) => text))
  },
)

it.each([
  '跨会话',
  '换账号',
  '预算不足',
  '等待核对',
  '已由本人接手',
  '被点名',
  '多句',
  '撤回',
  '转述',
  '否定',
  '连续改口',
])('不合读%s的原话', async (mode) => {
  const b = await saved(await queued())
  const e = b.inbox[1]!
  const a = e.alerts![0]!
  if (mode === '跨会话') e.turn.conversation = 'other'
  if (mode === '换账号') e.turn.owner = 'other'
  if (mode === '预算不足') e.requests = requestLimit - 1
  if (mode === '等待核对') delete e.alerts
  if (mode === '已由本人接手') a.confirmedAt = now
  const text: Record<string, string> = {
    被点名: '手冲咖啡调研小结0交了。',
    多句: '手冲咖啡有点苦。全都静音。',
    撤回: '手冲咖啡还有其他两项都停了吧。',
    转述: '手冲咖啡群里写着“调研小结不用交”。',
    否定: '手冲咖啡不影响原先的安排。',
    连续改口: '手冲咖啡照旧等一下都别再提了。',
  }
  if (text[mode]) e.turn.text = a.quote = text[mode]!
  expect(conversationBatch(b, requestLimit)).toBeUndefined()
})
