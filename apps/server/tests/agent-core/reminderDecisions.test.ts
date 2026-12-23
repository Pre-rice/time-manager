import { expect, it } from 'vitest'
import { receive, receiveByScope, resume, resumeContacts, wake } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { decideReminders, type ReminderPart } from '../../src/agent-core/reminderDecisions'
import { courseStore, original, replayOutage } from './restored'
import { memory, monday } from './direct'
import { coverage, feed } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { at } from './week'
import { comparisons, measure, none } from './reminderCases'

const change = (
  quote: string,
  scope: '全部' | '不明' | number[] = '全部',
  except: number[] = [],
): Extract<ReminderPart, { action: string }> => ({
  voice: '本人要求',
  action: '停止',
  duration: '持续',
  quote,
  scope,
  except,
})

// 每句只测一次正确理解。这里直接标注语义，不按旧判断或最终动作生成。
const voices = ['否认', '转述', '假设', '否认', '转述', '否认'] as const
const labels = new Map<string, ReminderPart>()
let n = 0
for (const { group, text } of comparisons) {
  if (labels.has(text)) continue
  switch (group) {
    case '单项':
      labels.set(text, change(text, [2]))
      break
    case '非指令':
      labels.set(text, { quote: text, voice: voices[n++]! })
      break
    case '例外':
      labels.set(text, change(text, '全部', [2]))
      break
    case '指代':
      labels.set(text, change(text, '不明'))
      break
    case '近况':
      labels.set(text, { quote: text, voice: '陈述' })
      break
    case '全部':
    case '集体无关':
    case '双误读':
      labels.set(text, change(text))
      break
    default:
      throw Error('缺少标注 ' + text)
  }
}

const read =
  (...parts: ReminderPart[]) =>
  async (_: string, i: string) =>
    JSON.parse(i).约定 ? { parts } : none

it('履约只看集合，重叠的矛盾仅影响交集，不从例外产生恢复指令', () => {
  const a = change('A', '全部', [2, 4])
  const b = { ...change('B', [1, 2]), action: '维持' } as const
  expect(decideReminders(4, [a, b])).toEqual(['澄清', '维持', '停止', '无变更'])
  expect(decideReminders(4, [b, a, a])).toEqual(decideReminders(4, [a, b]))
  expect(decideReminders(4, [change('C', '不明', [3])])).toEqual(['澄清', '澄清', '无变更', '澄清'])
})

it.each([...labels])('正确理解后，重启、恢复并同时提前两门作业 %s', async (text, part) => {
  const row = await replayOutage(0, 'before', read(part), text, [], receiveByScope)
  const group = comparisons.find((c) => c.text === text)!.group
  const sent =
    group === '单项'
      ? [1]
      : group === '例外'
        ? [2]
        : ['近况', '非指令'].includes(group)
          ? [1, 2]
          : []
  const stopped =
    group === '单项'
      ? [2]
      : group === '例外'
        ? [1]
        : ['全部', '集体无关', '双误读'].includes(group)
          ? [1, 2]
          : []
  const waiting = group === '指代' ? [1, 2] : []
  expect(row.consistent).toBe(true)
  expect(row.reads).toBe(0)
  expect(measure(row)).toEqual({
    sent,
    onTime: sent,
    stopped,
    paused: [],
    waiting,
    questions: waiting.length ? 1 : 0,
    closed: true,
    requests: sent.length === 2 ? 5 : 4,
  })
})
const firstId = matterId(original[0]!)
const secondId = matterId(original[1]!)
const except = '观鸟记录之外的提醒都取消。'
const unparsed = async () => null

it('后到的撤回仍可拦住前一句保留的例外，恢复后按序办完', async () => {
  const row = await replayOutage(
    10,
    'before',
    async (s, i) => {
      const text = JSON.parse(i).本人原话
      if (text === except) return read(change(text, '全部', [2]))(s, i)
      expect(text).toBe('观鸟记录也算了。')
      return read(change(text, [2]))(s, i)
    },
    except,
    [],
    receiveByScope,
  )
  expect(row).toMatchObject({
    contact: [],
    pending: 0,
    questions: [],
    stopped: [firstId, secondId],
    consistent: true,
  })
  expect(row.replies).toEqual([
    expect.stringContaining('古建调研'),
    expect.stringContaining('观鸟记录'),
  ])
})

it('服务仍中断，不能靠旧的短句规则提前放行。恢复后只补发一次', async () => {
  const a = change('古建调研不用再提醒了，', [1])
  const b = { ...change('观鸟记录照常提醒。', [2]), action: '维持' } as const
  const row = await replayOutage(0, 'after', read(a, b), a.quote + b.quote, [], receiveByScope)
  expect(row.deliveries).toEqual([{ minute: 3, alert: true, subjects: [secondId], updated: true }])
  expect(row.stopped).toEqual([firstId])
})

