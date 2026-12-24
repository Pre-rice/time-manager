import { expect, it, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receive, receiveByScope, wake } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work } from '../../src/agent-core/worker'
import { judgment, literature, reply, risk, setup, writing } from './attribution'
import { accept, evening, memory, monday } from './direct'
import { coverage, feed, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { night } from './night'
import { say } from './openConversation'
import { saved } from './recovery'
import { ids, threeCourses } from './reminderClarification'
import { original } from './restored'
import { at } from './week'

const unavailable = async () => {
  throw new ModelUnavailable('flash', 1)
}

function review(rest: string, quote: string, target: number | '全部', seen: unknown[]): Ask {
  return async (_, input) => {
    const data = JSON.parse(input)
    const list = data.约定 ?? data.提醒清单
    if (list) {
      seen.push(data.当前作业)
      if (data.约定)
        return {
          parts: [
            ...(rest ? [{ quote: rest, voice: '其他交代' }] : []),
            {
              quote,
              voice: '本人要求',
              action: '停止',
              duration: '持续',
              scope: target === '全部' ? target : [target],
              except: [],
            },
          ],
        }
      return {
        items: list.map(({ id }: { id: number }) => ({
          id,
          effect: id === target || target === '全部' ? '停止' : '无变更',
        })),
      }
    }
    seen.push(data.本人这次说)
    if (data.可选课程) return { kind: 'withdraw' }
    return { scope: 'current', date: false, follow: { kind: 'report', status: 'finished' } }
  }
}

async function checkedIn() {
  const s = await threeCourses()
  await receive(
    s,
    { ...say('明晚问我写完没，交了就别问。', 'ask'), focus: ids[1]! },
    monday,
    async () => accept,
  )
  expect(await wake(s, owner, evening)).toContain('生态学 · 观鸟记录')
  return s
}

it.each([
  ['这份以后不用提醒我提交了。', 2],
  ['建筑史的古建调研不用提醒我提交了。', 1],
] as const)(
  '引用已经发出的进度询问，分开办理回答与撤回，重启后按原话执行 %s',
  async (quote, target) => {
    const s = await checkedIn()
    const rest = '写完了，'
    const turn = { ...say(rest + quote), replyToCheckIn: 'ask' }
    await expect(
      receiveByScope(s, { ...turn, conversation: 'other' }, evening + 1, unavailable),
    ).rejects.toThrow('无法核对')
    await receiveByScope(s, turn, evening + 1, unavailable)
    const store = memory(JSON.parse(JSON.stringify(await saved(s))))
    const status = await inboxStatus(store, owner, evening + 1)
    expect(status.pending[0]!.submissions.map((m) => m.matterId)).toEqual(ids)
    await serviceReady(store, owner, 'flash', 1, evening + 2)
    const seen: unknown[] = []
    await work(store, owner, evening + 2, review(rest, quote, target, seen))
    expect(seen).toEqual([2, 2, rest])
    const b = await saved(store)
    expect(b.facts.progress).toMatchObject([{ matterId: ids[1], status: 'finished' }])
    expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[target - 1] }])
    expect(b.inbox).toHaveLength(0)
    for (const { courseId, assignmentId } of original)
      await feed(
        store,
        { ...update, checked: evening + 3, due: at(3, 18), courseId, assignmentId },
        evening + 3,
      )
    await wake(store, owner, evening + 3)
    const other = target === 1 ? ids[1] : ids[0]
    expect(
      (await saved(store)).state.contacts.filter((c) => c.alert).map((c) => c.subjects[0]!.id),
    ).toEqual([other])
  },
)

it('被询问作业的事实已经变化，不能套用旧进度，但仍按要求撤回其他作业的提醒', async () => {
  const s = await checkedIn()
  const rest = '写完了。'
  const quote = '古建调研不用再提醒了。'
  await receiveByScope(s, { ...say(rest + quote), replyToCheckIn: 'ask' }, evening + 1, unavailable)
  const { courseId, assignmentId } = original[1]!
  await feed(
    s,
    { ...update, courseId, assignmentId, due: at(3, 18), checked: evening + 2 },
    evening + 2,
  )
  expect(await wake(s, owner, evening + 2)).toBeUndefined()
  await serviceReady(s, owner, 'flash', 1, evening + 2)
  await work(s, owner, evening + 2, review(rest, quote, 1, []))
  const b = await saved(s)
  expect(b.receipts.at(-1)?.reply).toContain('还没记下进度')
  expect(b.facts.progress?.length ?? 0).toBe(0)
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
})

it('处理中本人改了另一项的提醒，恢复后仍记下已核实的进度，不能覆盖本人的新决定', async () => {
  const s = await checkedIn()
  const rest = '写完了。'
  const quote = '古建调研也不用再提醒了。'
  await receiveByScope(s, { ...say(rest + quote), replyToCheckIn: 'ask' }, evening + 1, unavailable)
  const form = (await inboxStatus(s, owner, evening + 1)).reminders!
  expect(
    await changeReminders(s, owner, form, [{ matterId: ids[0]!, decision: '继续' }], evening + 1),
  ).toBe(true)
  await serviceReady(s, owner, 'flash', 1, evening + 2)
  await work(s, owner, evening + 2, review(rest, quote, 1, []))
  const b = await saved(s)
  expect(b.facts.stoppedSubmissions).toEqual([])
  expect(b.facts.progress).toMatchObject([{ matterId: ids[1], status: 'finished' }])
})

