import { expect, it, vi } from 'vitest'
import { receive, restoreSubmission, wake } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { inboxStatus } from '../../src/agent-core/handoff'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample, task } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { outages, replayOutage, statements } from './restored'

const stop = { id: 1, name: '古建调研', decision: '停止', quote: '古建调研不用再提醒了' }
const keep = { id: 2, name: '观鸟记录', decision: '照旧', quote: '观鸟记录照常提醒' }
const none = { scope: 'other', date: false, follow: { kind: 'none' } }
const answers = [
  [stop, keep],
  [
    { ...stop, quote: '古建调研别再提醒我了' },
    { ...keep, quote: '观鸟记录照旧' },
  ],
  [stop, keep],
  [{ ...stop, quote: '古建调研别再催我了' }, keep],
  [
    { ...stop, quote: '古建调研暂停提醒', decision: '今天暂停' },
    { ...keep, quote: '观鸟记录照旧' },
  ],
  [stop, { ...keep, quote: '观鸟记录照旧' }],
  [{ ...keep, quote: statements[6], decision: '停止' }],
  [stop, { ...keep, quote: '观鸟记录也一样', decision: '停止' }],
  [stop, keep],
  [stop, { ...keep, quote: '观鸟记录先别提醒了', decision: '等待' }],
  [stop, keep],
  [stop, keep],
]
it.each(['messageAlert', 'messageWithdrawal'] as const)(
  '合读对照按实际提醒和停联计分 %s',
  async (group) => {
    const record = vi.fn()
    const topic = (t: string) => (t.startsWith('羽毛') ? t.slice(0, 4) : t.slice(0, 3))
    await outages[group](async (_, input) => {
      const data = JSON.parse(input)
      if (data.原话)
        return {
          messages: data.原话.map(({ id, text }: { id: number; text: string }) => ({
            id,
            quote: text,
            topic: topic(text),
            kind: '独立近况',
          })),
        }
      if (!data.提交提醒) return none
      const quote = data.本人这次说
      if (quote === statements[3]) return { alerts: answers[3] }
      if (quote === '观鸟记录也算了。')
        return { alerts: [{ ...keep, decision: '停止', quote: '观鸟记录也算了' }] }
      return { alerts: [1, 2].map((id) => ({ id, name: topic(quote), quote, decision: '无关' })) }
    }, record)
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ batches: 1, separate: 0, match: true }),
    )
  },
)
it.each(['down', 'before', 'after', 'expired'] as const)(
  '十二段原话，按实际唤醒记录区分按时、迟到和未办妥 %s',
  async (timing) => {
    for (const [index, alerts] of answers.entries()) {
      const r = await replayOutage(index, timing, async (_, input) => {
        const data = JSON.parse(input)
        if (data.消息) {
          expect(data.消息[0].text).toBe(statements[2])
          return {
            messages: [
              {
                id: 1,
                parts: [
                  {
                    quote: stop.quote + '，',
                    voice: '本人要求',
                    effect: '停止',
                    ids: [1],
                    previous: false,
                  },
                  {
                    quote: keep.quote + '，',
                    voice: '本人要求',
                    effect: '维持',
                    ids: [2],
                    previous: false,
                  },
                  { quote: '谢谢。', voice: '陈述', effect: '无变更', ids: [], previous: false },
                ],
              },
            ],
          }
        }
        if (!data.提交提醒) return none
        if (data.本人这次说 === '观鸟记录也算了。')
          return { alerts: [{ ...keep, decision: '停止', quote: '观鸟记录也算了' }] }
        return { alerts }
      })
      expect(r, statements[index]).toMatchObject({
        consistent: true,
        expired: 0,
        reads: 0,
        faults: index === 10 ? 4 : 3,
      })
      const timely = index < 2 || (timing === 'before' && index < 6)
      expect(r.onTime, statements[index]).toBe(timely)
      expect(
        r.contact.map((c) => c[0]),
        statements[index],
      ).toEqual(timely ? [0] : timing === 'after' && index < 6 ? [3] : [])
      expect(r.pending, statements[index]).toBe(timing === 'down' ? (index === 10 ? 2 : 1) : 0)
      if (timing === 'before' && index === 4) {
        expect(r.stopped).toEqual([])
        expect(r.questions).toEqual(['建筑史 · 古建调研'])
      }
    }
  },
)

const change = { ...keep, decision: '等待', quote: '观鸟记录先别提醒了' }
it.each([
  [
    6,
    [
      { ...keep, decision: '停止', quote: '观鸟记录照旧' },
      { id: 2, name: null, decision: '停止', quote: '算了，先不要了' },
    ],
  ],
  [9, [change, stop, { ...keep, decision: '等待' }]],
] as const)('重复编号只有整句证实改口才转为澄清，不能执行任何项 %i', async (index, alerts) => {
  const r = await replayOutage(index, 'before', async (_, i) =>
    JSON.parse(i).提交提醒 ? { alerts } : none,
  )
  expect(r).toMatchObject({
    contact: [],
    pending: 0,
    stopped: [],
    reads: 0,
    clarify: 1,
    questions: ['建筑史 · 古建调研', '生态学 · 观鸟记录'],
  })
})

