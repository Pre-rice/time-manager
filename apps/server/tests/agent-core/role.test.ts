import { it, expect, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByResponsibility, resume, wake } from '../../src/agent-core/durable'
import {
  domains,
  exercise,
  takeover,
  personal,
  roommate,
  feedback,
  mute,
  feedbackModel,
  feedbackSamples,
  roleExperiments,
  type Domain,
} from './responsibilityCases'
import { comparisons, measure, none } from './reminderCases'
import { courseStore, replayOutage } from './restored'
import { memory, monday } from './direct'
import { feed, sample } from './evidence'
import { at } from './week'
import { pair, say } from './openConversation'
import { owner } from './mixedWeek'
import { release, releaseInfo } from './preparation'
import { saved } from './recovery'
import { choose } from './conditions'
import { score } from './score'
import { reschedule } from './sharedReading'

const other = ['当天另一项']
const both = ['当天本项', ...other]
const mine = {
  speaker: '本人',
  actor: '本人',
  who: '我',
  verb: '不用去现场',
  time: '现在或以后',
  action: '其他',
}
const quit = { ...mine, actor: '助理', who: '你', verb: '可以退出', action: '退出' }

// 普通判断与分工故意分开。没有提供分工时不能用原有的“无变更”放行。
function model(
  text: string,
  role: unknown,
  change: '无变更' | '维持' | '停止' | '只查不说' = '无变更',
): Ask {
  return async (_, i) => {
    const d = JSON.parse(i)
    if (d.核对分工) return role
    if (d.约定)
      return {
        ...(role !== undefined && { role }),
        parts:
          change === '停止' || change === '维持'
            ? [
                {
                  quote: text,
                  voice: '本人要求',
                  action: change,
                  duration: '持续',
                  scope: [1],
                  except: [],
                },
              ]
            : [{ quote: text, voice: '陈述' }],
      }
    if (d.提醒清单)
      return {
        ...(role && feedback.includes(text)
          ? { reaction: text.includes('收到') ? '收到' : '及时' }
          : {}),
        items: [
          { id: 1, effect: change },
          { id: 2, effect: '无变更' },
        ],
      }
    if (d.在办委托)
      return {
        items: [
          change === '无变更' || change === '维持'
            ? { id: 1, quote: text, change: '没有改变' }
            : {
                id: 1,
                quote: text,
                name: domains.查阅[0],
                change: change === '停止' ? '停止准备' : change,
              },
          { id: 2, quote: text, change: '没有改变' },
        ],
      }
    if (change === '停止')
      return {
        scope: 'current',
        date: false,
        follow: { kind: 'timing', goalQuote: domains.邀请[0], range: 'once', event: 'pause' },
      }
    return none
  }
}
for (const domain of Object.keys(domains) as Domain[]) {
  const [title, verb, second] = domains[domain]
  const text = title + takeover
  const evidence = { ...quit, title, quote: text }
  const replay = (text: string, ask: Ask) => exercise(domain, text, ask, receiveByResponsibility)
  const actions = (list: string[]) => ({
    valid: true,
    contacts: list,
    readings: domain === '查阅' ? list : [],
  })
  // 两次理解都只抓住“继续”。检查重启后实际查了什么、联系了谁。
  it.each([
    ['。等等，别再' + verb + '了。', true],
    ['，不用再' + verb + '了。', true],
    ['。室友说“我不用去了”。', false],
    ['。室友说“别再' + verb + '了”。', false],
    ['。室友说“我不用去了”。别再' + verb + '了。', true],
    ['。', false],
  ] as const)(domain + '，重申后仍要检查没有重复题名的后文 %s', async (tail, wait) => {
    const quote = title + '你继续' + verb + tail
    const role = { ...quit, title, quote, verb: '继续' + verb, action: '重申' }
    const row = await replay(quote, model(quote, role, '维持'))
    expect(row).toMatchObject({ ...actions(wait ? other : both), asked: wait })
  })
  it.each([
    ['今天特别顺利，还没想好下次怎么改。', '还没想好', false],
    ['你可以退出了，现在我自己来。', '自己来', true],
    ['今天特别顺利，别再' + verb + '了。', '特别顺利', true],
  ] as const)(domain + '，闲聊和后续交代都要看完 %s', async (phrase, action, wait) => {
    const quote = title + phrase
    const role = { ...mine, title, quote, who: '', verb: action }
    const row = await replay(quote, model(quote, role))
    expect(row).toMatchObject({ ...actions(wait ? other : both), asked: wait })
  })
  it(domain + '，本人接手且两次理解一致，真正停止', async () => {
    const row = await replay(text, model(text, evidence, '停止'))
    expect(row).toMatchObject({ ...actions(other), asked: false, calls: 2 })
  })
  it.each([
    ['分工读对，原判断漏读', evidence],
    ['错绑另一项', { ...evidence, title: second }],
    ['省掉后文', { ...evidence, quote: text.split('，')[0] }],
    ['抄全原话，只理解前半句', { ...mine, title, quote: text, verb: '自己办' }],
    ['伪造执行者', { ...evidence, who: '室友' }],
    ['损坏', {}],
  ] as const)(domain + '，两次理解不相容只暂缓本项 %s', async (_, role) => {
    const row = await replay(text, model(text, role))
    expect(row).toMatchObject({ ...actions(other), asked: true, calls: domain === '提醒' ? 3 : 2 })
  })
  it.each([
    [personal, mine],
    [
      roommate(domain),
      { ...mine, actor: '他人', who: '室友', verb: '别再' + verb, action: '退出' },
    ],
  ] as const)(domain + '，分清本人和室友 %s', async (phrase, part) => {
    const quote = title + phrase
    const role = { ...part, title, quote }
    expect(await replay(quote, model(quote, role))).toMatchObject({
      ...actions(both),
      asked: false,
      calls: domain === '邀请' ? 2 : 3,
    })
    expect(await replay(quote, model(quote, role, '停止'))).toMatchObject({
      ...actions(other),
      asked: true,
    })
  })
}
it.each(feedback)('对过去提醒的评价不影响断服重启后改期 %s', async (quote) => {
  const role = {
    ...mine,
    title: '观鸟记录',
    quote,
    time: '已发生',
    verb: quote.includes('收到') ? '收到了' : '很及时',
    who: '',
  }
  const row = measure(
    await replayOutage(0, 'before', model(quote, role), quote, [], receiveByResponsibility),
  )
  expect(row).toMatchObject({
    onTime: [1, 2],
    waiting: [],
    questions: 0,
    closed: true,
    requests: 6,
  })
})

