import { expect, it } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByScope, receiveTogether } from '../../src/agent-core/durable'
import {
  ModelUnavailable,
  recoveriesPerMinute,
  recoveriesPerDay,
  recoveryFor,
} from '../../src/agent-core/responsibilities'
import { serviceReady, work } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { before, courseStore, replayOutage } from './restored'
import { measure, none, reminderExperiments } from './reminderCases'
import { score } from './score'

const except = '除了观鸟记录其他的都别再提醒我了。'
function result(text: string, verify: boolean) {
  const changed = text === except
  if (verify)
    return {
      items: [
        { id: 1, effect: changed ? '停止' : '无变更' },
        { id: 2, effect: '无变更' },
      ],
    }
  return {
    parts: [
      changed
        ? {
            quote: text,
            voice: '本人要求',
            action: '停止',
            scope: '全部',
            except: [2],
            duration: '持续',
          }
        : { quote: text, voice: '陈述' },
    ],
  }
}
type Line = { index: number; text: string }
const model: Ask = async (system, input) => {
  const data = JSON.parse(input)
  if (data.消息)
    return {
      rows: data.消息.map((l: Line) => ({
        ...l,
        result: result(l.text, system.includes('逐一判断')),
      })),
    }
  if (data.约定) return result(data.本人原话, false)
  if (data.提醒清单) return result(data.原话, true)
  return none
}

it('同一场故障恢复后按原消息结清。两次合读均按一次请求记账', async () => {
  const rows: object[] = []
  await reminderExperiments.reminderQueue(model, (r) => rows.push(r))
  expect(score('reminderQueue', rows)).toMatchObject({ passed: 1, unreached: 0 })
  expect(rows[0]).toMatchObject({ decisions: expect.any(Array), onTime: true, match: true })
  const row = await replayOutage(0, 'before', model, except, before, receiveByScope)
  expect(row.decisions).toHaveLength(8)
  expect(row.decisions.filter((d) => d && typeof d === 'object' && 'rows' in d)).toHaveLength(2)
})

it.each([except, '古建调研今后别再催了。'])(
  '批量恢复时逐句核对，区分明确排除与两次漏读 %s',
  async (text) => {
    const row = await replayOutage(0, 'before', model, text, before, receiveTogether)
    expect(row.decisions.filter((d) => d && typeof d === 'object' && 'rows' in d)).toHaveLength(2)
    expect(measure(row, before.length + 1)).toMatchObject({
      sent: [2],
      onTime: [2],
      closed: true,
      waiting: text === except ? [] : [1],
      stopped: text === except ? [1] : [],
    })
  },
)

it('跨场景沿用同一错误理解，分数必须暴露误发、误停和漏报', async () => {
  const rows: object[] = []
  await reminderExperiments.reminderScope(model, (r) => rows.push(r))
  expect(score('reminderScope', rows)).toMatchObject({ passed: 2, failed: 3, unreached: 0 })
  expect(rows[2]).toMatchObject({
    match: false,
    actual: { sent: [1, 2], stopped: [], closed: true },
  })
})

it.each(['吻合', '分歧', '错引', '涉及约定', '有疑问', '不够具体'])(
  '只复用两次独立核对过的近况，保留原来每句的位置 %s',
  async (mode) => {
    const text =
      mode === '涉及约定'
        ? '观鸟记录我刚交了。'
        : mode === '有疑问'
          ? '图书馆开门了吗？'
          : '图书馆开门了。'
    const topic =
      mode === '涉及约定'
        ? '观鸟记录'
        : mode === '错引'
          ? '开门'
          : mode === '不够具体'
            ? '图'
            : '图书馆'
    const seen: string[] = []
    const ask: Ask = async (s, i) => {
      const data = JSON.parse(i)
      if (data.本人这次说) seen.push(data.本人这次说)
      if (!data.消息) return model(s, i)
      const response = (await model(s, i)) as { rows: Line[] }
      return {
        rows: response.rows.map((row) => ({
          ...row,
          topic: mode === '分歧' && s.includes('逐一判断') ? '图书' : topic,
        })),
      }
    }
    const row = await replayOutage(0, 'before', ask, except, [before[0]!, text], receiveByScope)
    expect(row).toMatchObject({ pending: 0, onTime: true, consistent: true })
    expect(row.replies).toHaveLength(3)
    expect(seen).toEqual(mode === '吻合' ? [before[0]] : [before[0], text])
  },
)

it('合读后新增的事项与近况同名，原先的话题不能替这句办完对话', async () => {
  const store = await pending()
  await work(store, owner, monday, async (s, i) => {
    const answer = (await model(s, i)) as { rows: Line[] }
    return { rows: answer.rows.map((row) => ({ ...row, topic: '自习室' })) }
  })
  const book = await saved(store)
  expect(book.inbox[1]?.otherTopic).toBe('自习室')
  book.facts.matters.push({ id: 'study', title: '自习室', done: false, due: null, remaining: null })
  book.facts.version++
  const fresh = memory(book)
  const seen: string[] = []
  const ask: Ask = async (s, i) => {
    if (JSON.parse(i).本人这次说) seen.push(JSON.parse(i).本人这次说)
    return model(s, i)
  }
  for (let i = 0; i < 3; i++) await work(fresh, owner, monday + 1, ask)
  expect(seen).toEqual(before.slice(0, 2))
  expect((await saved(fresh)).inbox).toHaveLength(0)
})

async function pending() {
  const { store } = await courseStore()
  for (const [i, text] of [before[0]!, before[1]!, except].entries()) {
    await receiveByScope(store, say(text, 'm' + i), monday, async () => {
      throw new ModelUnavailable('flash', 1)
    })
  }
  await serviceReady(store, owner, 'flash', 1, monday)
  return store
}