it.each([
  [stop, keep, keep],
  [keep, change],
  [stop, keep, { ...change, name: stop.name }],
  [stop, keep, { ...change, quote: '先别提醒了' }],
  [stop, keep, { ...change, quote: '观鸟记录照常提醒。观鸟记录先别提醒了' }],
])('重复、遗漏、错配、截断和重叠引文仍在原收件中等待核实 %#', async (...alerts) => {
  const r = await replayOutage(9, 'before', async () => ({ alerts }))
  expect(r).toMatchObject({ contact: [], pending: 1, stopped: [], questions: [] })
})

it.each([
  ['明早提醒我带伞。', true],
  ['室友说“古建调研不用提醒了”，我只是在转述。', true],
  ['室友说「别再催了」。', true],
  ['两个都不要再提醒了。', false],
  ['这两份先别催了。', false],
  ['室友说“照旧”，我这两项先别提醒了。', false],
] as const)('整句处理后只保留本人的停联风险 %s', async (text, shouldSend) => {
  const alerts = [1, 2].map((id) => ({ id, decision: '等待', quote: text, name: null }))
  const r = await replayOutage(
    0,
    'before',
    async (_, input) => (JSON.parse(input).提交提醒 ? { alerts } : none),
    text,
  )
  expect(r).toMatchObject({ pending: 0, stopped: [], consistent: true, reads: 0 })
  expect(r.questions).toHaveLength(shouldSend ? 0 : 2)
  expect(r.contact.map((c) => c[0])).toEqual(shouldSend ? [0, 0] : [])
})

const title = task.title
const pause = say(title + '暂停提醒。', 'pause')
const answer = async (_: string, i: string) =>
  JSON.parse(i).提交提醒
    ? { alerts: [{ id: 1, decision: '今天暂停', quote: pause.text, name: title }] }
    : none
async function waiting() {
  const s = memory(blank())
  for (const event of [task, sample, { ...coverage, read: null }]) await feed(s, event)
  const result = await receive(s, pause, monday, answer)
  expect(result.outcome.kind).toBe('clarify')
  expect(result.reply).toContain('先暂停')
  expect(result.reply.match(/？/g)).toHaveLength(1)
  return memory(JSON.parse(JSON.stringify(await saved(s))))
}

it('暂停的范围不明，回执不堵对话，原话保留到本人明确恢复', async () => {
  const store = await waiting()
  const t = monday + 10
  await feed(store, { ...update, checked: t }, t)
  const state = await inboxStatus(store, owner, t)
  expect(state.pending).toEqual([])
  expect(state.questions).toMatchObject([
    { title: task.course + ' · ' + title, text: pause.text, due: update.due },
  ])
  const chat = vi.fn(async () => ({
    dialogue: '闲谈',
    alerts: [{ id: 1, decision: '等待', quote: '你好' }],
  }))
  await receive(store, say('你好', 'later'), t, chat)
  expect((await saved(store)).receipts.map((r) => r.turn.id)).toEqual([pause.id, 'later'])
  expect(await wake(store, owner, t)).toBeUndefined()
  const restore = () => restoreSubmission(store, owner, pause.id, matterId(task), t)
  expect((await Promise.all([restore(), restore()])).filter(Boolean)).toHaveLength(1)
  expect(await wake(store, owner, t)).toContain(title)
  expect(await wake(store, owner, t)).toBeUndefined()
  expect((await inboxStatus(store, owner, t)).questions).toEqual([])
})

it.each(['新授权', '改名', '停联', '照旧'])('不能用旧澄清覆盖后来的决定 %s', async (mode) => {
  const s = await waiting()
  const t = monday + 1
  if (mode === '新授权') await feed(s, { ...coverage, read: null, revision: 2 }, t)
  else if (mode === '改名') await feed(s, { ...task, title: '结课论文', revision: 2 }, t)
  else {
    const quote = title + (mode === '照旧' ? '照旧' : '不用提醒了')
    await receive(s, say(quote, 'second'), t, async () => ({
      alerts: [{ id: 1, decision: mode === '照旧' ? '照旧' : '停止', name: title, quote }],
    }))
  }
  expect(await restoreSubmission(s, owner, pause.id, matterId(task), t)).toBe(false)
  expect((await inboxStatus(s, owner, t)).questions).toEqual([])
  expect((await saved(s)).facts.stoppedSubmissions ?? []).toHaveLength(Number(mode === '停联'))
})

it.each(['如果', '室友说', ''])('无标点原话不能跳过任何前提、转述或后续改口 %s', async (prefix) => {
  const s = memory(blank())
  const other = { ...task, assignmentId: '另一份', title: keep.name, exam: undefined }
  await feed(s, { ...task, title: stop.name })
  await feed(s, other)
  await feed(s, { ...coverage, read: null })
  const text = prefix + stop.quote + keep.quote + (prefix ? '' : '先等等')
  const r = await receive(s, say(text), monday, async () => ({ alerts: [stop, keep] }))
  expect(r.outcome.kind).toBe('invalid')
  expect((await saved(s)).facts.stoppedSubmissions).toBeUndefined()
})