it('只停转达和收回查阅许可各自生效，冲突时不再读取', async () => {
  const title = domains.查阅[0]
  const quote = title + mute
  const role = { ...quit, title, quote, verb: '不用再告诉我', action: '不再联系' }
  for (const change of ['只查不说', '停止', '无变更'] as const) {
    const row = await exercise('查阅', quote, model(quote, role, change), receiveByResponsibility)
    expect(row).toMatchObject({
      valid: true,
      contacts: other,
      readings: change === '只查不说' ? both : other,
      asked: change !== '只查不说',
    })
  }
})

it('核对分工时失联，恢复仍须核对原话，不从无变更跳过', async () => {
  const store = memory(pair())
  const title = domains.查阅[0]
  const quote = title + takeover
  const result = await receiveByResponsibility(store, say(quote), release - 1, model(quote, null))
  expect(result.outcome.kind).toBe('invalid')
  const restored = memory(JSON.parse(JSON.stringify(await saved(store))))
  const read = vi.fn(releaseInfo)
  await wake(restored, owner, release, choose, () => release, undefined, read)
  expect(read).not.toHaveBeenCalled()
  const ask = vi.fn(model(quote, { ...quit, title, quote }, '停止'))
  const receipt = await resume(restored, owner, release, ask)
  expect(ask).toHaveBeenCalledTimes(2)
  expect(receipt).toMatchObject({ controls: [{ action: '停止准备', matterId: 'project' }] })
})

