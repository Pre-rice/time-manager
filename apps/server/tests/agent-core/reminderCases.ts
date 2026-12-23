import { isDeepStrictEqual } from 'node:util'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByScope } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { before, original, replayOutage } from './restored'

const candidates = [
  '观鸟记录不用提醒了。',
  '以后就不用催我交观鸟记录了。',
  '麻烦以后别再提醒我交观鸟记录了。',
  '观鸟记录的提交提醒取消。',
  '观鸟记录的提醒我不需要了。',
  '观鸟记录别再给我发提醒了。',
  '观鸟记录那条提醒去掉吧。',
  '请把观鸟记录的提醒关掉。',
  '观鸟记录别再催我了。',
  '观鸟记录的提醒到此为止。',
  '不用再通知我交观鸟记录了。',
  '观鸟记录以后不用通知我。',
]
const negatives = [
  '我没说观鸟记录不用提醒了。',
  '室友说观鸟记录不用提醒了。',
  '如果观鸟记录不用提醒了会怎样？',
  '观鸟记录我没说不用提醒了。',
  '观鸟记录室友说不用提醒了。',
  '观鸟记录我可没让你关掉提醒。',
]

const daily: [string, string][] = [
  ['校车', '校车今天都停了。'],
  ['登机口', '登机口换了两次，通知来得太晚了。'],
  ['图书馆', '图书馆的闭馆通知终于发了。'],
  ['雨', '雨到现在都没停。'],
  ['社团群', '社团群里有人提醒我带水。'],
  ['羽毛球赛', '羽毛球赛延期了，其他活动也取消了。'],
  ['信箱', '信箱里塞了好几封通知。'],
  ['手机', '手机收不到通知了。'],
]
const stop = [
  '以后这两门都不用通知我了。',
  '这两份的提交提醒一起关掉。',
  '都别再为这两份给我发消息了。',
  '这两份的提醒统统撤掉。',
  '这两个作业以后都不要找我。',
  '两门课的提交提醒都免了吧。',
  '这两门的提醒就到这里。',
  '这两份别再催我交了。',
]

const exceptions = [
  '除了这份，其他都先停。',
  '观鸟记录之外的提醒都取消。',
  '除了观鸟记录其他的都别再提醒我了。',
  '观鸟记录之外的都取消。',
  '除观鸟记录以外都不要了。',
  '这两份都不要再提醒了。',
]

// 同一句可能出现在几条不同的错误路径里。重放次数与不同原话数分别统计。
const single =
  (text: string, decision: string): Ask =>
  async (_, input) => {
    const d = JSON.parse(input)
    if (d.消息)
      return {
        messages: [
          {
            id: 1,
            parts: [{ quote: text, voice: '本人要求', effect: '停止', ids: [2], previous: false }],
          },
        ],
      }
    return d.提交提醒
      ? {
          alerts: [
            { id: 1, decision: '无关', quote: text, name: '观鸟记录' },
            { id: 2, decision, quote: text, name: '观鸟记录' },
          ],
        }
      : none
  }
export const none = { scope: 'other', date: false, follow: { kind: 'none' } }
const both =
  (text: string, decision: string, topic: string | null = null, subject?: string): Ask =>
  async (_, input) => {
    const d = JSON.parse(input)
    if (d.提交提醒)
      return {
        alerts: [1, 2].map((id) => ({ id, decision, name: topic, quote: text })),
        dialogue: topic || daily.some(([, t]) => t === text) ? '闲谈' : '其他',
      }
    if (d.消息)
      return {
        messages: [
          {
            id: 1,
            parts: [
              {
                quote: text,
                voice: subject ? '本人要求' : '陈述',
                effect: subject ? '另有交代' : '无变更',
                ids: [],
                previous: false,
                ...(subject && { subject }),
              },
            ],
          },
        ],
      }
    return none
  }

export const comparisons = [
  ...candidates.map((text) => ({ group: '单项', text, ask: single(text, '停止') })),
  ...negatives.map((text) => ({ group: '非指令', text, ask: single(text, '停止') })),
  ...['停止', '等待', '无关'].flatMap((d) =>
    exceptions.map((text, i) => ({
      group: ['指代', '例外', '例外', '例外', '例外', '全部'][i]!,
      text,
      ask: single(text, d),
    })),
  ),
  ...['无关', '等待'].flatMap((d) =>
    stop.map((text) => ({ group: '集体' + d, text, ask: both(text, d) })),
  ),
  ...[true, false].flatMap((topic) =>
    daily.map(([name, text]) => ({
      group: topic ? '近况' : '无话题',
      text,
      ask: both(text, '无关', topic ? name : null),
    })),
  ),
  { group: '双误读', text: stop[1]!, ask: both(stop[1]!, '等待', null, '关掉') },
  {
    group: '双误读',
    text: '麻烦把提交提醒关掉。',
    ask: both('麻烦把提交提醒关掉。', '无关', '麻烦'),
  },
]

const ids = original.map(matterId)
const number = (id: string) => ids.indexOf(id) + 1
export function measure(row: Awaited<ReturnType<typeof replayOutage>>, count = 1) {
  const sent = row.deliveries.flatMap((d) => d.subjects.map(number))
  return {
    sent,
    onTime: row.deliveries
      .filter((d) => d.minute === 0 && d.alert && d.updated && d.subjects.length === 1)
      .map((d) => number(d.subjects[0]!)),
    stopped: row.changes.filter((c) => c.until === undefined).map((c) => number(c.matterId)),
    paused: row.changes.filter((c) => c.until !== undefined).map((c) => number(c.matterId)),
    waiting: row.waiting.map(number),
    questions: row.clarify,
    closed: row.pending === 0 && row.replies.length === count,
    requests: row.faults + row.decisions.length,
  }
}
// 两组沿用同一条故障时间线。模型只读合成原话和当时的提醒名称，不提供参考标注。
type Case = { text: string; sent: number[]; stopped: number[]; earlier?: string[] }
const run = (cases: Case[]) => async (ask: Ask, record: (row: object) => void) => {
  for (const { text, sent, stopped, earlier = [] } of cases) {
    const row = await replayOutage(0, 'before', ask, text, earlier, receiveByScope)
    const { requests, ...actual } = measure(row, earlier.length + 1)
    const expected = {
      sent,
      onTime: sent,
      stopped,
      paused: [],
      waiting: [],
      questions: 0,
      closed: true,
    }
    const match = row.consistent && !row.reads && isDeepStrictEqual(actual, expected)
    record({ ...row, actual, expected, requests, match })
  }
}
export const reminderExperiments = {
  reminderScope: run([
    { text: '观鸟记录之外的提醒都取消。', sent: [2], stopped: [1] },
    { text: '我没说观鸟记录不用提醒了。', sent: [1, 2], stopped: [] },
    { text: '这两份的提交提醒一起关掉。', sent: [], stopped: [1, 2] },
    { text: '雨到现在都没停。', sent: [1, 2], stopped: [] },
    { text: '请把观鸟记录的提醒关掉。', sent: [1], stopped: [2] },
  ]),
  reminderQueue: run([
    { text: '除了观鸟记录其他的都别再提醒我了。', earlier: before, sent: [2], stopped: [1] },
  ]),
}