it('改口不明与其他交代共存，按序办完普通对话后仍然只等待有歧义的那一项', async () => {
  const a = { ...change('古建调研先别发了，', [1]), duration: '不明' } as const
  const b = { quote: '我刚到图书馆。', voice: '陈述' } as const
  const row = await replayOutage(
    0,
    'before',
    async (s, i) => {
      if (!JSON.parse(i).约定) expect(JSON.parse(i).本人这次说).toBe(b.quote)
      return read(a, b)(s, i)
    },
    a.quote + b.quote,
    [],
    receiveByScope,
  )
  expect(measure(row)).toMatchObject({
    sent: [2],
    onTime: [2],
    stopped: [],
    waiting: [1],
    questions: 1,
    closed: true,
  })
})

it('同句只扣一次，两项撤回办完后仍保留另一项交代的原文', async () => {
  const a = change('这两份提交通知都停掉，')
  const b = { quote: '明天的课几点开始？', voice: '询问' } as const
  const seen: string[] = []
  const row = await replayOutage(
    0,
    'before',
    async (s, i) => {
      if (!JSON.parse(i).约定) seen.push(JSON.parse(i).本人这次说)
      return read(a, b)(s, i)
    },
    a.quote + b.quote,
    [],
    receiveByScope,
  )
  expect(seen).toEqual([b.quote])
  expect(row).toMatchObject({
    contact: [],
    pending: 0,
    questions: [],
    stopped: [firstId, secondId],
  })
})

it('收件时选定的范围不会跟着课程授权换版。已保存的判断跨重启不重读', async () => {
  const { store } = await courseStore()
  const message = say('这两份都停。')
  await receiveByScope(store, message, monday, unparsed)
  const ask = read(change(message.text))
  expect(await resumeContacts(store, owner, monday + 1, ask)).toEqual({
    id: message.id,
    complete: true,
  })
  const fresh = memory(JSON.parse(JSON.stringify(await saved(store))))
  await feed(
    fresh,
    { ...coverage, read: null, revision: 2, courseId: original[0]!.courseId },
    monday + 2,
  )
  const receipt = await resume(fresh, owner, monday + 3, async () => {
    throw Error('不应重读')
  })
  expect(receipt?.reply).toContain('提醒约定已变化')
  expect((await saved(fresh)).facts.stoppedSubmissions).toEqual([
    { turn: message.id, matterId: secondId },
  ])
  for (const { courseId, assignmentId } of original)
    await feed(fresh, { ...update, courseId, assignmentId, checked: monday + 4 }, monday + 4)
  await wake(fresh, owner, monday + 4, unparsed)
  expect((await saved(fresh)).state.contacts.map((c) => c.subjects.map((s) => s.id))).toEqual([
    [firstId],
  ])
})

it('今天按收件时区计算。跨午夜恢复不延长暂停，不影响同句永久撤回', async () => {
  const { store } = await courseStore()
  const a = { ...change('古建调研今天不要提醒了。', [1]), duration: '今天' } as const
  const b = change('观鸟记录以后都不用提醒。', [2])
  const message = say(a.quote + b.quote)
  await receiveByScope(store, message, monday, unparsed)
  const book = await saved(store)
  book.prefs.timeZone = 'America/New_York'
  const fresh = memory(book)
  const result = await receive(fresh, message, at(2, 0), read(a, b))
  expect(result.reply).toContain('暂停时段已过')
  expect(result.alerts?.[0]?.until).toBe(at(2, 0))
  expect((await saved(fresh)).facts.stoppedSubmissions).toEqual([
    { turn: message.id, matterId: secondId },
  ])
})

it('失去范围、错引、越界、重复编号和矛盾字段均不能让普通对话结清撤回', async () => {
  const a = change(except)
  for (const parts of [
    [],
    [null],
    [{ ...a, scope: [] }],
    [{ ...a, scope: [2, 2] }],
    [{ ...a, scope: [3] }],
    [{ ...a, except: [1, 2] }],
    [{ ...a, except: [2, 2] }],
    [{ ...a, scope: [1], except: [2] }],
    [{ ...a, quote: except.slice(1) }],
    [{ ...a, voice: '转述' }],
    [{ ...a, confirmedAt: monday }],
    [
      { quote: '观鸟', voice: '陈述' },
      { ...a, quote: except.slice(2) },
    ],
  ]) {
    const row = await replayOutage(
      0,
      'before',
      async (_, i) => (JSON.parse(i).约定 ? { parts } : none),
      except,
      [],
      receiveByScope,
    )
    expect(row, JSON.stringify(parts)).toMatchObject({
      contact: [],
      pending: 1,
      stopped: [],
      questions: [],
      replies: [],
    })
  }
})
