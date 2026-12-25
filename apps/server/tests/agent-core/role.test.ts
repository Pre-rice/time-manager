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
  roleExperiments,
  type Domain,
} from './responsibilityCases'
import { comparisons, measure, none } from './reminderCases'
import { courseStore, replayOutage } from './restored'
import { memory } from './direct'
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
  change: '无变更' | '停止' | '只查不说' = '无变更',
): Ask {
  return async (_, i) => {
    const d = JSON.parse(i)
    if (d.核对分工) return role
    if (d.约定)
      return {
        ...(role !== undefined && { role }),
        parts:
          change === '停止'
            ? [
                {
                  quote: text,
                  voice: '本人要求',
                  action: '停止',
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
          change === '无变更'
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