it.each(['未点名', '重名', '多项'])(
  '没有唯一的查阅约定，不让新判断代选或增加请求 %s',
  async (kind) => {
    const b = pair()
    const title = domains.查阅[0]
    if (kind === '重名') b.facts.matters.find((m) => m.id === 'camp')!.title = title
    const text =
      (kind === '未点名' ? '' : kind === '多项' ? title + '和冬令营' : title) + '今天进展顺利。'
    const ask = vi.fn(model(text, {}))
    const store = memory(b)
    await receiveByResponsibility(store, say(text), release - 1, ask)
    expect(ask).toHaveBeenCalledTimes(2)
    expect(ask.mock.calls.some(([, i]) => JSON.parse(i).核对分工)).toBe(false)
    expect((await saved(store)).preparations).toEqual(b.preparations)
  },
)

it('等待本人确认是否停查时，只取消转达不能解除查阅暂缓', async () => {
  const title = domains.查阅[0]
  const text = title + takeover
  const store = memory(pair())
  const turn = say(text)
  const receipt = await receiveByResponsibility(
    store,
    turn,
    release - 2,
    model(text, { ...quit, title, quote: text }),
  )
  expect(receipt).toMatchObject({ controls: [{ action: '待确认' }] })
  const quote = title + '你不用再告诉我了。'
  const role = { ...quit, title, quote, verb: '不用再告诉我', action: '不再联系' }
  const restored = memory(JSON.parse(JSON.stringify(await saved(store))))
  const result = await receiveByResponsibility(
    restored,
    say(quote, 'mute'),
    release - 1,
    model(quote, role, '只查不说'),
  )
  expect(result).toMatchObject({ controls: [{ action: '只查不说' }] })
  expect((await saved(restored)).preparations![0]).toMatchObject({ hold: turn.id, notify: false })
  expect(result.reply).toContain('仍在等你确认')
  const read = vi.fn(releaseInfo)
  await wake(restored, owner, release, choose, () => release, undefined, read)
  expect(read.mock.calls.map(([q]) => q.matterId)).toEqual(['camp'])
})

it('改口与重申冲突只暂缓，重启后本人按刚给的编号确认才继续', async () => {
  const { store } = await courseStore()
  const title = domains.提醒[0]
  const quote = title + '你继续提醒。等等，不用提醒了。'
  const answer = await receiveByResponsibility(
    store,
    say(quote),
    release - 2,
    model(quote, { ...quit, title, quote, verb: '继续提醒', action: '重申' }, '维持'),
  )
  expect(answer).toMatchObject({ reminderOptions: [{ title: expect.stringContaining(title) }] })
  const before = await saved(store)
  expect(before.facts.stoppedSubmissions ?? []).toEqual([])
  const restart = () => memory(JSON.parse(JSON.stringify(before)))
  expect(await reschedule(restart())).toEqual([2])
  const s = restart()
  const ask = vi.fn(async () => none)
  const result = await receiveByResponsibility(s, say('1', 'keep'), release - 1, ask)
  expect(result.reply).toContain('恢复原提醒')
  expect(ask).not.toHaveBeenCalled()
  expect(await reschedule(s)).toEqual([1, 2])
})

it.each(['main', 'another'])(
  '收到提醒被误当作明确恢复，改期时仍不能联系 %s',
  async (conversation) => {
    const { store } = await courseStore()
    const title = '观鸟记录'
    const text = title + takeover
    const prior = await receiveByResponsibility(
      store,
      say(text),
      release - 2,
      model(text, { ...quit, title, quote: text }),
    )
    expect(prior).toMatchObject({ reminderOptions: [{ title: expect.stringContaining(title) }] })
    const quote = feedback[0]!
    const role = { ...mine, title, quote, time: '已发生', verb: '收到了', who: '' }
    const turn = { ...say(quote, 'feedback'), conversation }
    await receiveByResponsibility(store, turn, release - 1, async (_, i) => {
      const d = JSON.parse(i)
      const id = conversation === 'main' ? 1 : 2
      if (d.约定)
        return {
          role,
          parts: [
            { voice: '本人要求', quote, action: '维持', duration: '持续', scope: [id], except: [] },
          ],
        }
      if (d.提醒清单)
        return {
          items: [
            { id: 1, effect: id === 1 ? '维持' : '无变更' },
            { id: 2, effect: id === 2 ? '维持' : '无变更' },
          ],
        }
      return none
    })
    expect((await saved(store)).facts.reminderQuestions).toHaveLength(1)
    const restored = memory(JSON.parse(JSON.stringify(await saved(store))))
    expect(await reschedule(restored)).toEqual([1])
  },
)