it('两个进程只能领取一次。写回时有效的撤回不受同批另一行坏判断牵连', async () => {
  const store = await pending()
  let starts = 0
  const damaged: Ask = async (s, i) => {
    starts++
    const answer = (await model(s, i)) as { rows: { result: unknown }[] }
    answer.rows[0]!.result = null
    return answer
  }
  await Promise.all([1, 2].map(() => work(store, owner, monday, damaged)))
  const book = await saved(store)
  expect(starts).toBe(2)
  expect(book.retryMinutes).toHaveLength(2)
  expect(book.inbox.map((e) => e.requests)).toEqual([1, 3, 3])
  expect(book.inbox.map((e) => e.alerts?.map((a) => a.decision))).toEqual([
    undefined,
    undefined,
    ['停止', '照旧'],
  ])
  const fresh = memory(JSON.parse(JSON.stringify(book)))
  await work(fresh, owner, monday + 1, model)
  expect((await saved(fresh)).inbox[1]!.alerts?.map((a) => a.decision)).toEqual(['照旧', '照旧'])
})

it('第二轮原文与编号错位时不写回整批。后续单独核对，不反复合读', async () => {
  const store = await pending()
  let calls = 0
  await work(store, owner, monday, async (s, i) => {
    const answer = (await model(s, i)) as { rows: Line[] }
    if (++calls === 2) answer.rows[1]!.text = answer.rows[0]!.text
    return answer
  })
  const book = await saved(store)
  expect(book.inbox.every((e) => !e.alerts && !e.reviewRecovery)).toBe(true)
  const fresh = memory(book)
  const single: Ask = async (s, i) => {
    expect(JSON.parse(i).消息).toBeUndefined()
    return model(s, i)
  }
  await work(fresh, owner, monday + 1, single)
  await work(fresh, owner, monday + 1, single)
  expect((await saved(fresh)).inbox[2]!.alerts?.[0]?.decision).toBe('停止')
})

it('第二轮服务再次中断，所有参与的收件都记住新故障，恢复后仍可办理', async () => {
  const store = await pending()
  let calls = 0
  await work(store, owner, monday, async (s, i) => {
    if (++calls === 2) throw new ModelUnavailable('flash', 2)
    return model(s, i)
  })
  const book = await saved(store)
  expect(book.inbox.map((e) => e.outage?.epoch)).toEqual([1, 2, 2])
  expect(book.inbox.every((e) => !e.alerts)).toBe(true)
  const fresh = memory(book)
  await serviceReady(fresh, owner, 'flash', 2, monday + 1)
  await work(fresh, owner, monday + 1, model)
  expect((await saved(fresh)).inbox[2]!.alerts?.[0]?.decision).toBe('停止')
})

it('同批两个判断同时等待，均已登记额度。一个先返回也不能释放任何一项', async () => {
  const store = await pending()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let starts = 0
  const result = work(store, owner, monday, async (s, i) => {
    starts++
    if (!s.includes('逐一判断')) await gate
    return model(s, i)
  })
  await new Promise((resolve) => setImmediate(resolve))
  const before = await saved(store)
  release()
  expect(starts).toBe(2)
  expect(before.retryMinutes).toEqual([monday, monday])
  expect(before.inbox.map((e) => e.requests)).toEqual([1, 3, 3])
  expect(before.inbox.every((e) => !e.alerts)).toBe(true)
  await result
  expect((await saved(store)).inbox[2]?.alerts?.[0]?.decision).toBe('停止')
})

it.each(['分钟', '全天'])('仅剩一次%s额度时不成对启动，也不占用同伴的额度', async (period) => {
  const book = await saved(await pending())
  book.retryMinutes =
    period === '分钟'
      ? Array(recoveriesPerMinute - 1).fill(monday)
      : Array.from(
          { length: recoveriesPerDay - 1 },
          (_, i) => monday - 100 + Math.floor(i / recoveriesPerMinute),
        )
  const store = memory(book)
  let starts = 0
  await work(store, owner, monday, async (s, i) => {
    starts++
    expect(JSON.parse(i).消息).toBeUndefined()
    return model(s, i)
  })
  const after = await saved(store)
  expect(starts).toBe(1)
  expect(after.inbox.map((e) => e.requests)).toEqual([1, 2, 1])
  expect(after.retryMinutes?.length).toBe(book.retryMinutes.length + 1)
  expect(after.inbox.every((e) => !e.alerts)).toBe(true)
  expect(after.inbox[2]?.outage?.epoch).toBe(1)
})

it('两个故障倒序返回，整批只认最近一次，旧信号不能恢复', async () => {
  const store = await pending()
  await work(store, owner, monday, async (s) => {
    if (s.includes('逐一判断')) throw new ModelUnavailable('flash', 3)
    await new Promise((resolve) => setImmediate(resolve))
    throw new ModelUnavailable('flash', 2)
  })
  const after = await saved(store)
  expect(after.inbox.map((e) => e.outage?.epoch)).toEqual([1, 3, 3])
  await serviceReady(store, owner, 'flash', 2, monday + 1)
  const stale = await saved(store)
  expect([1, 2].map((i) => recoveryFor(stale, i).kind)).toEqual(['blocked', 'blocked'])
  await serviceReady(store, owner, 'flash', 3, monday + 1)
  await work(store, owner, monday + 1, model)
  expect((await saved(store)).inbox[2]?.alerts?.[0]?.decision).toBe('停止')
})