async function source(specific = false) {
  const text = (specific ? '近代文学' : '') + risk.quote
  const s = await setup(text)
  for (const { courseId } of [writing, literature])
    await feed(s, { ...coverage, courseId, read: null })
  await wake(s, owner, monday, async () =>
    judgment({ ...risk, quote: text, course: specific ? '近代文学' : null }),
  )
  const key = (await saved(s)).state.contacts[0]!.signal!.key
  return { s, key }
}

it('引用只提到近代文学的群消息警示，可以据此知道同名作业是哪一份', async () => {
  const { s, key } = await source(true)
  const text = '这份期末论文以后不用再提醒了。'
  const seen: unknown[] = []
  await receiveByScope(s, reply(key, text), monday + 1, review('', text, 2, seen))
  expect(seen).toEqual([2, 2])
  expect((await saved(s)).facts.stoppedSubmissions).toMatchObject([
    { matterId: matterId(literature) },
  ])
})

it('同名的归属问题未回答，即使一门课已经停联，提到作业名也不能默认指另一门', async () => {
  const { s, key } = await source()
  const form = (await inboxStatus(s, owner, monday)).reminders!
  expect(
    await changeReminders(
      s,
      owner,
      form,
      [{ matterId: matterId(writing), decision: '停止' }],
      monday,
    ),
  ).toBe(true)
  const text = '这份期末论文以后不用再提醒了。'
  await receiveByScope(s, reply(key, text), monday + 1, review('', text, 1, []))
  const b = await saved(s)
  expect(b.facts.stoppedSubmissions?.map((t) => t.matterId)).toEqual([matterId(writing)])
  expect(b.facts.reminderQuestions).toMatchObject([{ matterId: matterId(literature) }])
})

it('回复群消息，否认关联不妨碍同时撤销另一份提醒，回执也不承诺保留', async () => {
  const { s, key } = await source()
  const rest = '这条和我没关系。'
  const quote = '近代文学的提交提醒以后也停了。'
  const seen: unknown[] = []
  const r = await receiveByScope(
    s,
    reply(key, rest + quote),
    monday + 1,
    review(rest, quote, 2, seen),
  )
  expect(seen).toEqual([null, null, rest])
  expect(r.outcome).toMatchObject({ kind: 'attribute', selected: null })
  expect(r.reply).not.toContain('提醒保留')
  expect((await saved(s)).facts.stoppedSubmissions).toMatchObject([
    { matterId: matterId(literature) },
  ])
})

it('回复同名归属问题，不能从“这份”推导出全部停止或代选课程', async () => {
  const { s, key } = await source()
  const text = '这份别提醒了。'
  await receiveByScope(s, reply(key, text), monday + 1, review('', text, '全部', []))
  const b = await saved(s)
  expect(b.facts.reminderQuestions).toHaveLength(2)
  expect(b.facts.stoppedSubmissions?.length ?? 0).toBe(0)
  expect(b.facts.signals![0]!.choice).toBeUndefined()
})

it('明确回复归属问题的原样短答无需额外判断', async () => {
  const { s, key } = await source()
  const ask = vi.fn(unavailable)
  const r = await receiveByScope(s, reply(key, '第二门'), monday + 1, ask)
  expect(r.outcome).toMatchObject({ kind: 'attribute', selected: matterId(literature) })
  expect(ask).not.toHaveBeenCalled()
})

it('从长期项目发起时仍能明确撤回另一门课的提醒', async () => {
  const s = memory(await night())
  await feed(s, original[0]!)
  await feed(s, sample)
  await feed(s, { ...coverage, read: null })
  const text = '古建调研以后不用再催了。'
  const seen: unknown[] = []
  await receiveByScope(s, { ...say(text), focus: 'audio' }, monday + 1, review('', text, 1, seen))
  const b = await saved(s)
  expect(seen).toEqual([null, null])
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
  expect(b.facts.invitations?.[0]?.matterId).toBe('audio')
})

it.each(['', '古建调研不用提醒我提交了。'])(
  '引用项目邀请，原样选择不调用模型，另有交代则两件都办 %s',
  async (quote) => {
    const s = memory(await night())
    const request = say('演示截止以后再喊我剪录音。', 'request')
    const question = await receive(s, request, monday + 1, async () => ({
      date: false,
      scope: 'current',
      follow: {
        kind: 'timing',
        event: 'deadline',
        range: 'once',
        rangeQuote: null,
        goalQuote: '剪录音',
      },
    }))
    expect(question.outcome.kind).toBe('clarify')
    await feed(s, original[0]!, monday + 1)
    await feed(s, sample, monday + 1)
    await feed(s, { ...coverage, read: null }, monday + 1)
    const rest = '校园声音档案。'
    const seen: unknown[] = []
    const r = await receiveByScope(
      s,
      { ...say(rest + quote), replyToTiming: 'request' },
      monday + 2,
      review(rest, quote, 1, seen),
    )
    expect(seen).toEqual(quote ? [null, null] : [])
    expect(r.outcome).toMatchObject({ kind: 'timing', rule: { goal: 'audio' } })
    expect((await saved(s)).facts.stoppedSubmissions?.map((t) => t.matterId) ?? []).toEqual(
      quote ? [ids[0]] : [],
    )
  },
)
