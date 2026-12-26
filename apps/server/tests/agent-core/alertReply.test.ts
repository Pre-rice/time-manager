import { expect, it, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import {
  receiveByResponsibility,
  restoreSubmission,
  wake,
  type Store,
} from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { coverage, feed, sample } from './evidence'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { feedbackModel, feedbackSamples } from './responsibilityCases'
import { none } from './reminderCases'
import { courseStore, original } from './restored'
import { at } from './week'

const title = '观鸟记录'
const nextDay = at(2, 9)
const change = async (store: Store, index: number, revision: number, now: number, due: number) => {
  const { courseId, assignmentId } = original[index]!
  await feed(store, { ...sample, courseId, assignmentId, revision, due, checked: now }, now)
}

// 两次改期产生两条不同的联系。改约只换提醒许可，不动学校日期。
async function history(revised: boolean) {
  const { store } = await courseStore()
  await change(store, 1, 2, monday + 1, at(3, 18))
  expect(await wake(store, owner, monday + 1)).toContain(title)
  if (revised)
    await feed(
      store,
      {
        ...coverage,
        courseId: original[1]!.courseId,
        revision: 2,
        read: null,
        warn: '以后这门的改期也请告诉我。',
      },
      monday + 2,
    )
  await change(store, 1, 3, nextDay, at(3, 16))
  expect(await wake(store, owner, nextDay)).toContain(title)
  const book = await saved(store)
  expect(book.state.contacts).toHaveLength(2)
  return { book, focus: book.state.contacts[0]!.subjects[0]!.id }
}

function decide(quote: string, action: '停止' | '维持'): Ask {
  return async (_, input) => {
    const d = JSON.parse(input)
    if (d.约定)
      return {
        ...(d.核对分工的事项 && {
          role: {
            title,
            quote,
            speaker: '本人',
            actor: '助理',
            who: '',
            time: '现在或以后',
            action: action === '停止' ? '不再联系' : '重申',
            verb: action === '停止' ? '不用再提醒' : '继续提醒',
          },
        }),
        parts: [{ quote, voice: '本人要求', action, duration: '持续', scope: [2], except: [] }],
      }
    if (d.提醒清单)
      return {
        items: [
          { id: 1, effect: '无变更' },
          { id: 2, effect: action },
        ],
      }
    return none
  }
}

it.each(['只改期', '改约前的消息', '改约后的消息', '旧存档', '无引用'])(
  '重启后核对回复对应的约定，另一门照报 %s',
  async (kind) => {
    const { book, focus } = await history(kind !== '只改期')
    const quote = '观鸟记录不用再提醒了。'
    const input =
      kind === '无引用'
        ? say(quote)
        : { ...say(quote), focus, replyToAlert: kind === '改约后的消息' ? 2 : 1 }
    if (kind === '旧存档') delete book.state.contacts[0]!.basis
    const store = memory(book)
    const ask = vi.fn(decide(quote, '停止'))
    const receipt = await receiveByResponsibility(store, input, nextDay + 1, ask)
    const s = memory(JSON.parse(JSON.stringify(await saved(store))))
    await change(s, 0, 2, nextDay + 2, at(2, 18))
    await change(s, 1, 4, nextDay + 2, at(2, 18))
    const text = await wake(s, owner, nextDay + 2)
    expect(text).toContain('古建调研')
    expect(text).not.toContain(title)
    const { facts, inbox } = await saved(s)
    const stale = kind === '改约前的消息' || kind === '旧存档'
    expect(inbox).toEqual([])
    expect(facts.stoppedSubmissions?.map((t) => t.matterId) ?? []).toEqual(stale ? [] : [focus])
    expect(facts.reminderQuestions?.map((t) => t.matterId) ?? []).toEqual(stale ? [focus] : [])
    if (stale) expect(receipt.reply).toContain('当前约定')
    expect(ask).toHaveBeenCalledTimes(2)
  },
)

it('回复时原约仍有效，两遍判断之间换约也不能改到新约上', async () => {
  const { book, focus } = await history(false)
  const store = memory(book)
  const quote = '观鸟记录不用再提醒了。'
  const model = decide(quote, '停止')
  const response = await receiveByResponsibility(
    store,
    {
      ...say(quote),
      focus,
      replyToAlert: 2,
    },
    nextDay + 1,
    async (system, input) => {
      if (JSON.parse(input).提醒清单)
        await feed(
          store,
          { ...coverage, courseId: original[1]!.courseId, revision: 2, read: null },
          nextDay + 1,
        )
      return model(system, input)
    },
  )
  expect(response.reply).toContain('提醒约定已变化')
  expect((await saved(store)).facts.stoppedSubmissions ?? []).toEqual([])
  await change(store, 1, 4, nextDay + 2, at(2, 18))
  expect(await wake(store, owner, nextDay + 2)).toContain(title)
})

it('同一句继续提醒，回复旧联系不能替本人解除疑问，回复当前联系才能恢复', async () => {
  const { book, focus } = await history(true)
  const s = memory(book)
  const send = (text: string, id: string, position: number, minute: number) =>
    receiveByResponsibility(
      s,
      { ...say(text, id), focus, replyToAlert: position },
      nextDay + minute,
      decide(text, minute === 1 ? '停止' : '维持'),
    )
  await send('观鸟记录不用再提醒了。', 'stop', 1, 1)
  expect((await saved(s)).facts.reminderQuestions).toHaveLength(1)
  const keep = '观鸟记录继续提醒。'
  expect((await send(keep, 'older', 1, 2)).reply).toContain('当前约定')
  expect((await saved(s)).facts.reminderQuestions).toHaveLength(1)
  expect((await send(keep, 'current', 2, 3)).reply).toContain('恢复')
  expect((await saved(s)).facts.reminderQuestions).toEqual([])
  await change(s, 1, 4, nextDay + 4, at(2, 18))
  expect(await wake(s, owner, nextDay + 4)).toContain(title)
})

it.each(['设置', '回执'])(
  '停止后从%s重新开启，即使课程约定没变也不能沿用旧消息的授权',
  async (path) => {
    const { book, focus } = await history(false)
    const s = memory(book)
    const quote = '观鸟记录不用再提醒了。'
    const model = decide(quote, '停止')
    await receiveByResponsibility(s, say(quote, 'stop'), nextDay + 1, model)
    expect((await saved(s)).facts.stoppedSubmissions).toHaveLength(1)
    const now = nextDay + 2
    if (path === '设置') {
      const { reminders } = await inboxStatus(s, owner, now)
      expect(
        await changeReminders(s, owner, reminders!, [{ matterId: focus, decision: '继续' }], now),
      ).toBe(true)
    } else expect(await restoreSubmission(s, owner, 'stop', focus, now)).toBe(true)
    await change(s, 1, 4, now + 1, at(3, 15))
    expect(await wake(s, owner, now + 1)).toContain(title)
    const restarted = memory(JSON.parse(JSON.stringify(await saved(s))))
    const send = (index: number) =>
      receiveByResponsibility(
        restarted,
        { ...say(quote, 'reply-' + index), focus, replyToAlert: index },
        now + index,
        model,
      )
    expect((await send(2)).reply).toContain('当前约定')
    expect((await saved(restarted)).facts.stoppedSubmissions).toEqual([])
    expect((await send(3)).reply).toContain('已停止')
    expect((await saved(restarted)).facts.stoppedSubmissions).toHaveLength(1)
  },
)

async function recover(s: Store, text: string, focus: string | undefined, model: Ask) {
  const down = vi.fn(async () => {
    throw new ModelUnavailable('flash', 1)
  })
  await receiveByResponsibility(
    s,
    { ...say(text), ...(focus && { focus, replyToAlert: 1 }) },
    nextDay + 1,
    down,
  )
  expect(down).toHaveBeenCalledOnce()
  const store = memory(JSON.parse(JSON.stringify(await saved(s))))
  const now = nextDay + 3
  const ask = vi.fn(model)
  await serviceReady(store, owner, 'flash', 1, now)
  for (let i = 0; i < 8 && (workAt(await saved(store)) ?? Infinity) <= now; i++)
    await work(store, owner, now, ask)
  expect((await saved(store)).inbox).toEqual([])
  await change(store, 0, 2, now + 1, at(2, 18))
  await change(store, 1, 4, now + 1, at(2, 18))
  await wake(store, owner, now + 1)
  const { state, facts } = await saved(store)
  return {
    calls: ask.mock.calls.length,
    sent: state.contacts.slice(2).map((c) => original.find((m) => c.text.includes(m.title))?.title),
    held: facts.reminderQuestions?.map((q) => q.matterId) ?? [],
    stopped: facts.stoppedSubmissions?.map((q) => q.matterId) ?? [],
  }
}

it('断服前已收件，恢复时仍核对原提醒的许可', async () => {
  const { book, focus } = await history(true)
  const text = '观鸟记录不用再提醒了。'
  expect(await recover(memory(book), text, focus, decide(text, '停止'))).toEqual({
    calls: 2,
    sent: ['古建调研'],
    held: [focus],
    stopped: [],
  })
})

it.each(['主对话', '回复上一天的提醒'])(
  '换约、重启和断服后对照反馈与接手的误发和漏报 %s',
  async (context) => {
    const reply = context !== '主对话'
    const { book, focus } = await history(true)
    for (const [quote, verb, reaction, hold] of feedbackSamples(reply ? '直接回复' : context)) {
      const model = feedbackModel(quote, verb, reaction)
      expect(
        await recover(memory(structuredClone(book)), quote, reply ? focus : undefined, model),
        quote,
      ).toEqual({
        calls: 3,
        sent: hold ? ['古建调研'] : ['古建调研', title],
        held: hold ? [focus] : [],
        stopped: [],
      })
    }
  },
)
