import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, resume, resumeContacts } from '../../src/agent-core/durable'
import { inboxStatus } from '../../src/agent-core/handoff'
import {
  recoveriesPerDay,
  recoveriesPerMinute,
  ModelUnavailable,
} from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { accept, memory, message, monday, evening, fresh } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { blank, coverage, feed, sample, task } from './evidence'

const failed = async () => null
const none = { date: false, scope: 'other', follow: { kind: 'none' } }
const start = monday + 1
it('积压跨消息、重启和午夜。恢复按分钟分散，满一天额度后只在最早一笔移出时接续', async () => {
  let s = memory()
  const turns = Array.from({ length: recoveriesPerDay + 2 }, (_, i) => ({
    ...message,
    id: String(i),
    text: '先不说这个了。',
  }))
  for (const turn of turns) await receive(s, turn, monday, failed)
  const ask = vi.fn(async () => none)
  for (let t = start; t < start + recoveriesPerDay / recoveriesPerMinute; t++) {
    for (let i = 0; i < recoveriesPerMinute + 1; i++) await work(s, owner, t, ask)
    expect(ask).toHaveBeenCalledTimes((t - start + 1) * recoveriesPerMinute)
    s = memory(JSON.parse(JSON.stringify(await saved(s))))
  }
  const resumeAt = start + 1440
  expect(workAt(await saved(s))).toBe(resumeAt)
  const pending = (await inboxStatus(s, owner, start + 600)).pending
  expect(pending).toHaveLength(2)
  expect(pending[0]?.issue).toContain('恢复请求已达上限')
  await serviceReady(s, owner, 'flash', 9, start + 601)
  await resume(s, owner, resumeAt - 1, ask)
  await receive(s, turns.at(-2)!, resumeAt - 1, ask)
  await work(s, owner, resumeAt - 1, ask)
  expect(ask).toHaveBeenCalledTimes(recoveriesPerDay)
  for (let i = 0; i < 2; i++) await work(s, owner, resumeAt, ask)
  const b = await saved(s)
  expect(b.inbox).toHaveLength(0)
  expect(b.receipts.map((r) => r.turn.id)).toEqual(turns.map((t) => t.id))
  expect(b.retryMinutes).toHaveLength(recoveriesPerDay)
  expect(ask).toHaveBeenCalledTimes(turns.length)
})

it('恢复已满不占新消息首轮判断。无关的约定仍按时履行，不提前刷下一次恢复', async () => {
  const b = fresh()
  b.facts.matters.push({ id: 'other', title: '导览录音', due: null, done: false, remaining: null })
  const at = monday + 300
  b.retryMinutes = Array.from(
    { length: recoveriesPerDay },
    (_, i) => at - 10 + Math.floor(i / recoveriesPerMinute),
  )
  const s = memory(b)
  const ask = vi.fn(async () => accept)
  expect((await receive(s, message, at, ask)).outcome.kind).toBe('add')
  await receive(
    s,
    { ...message, id: 'later', focus: 'other', text: '导览录音不用再问了。' },
    at + 1,
    failed,
  )
  expect(await work(s, owner, evening, ask)).toMatchObject({
    kind: 'contact',
    text: '「期末论文」做完了吗？',
  })
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await saved(s)).inbox[0]?.recovery).toBeUndefined()
})

it('服务恢复只剩一份额度，先核实提醒，下一分钟只续办剩余对话', async () => {
  const s = memory(blank())
  for (const item of [task, sample, { ...coverage, read: null }]) await feed(s, item)
  const down = async () => {
    throw new ModelUnavailable('flash', 1)
  }
  const text = task.course + ' · ' + task.title + '我刚提交了。'
  await receive(s, say(text), monday, down)
  for (const t of [start, monday + 5]) await work(s, owner, t, down)
  const at = monday + 9
  const { book, revision } = await s.load(owner)
  book.retryMinutes = Array(recoveriesPerMinute - 1).fill(at)
  await s.save(owner, revision, book)
  await serviceReady(s, owner, 'flash', 1, at)
  const read = vi.fn(async () => ({
    alerts: [{ id: 1, decision: '等待', quote: text, name: task.title }],
  }))
  await work(s, owner, at, read)
  expect(read).toHaveBeenCalledTimes(1)
  await resumeContacts(s, owner, at, read)
  expect(read).toHaveBeenCalledTimes(1)
  expect((await saved(s)).inbox[0]?.alerts).toHaveLength(1)
  expect(workAt(await saved(s))).toBe(at + 1)
  const report = vi.fn(async () => ({
    scope: 'current',
    date: false,
    follow: { kind: 'report', status: 'submitted' },
  }))
  await work(s, owner, at + 1, report)
  expect(report).toHaveBeenCalledTimes(1)
  expect((await saved(s)).receipts[0]?.outcome.kind).toBe('report')
})

it('后台和手动重试竞争账号最后一份额度，只有一次实际请求', async () => {
  const b = fresh()
  b.retryMinutes = Array(recoveriesPerMinute - 1).fill(start)
  const s = memory(b)
  await receive(s, message, monday, failed)
  const ask = vi.fn(failed)
  await Promise.all([
    work(s, owner, start, ask),
    resume(s, owner, start, ask),
    resume(s, owner, start, ask),
  ])
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await saved(s)).inbox[0]?.requests).toBe(2)
})