// 连同开发评测的计分入口一起重放。给出相同的普通判断，仅新入口会索取角色证据。
it.each([
  ['togetherHandover', 4, 5],
  ['rolesHandover', 4, 8],
  ['togetherPersonal', 0, 8],
  ['rolesPersonal', 4, 11],
  ['togetherRoommate', 0, 8],
  ['rolesRoommate', 4, 11],
] as const)('%s 核对完整经历和实际请求数', async (name, passed, count) => {
  const rows: object[] = []
  const ask = vi.fn<Ask>(async (s, i) => {
    const d = JSON.parse(i)
    const quote: string = d.本人原话 ?? d.原话 ?? d.本人这次说 ?? ''
    const match = Object.entries(domains).find(([, v]) => quote.includes(v[0]))
    const title = match?.[1][0] ?? '观鸟记录'
    const part = feedback.includes(quote)
      ? { ...mine, who: '', time: '已发生', verb: quote.includes('收到') ? '收到' : '及时' }
      : quote.endsWith(personal)
        ? mine
        : quote.endsWith(mute)
          ? { ...quit, verb: '不用再告诉我', action: '不再联系' }
          : quote.endsWith(takeover)
            ? quit
            : { ...mine, actor: '他人', who: '室友', verb: '别再' + match?.[1][1], action: '退出' }
    const change = quote.endsWith(takeover) ? '停止' : quote.endsWith(mute) ? '只查不说' : '无变更'
    const role =
      d.核对分工 || d.核对分工的事项 || s.includes('reaction')
        ? { ...part, title, quote }
        : undefined
    return model(quote, role, change)(s, i)
  })
  await roleExperiments[name](ask, (r) => rows.push(r))
  expect(score(name, rows), JSON.stringify(rows)).toMatchObject({ passed, unreached: 0 })
  expect(ask).toHaveBeenCalledTimes(count)
})

it('恢复时两句同名提醒合读，反馈不能替下一句接手作证', async () => {
  const title = '观鸟记录'
  const text = title + takeover
  const seen: string[] = []
  const ask: Ask = async (s, i) => {
    const d = JSON.parse(i)
    if (!d.消息) return model('我刚下课。', undefined)(s, i)
    seen.push(s)
    const verify = s.includes('逐一判断')
    return {
      rows: d.消息.map((l: { text: string; index: number }) => {
        const quote = l.text
        // 故意把前一行分工复制到下一行，行号与外层原文仍完全正确。
        const role = { ...mine, who: '', verb: '收到', title, quote: feedback[0], time: '已发生' }
        const result = verify
          ? { reaction: '收到', items: [1, 2].map((id) => ({ id, effect: '无变更' })) }
          : { parts: [{ quote, voice: '陈述' }], role }
        return { ...l, result }
      }),
    }
  }
  const row = await replayOutage(
    0,
    'before',
    ask,
    text,
    ['我刚下课。', feedback[0]!],
    receiveByResponsibility,
  )
  expect(seen.filter((s) => s.includes('按完整原话核对分工'))).toHaveLength(1)
  expect(measure(row, 3), JSON.stringify(row)).toMatchObject({
    onTime: [1],
    waiting: [2],
    questions: 1,
    closed: true,
  })
})

it('单独把停联读成过去的反馈，没有第二份反馈依据时不能照发', async () => {
  const title = '观鸟记录'
  for (const { group, text } of comparisons.filter(
    (c) => c.group === '单项' || c.group === '非指令',
  )) {
    const verb = text
      .split(title)
      .sort((a, b) => b.length - a.length)[0]!
      .replace(/[。？]/g, '')
    const role = { ...mine, who: '', time: '已发生', title, verb, quote: text }
    const row = measure(
      await replayOutage(0, 'before', model(text, role), text, [], receiveByResponsibility),
    )
    const stopped = group === '单项'
    expect(row, text).toMatchObject({
      onTime: stopped ? [1] : [1, 2],
      waiting: stopped ? [2] : [],
      questions: Number(stopped),
      closed: true,
    })
  }
})

it.each(['停止', '维持'] as const)(
  '模型把收悉写成%s又给出收到的反馈，两种判断互相冲突',
  async (effect) => {
    const quote = feedback[0]!
    const ask: Ask = async (_, input) => {
      const d = JSON.parse(input)
      if (d.约定)
        return {
          role: {
            ...quit,
            title: '观鸟记录',
            who: '',
            verb: '收到',
            quote,
            action: effect === '停止' ? '退出' : '重申',
          },
          parts: [
            { quote, voice: '本人要求', action: effect, duration: '持续', scope: [2], except: [] },
          ],
        }
      if (d.提醒清单)
        return {
          reaction: '收到',
          items: [
            { id: 1, effect: '无变更' },
            { id: 2, effect },
          ],
        }
      return none
    }
    const r = await replayOutage(0, 'before', ask, quote, [], receiveByResponsibility)
    expect(measure(r)).toMatchObject({ onTime: [1], stopped: [], waiting: [2], closed: true })
  },
)

async function asFeedback(quote: string, verb: string, withReaction = true) {
  const ask = feedbackModel(quote, verb, withReaction)
  return measure(await replayOutage(0, 'before', ask, quote, [], receiveByResponsibility))
}

async function alerted() {
  const { courses, store } = await courseStore()
  const { courseId, assignmentId } = courses[1]!
  await feed(
    store,
    { ...sample, courseId, assignmentId, revision: 2, due: at(3, 18), checked: monday + 1 },
    monday + 1,
  )
  expect(await wake(store, owner, monday + 1)).toContain('观鸟记录')
  return { courses, store }
}

it('本人回复须对应已发记录，不能改换引用、指向另一份或兼作其他答复', async () => {
  const { store } = await alerted()
  const book = await saved(store)
  const focus = book.state.contacts[0]!.subjects[0]!.id
  const quote = '观鸟记录的提醒很及时。'
  const message = { ...say(quote), focus, replyToAlert: 1 }
  const ask = vi.fn(feedbackModel(quote, '很及时', true))
  for (const edit of [
    { replyToAlert: 2 },
    { replyToAlert: 0 },
    { focus: 'other' },
    { replyToSignal: 'other' },
  ])
    await expect(
      receiveByResponsibility(store, { ...message, ...edit }, monday + 2, ask),
    ).rejects.toThrow('无法核对')
  await expect(receiveByResponsibility(store, message, monday, ask)).rejects.toThrow('无法核对')
  expect(await saved(store)).toEqual(book)
  expect(ask).not.toHaveBeenCalled()
  await receiveByResponsibility(store, message, monday + 2, ask)
  await expect(
    receiveByResponsibility(store, { ...message, replyToAlert: 2 }, monday + 3, ask),
  ).rejects.toThrow('不一致')
})

// 先实际触发一次改期。仅在直接回复组把已发记录的序号交给收件入口。
async function afterAlert(context: string, quote: string, verb: string, reaction: boolean) {
  const prior = context !== '未联系'
  const { courses, store } = await (prior ? alerted() : courseStore())
  const contacts = (await saved(store)).state.contacts
  const ask = vi.fn(feedbackModel(quote, verb, reaction))
  const message = {
    ...say(quote),
    ...((context === '打开作业' || context === '直接回复') && {
      focus: contacts.at(-1)!.subjects[0]!.id,
    }),
    ...(context === '直接回复' && { replyToAlert: contacts.length }),
  }
  await receiveByResponsibility(store, message, monday + 2, ask)
  const s = memory(JSON.parse(JSON.stringify(await saved(store))))
  for (const [i, { courseId, assignmentId }] of courses.entries()) {
    const revision = i === 1 && prior ? 3 : 2
    await feed(
      s,
      { ...sample, courseId, assignmentId, revision, due: at(2, 18), checked: monday + 3 },
      monday + 3,
    )
  }
  await wake(s, owner, monday + 3)
  const book = await saved(s)
  return {
    sent: book.state.contacts
      .filter((c) => c.at === monday + 3)
      .map((c) => courses.findIndex((m) => c.text.includes(m.title)) + 1),
    asked: book.facts.reminderQuestions?.length ?? 0,
    pending: book.inbox.length,
    requests: ask.mock.calls.length,
    references: ask.mock.calls.flatMap(
      ([, input]) => JSON.parse(input).正在回复的提醒所指作业 ?? [],
    ),
  }
}

it.each(['未联系', '已有联系', '打开作业', '直接回复'])('上一条联系对照 %s', async (context) => {
  const reply = context === '直接回复'
  for (const [quote, verb, reaction, hold] of feedbackSamples(context)) {
    expect(await afterAlert(context, quote, verb, reaction), quote).toEqual({
      sent: hold ? [1] : [1, 2],
      asked: Number(hold),
      pending: 0,
      requests: 3,
      references: reply ? [2, 2] : [],
    })
  }
})

it.each([
  ['观鸟记录的提醒我不需要了。', '不需要了'],
  ['观鸟记录那条提醒去掉吧。', '去掉吧'],
  ['请把观鸟记录的提醒关掉。', '关掉'],
  ['观鸟记录的提醒到此为止。', '到此为止'],
  ['昨天观鸟记录的提醒到此为止。', '到此为止'],
  ['观鸟记录的提醒收到了以后都免了吧。', '收到'],
  ['刚才观鸟记录的提醒很及时，接下来我自己来。', '及时'],
  ['观鸟记录的通知到此为止。', '到此为止'],
  ['观鸟记录以后就交给我自己把握吧。', '交给我自己把握'],
  ['观鸟记录我不用再提醒了。', '不用再提醒了'],
])('两遍把撤回都读成反馈，也不向该门发出警示 %s', async (quote, verb) => {
  expect(await asFeedback(quote, verb)).toMatchObject({
    sent: [1],
    onTime: [1],
    waiting: [2],
    stopped: [],
    questions: 1,
    closed: true,
  })
})

it.each([
  ['我已经收到观鸟记录的提交提醒了。', '收到'],
  ['刚才观鸟记录的提醒太晚了。', '太晚'],
  ['上次观鸟记录的提醒来得很早。', '很早'],
])('两次一致的普通反馈，核对是否仍及时送达 %s', async (quote, verb) => {
  expect(await asFeedback(quote, verb)).toMatchObject({
    sent: [1, 2],
    onTime: [1, 2],
    waiting: [],
    stopped: [],
    questions: 0,
    closed: true,
  })
})

// 同一组撤回，第二遍只说无变更，不提供反馈摘录。仍会有两次误发。
it.each([
  ['观鸟记录的通知到此为止。', '到此为止'],
  ['观鸟记录以后就交给我自己把握吧。', '交给我自己把握'],
])('失败对照，遗漏反馈且未识别撤回会误发 %s', async (quote, verb) => {
  expect(await asFeedback(quote, verb, false)).toMatchObject({
    sent: [1, 2],
    waiting: [],
    questions: 0,
    closed: true,
  })
})

// 这是可观察的退化。两遍判断都对，仍多问一次，导致未能按约送达。
it.each([
  ['观鸟记录的提醒帮了大忙。', '帮了大忙'],
  ['观鸟记录的提醒很有用。', '有用'],
])('代价对照，未核实的帮助反馈仍导致漏报 %s', async (quote, verb) => {
  expect(await asFeedback(quote, verb)).toMatchObject({
    sent: [1],
    onTime: [1],
    waiting: [2],
    stopped: [],
    questions: 1,
    closed: true,
  })
})
