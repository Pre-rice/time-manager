import { expect, it, vi } from 'vitest'

import { receiveTogether, resume, resumeContacts, wake } from '../../src/agent-core/durable'
import type { Store } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work } from '../../src/agent-core/worker'
import { evening, memory } from './direct'
import { coverage, feed } from './evidence'
import { at } from './week'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { courses, ids } from './reminderClarification'
import { score } from './score'
import { move } from './sharedDays'
import {
  checkedIn,
  invited,
  mixed,
  pause,
  progress,
  readingScope,
  readingTogether,
  reschedule,
  retold,
  answer,
  action,
  stopPart,
} from './sharedReading'

const now = evening + 1
const reply = (text: string) => ({ ...say(text), replyToCheckIn: 'ask' })
const outage = async () => {
  throw new ModelUnavailable('flash', 1)
}
it.each([
  ['readingScope', readingScope, [3, 3, 3, 3, 1, 1]],
  ['readingTogether', readingTogether, [2, 2, 2, 2, 1, 1]],
] as const)('同一批回复、重启与改期 %s', async (group, run, counts) => {
  const ask = vi.fn(answer)
  const rows: object[] = []
  const requests: number[] = []
  await run(ask, (row) => {
    rows.push(row)
    requests.push(ask.mock.calls.length)
    expect(row).toMatchObject({ requests: ask.mock.calls.length, match: true })
    ask.mockClear()
  })
  expect(requests).toEqual(counts)
  expect(score(group, rows)).toMatchObject({ passed: 6, unreached: 0 })
})

it('分段和复核都看到同一条完整原话与真实询问，后者没有前者的答案', async () => {
  const s = await checkedIn()
  const ask = vi.fn(answer)
  const receipt = await receiveTogether(s, reply(mixed), now, ask)
  const [a, b] = ask.mock.calls.map(([, input]) => JSON.parse(input))
  expect(a.当前事项).toEqual({
    作业: '生态学 · 观鸟记录',
    本人回复的询问: (await saved(s)).state.contacts[0]!.text,
  })
  expect(b).toEqual({ 当前事项: a.当前事项, 原话: mixed, 提醒清单: a.约定, 当前作业: 2 })
  expect(receipt.turn.text).toBe(mixed)
  expect(receipt.reminderPlan).not.toHaveProperty('shared')
})

async function withReminder() {
  const s = await checkedIn()
  await feed(
    s,
    {
      ...coverage,
      courseId: courses[1]!.courseId,
      revision: 2,
      read: null,
      reminder: { original: '提前两小时提醒我提交', lead: 120 },
    },
    now,
  )
  return s
}

async function disputed(remind = false) {
  const s = remind ? await withReminder() : await checkedIn()
  const r = await receiveTogether(s, reply(mixed), now, async (system, input) => {
    const value = await answer(system, input)
    return JSON.parse(input).提醒清单
      ? { ...(value as object), current: { ...action, kind: '已交' } }
      : value
  })
  expect(r.reply).toContain('还是已经提交')
  const b = await saved(s)
  expect(b.facts.progress ?? []).toEqual([])
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
  return memory(JSON.parse(JSON.stringify(b)))
}

it('两次只在做完还是已交上有分歧，独立确认的撤回仍然生效', async () => {
  expect(await reschedule(await disputed())).toEqual([2])
})

// 故意让两遍模型给出同一个标签。核验最终的催交，改期通知不能代替催交。
async function asSubmitted(text: string) {
  const s = await withReminder()
  const r = await receiveTogether(s, reply(text), now, async (system, input) => ({
    ...((await answer(system, input)) as object),
    current: { kind: '已交', quote: text === mixed ? action.quote : text },
  }))
  const b = await saved(s)
  expect(b.inbox).toEqual([])
  expect(r.requests).toBe(2)
  return { r, b, store: memory(JSON.parse(JSON.stringify(b))) }
}

it.each([
  '写完了。',
  '正在写。',
  '我打算晚上交。',
  '我以为已经交了。',
  '上传失败了。',
  '老师说交了可以重交。',
  '室友交了。',
  '我只写完了开头。',
  '等我交了再说。',
])('两遍都判已交也不能停掉催交 %s', async (text) => {
  const { r, b, store } = await asSubmitted(text)
  const due = at(4, 16)
  const message = await wake(store, owner, due)
  expect(message).toContain('生态学')
  expect(message).toContain('查阅 eLearning 时')
  expect(await wake(store, owner, due)).toBeUndefined()
  expect(b.facts.progress ?? []).toEqual([])
  expect(r.outcome.kind).toBe('clarify')
  expect(r.reply).toContain('提交')
})

it.each(['交了。', '我刚提交了！', '已经交了', '已提交', '交过了', '生态学 · 观鸟记录我交完了。'])(
  '本人直接报已交，不额外追问 %s',
  async (text) => {
    const { r, b, store } = await asSubmitted(text)
    expect(r.outcome).toMatchObject({ kind: 'report', basis: 'submitted' })
    expect(b.facts.progress).toMatchObject([{ matterId: ids[1], status: 'submitted' }])
    expect(await wake(store, owner, at(4, 16))).toBeUndefined()
  },
)

it('误读写完仍办理另一门课的撤回，重启后可直接确认已交', async () => {
  const { r, b, store } = await asSubmitted(mixed)
  expect(r.outcome.kind).toBe('clarify')
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
  expect(b.facts.progress ?? []).toEqual([])
  await receiveTogether(store, say('交了。', 'fix'), now + 1, answer)
  expect((await saved(store)).facts.progress).toMatchObject([
    { matterId: ids[1], status: 'submitted' },
  ])
  expect(await wake(store, owner, at(4, 16))).toBeUndefined()
})

const select = (text: string) => ({ ...say(text, 'choice'), replyToCheckIn: 'change' })

it.each([1, 2])('本人选择入队后进程退出，第 %i 门观鸟课改期，恢复时按原作业核对', async (index) => {
  const store = await disputed(true)
  const interrupted: Store = {
    ...store,
    async save(owner, revision, book) {
      if (await store.save(owner, revision, book)) throw Error('进程退出')
      return false
    },
  }
  const ask = vi.fn(outage)
  await expect(receiveTogether(interrupted, select('已提交'), now + 1, ask)).rejects.toThrow(
    '进程退出',
  )
  await move(store, now + 2, [index])
  const restarted = memory(JSON.parse(JSON.stringify(await saved(store))))
  const result = await resume(restarted, owner, now + 3, ask)
  expect(ask).not.toHaveBeenCalled()
  expect(result?.outcome.kind).toBe(index === 1 ? 'clarify' : 'report')
  expect((await saved(restarted)).facts.progress ?? []).toMatchObject(
    index === 1 ? [] : [{ matterId: ids[1], status: 'submitted' }],
  )
})

it('同一追问的两个选择同时抵达，只接受一条', async () => {
  const store = await disputed(true)
  const ask = vi.fn(outage)
  const results = await Promise.allSettled(
    ['还在做', '已提交'].map((text, id) =>
      receiveTogether(store, { ...select(text), id: 'choice-' + id }, now + 1, ask),
    ),
  )
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const b = await saved(store)
  expect(b.receipts.filter((r) => r.quoted?.choice)).toHaveLength(1)
  expect(b.inbox).toEqual([])
  expect(ask).not.toHaveBeenCalled()
})

it.each([
  ['还在做', null],
  ['做完了，还没提交', 'finished'],
  ['已提交', 'submitted'],
] as const)('本人引用进度追问原样选择「%s」，重启后断服也能办结', async (text, status) => {
  const { b, store } = await asSubmitted(mixed)
  expect(b.receipts.at(-1)?.progressQuestion?.options).toContain(text)
  await move(store, now + 1, [2])
  expect(await wake(store, owner, now + 1)).toContain('动物学')
  const ask = vi.fn(outage)
  const turn = select(text)
  const r = await receiveTogether(store, turn, now + 2, ask)
  expect(r.outcome.kind).toBe(status ? 'report' : 'none')
  expect(await receiveTogether(store, turn, now + 2, ask)).toEqual(r)
  await expect(
    receiveTogether(store, { ...select('已提交'), id: 'again' }, now + 3, ask),
  ).rejects.toThrow('无法核对')
  expect(ask).not.toHaveBeenCalled()
  const savedBook = await saved(store)
  expect(savedBook.inbox).toEqual([])
  expect(savedBook.facts.progress ?? []).toMatchObject(status ? [{ matterId: ids[1], status }] : [])
  expect(savedBook.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
  const restarted = memory(JSON.parse(JSON.stringify(savedBook)))
  const message = await wake(restarted, owner, at(4, 16))
  if (status === 'submitted') expect(message).toBeUndefined()
  else expect(message).toContain('查阅 eLearning 时')
})

it.each(['换会话', '同一作业改期', '点名另一课', '夹带停联', '没有引用', '旧回执'])(
  '进度选项不能跳过核对 %s',
  async (mode) => {
    const { b } = await asSubmitted(mixed)
    if (mode === '旧回执') delete b.receipts.at(-1)!.progressQuestion!.options
    const store = memory(JSON.parse(JSON.stringify(b)))
    if (mode === '同一作业改期') await move(store, now + 1, [1])
    const turn = {
      ...(mode === '没有引用'
        ? say('已提交', 'choice')
        : select(mode === '夹带停联' ? '已提交，别再催了。' : '已提交')),
      ...(mode === '换会话' && { conversation: 'other' }),
      ...(mode === '点名另一课' && { focus: ids[2]! }),
    }
    const ask = vi.fn(outage)
    const result = receiveTogether(store, turn, now + 1, ask)
    if (['换会话', '同一作业改期', '点名另一课'].includes(mode)) {
      await expect(result).rejects.toThrow('无法核对')
      expect(ask).not.toHaveBeenCalled()
    } else {
      expect((await result).outcome.kind).toBe('invalid')
      expect(ask).toHaveBeenCalled()
    }
    expect((await saved(store)).facts.progress ?? []).toEqual([])
  },
)

it.each(['写了一半。', '我以为做完了。', '室友写好了。', '只写完了开头。', '等我写完。', '交了。'])(
  '两遍都误判做完，不能据此清掉剩余工作或放行邀请 %s',
  async (text) => {
    const s = await checkedIn()
    const r = await receiveTogether(s, reply(text), now, async (system, input) => ({
      ...((await answer(system, input)) as object),
      current: { kind: '做完', quote: text },
    }))
    expect(r.outcome.kind).toBe('clarify')
    expect((await saved(s)).facts.progress ?? []).toEqual([])
    expect(await reschedule(s)).toEqual([1, 2])
  },
)

it.each(['还没提交。', '做完了还没交。'])('明确否认提交，误判已交也不再追问 %s', async (text) => {
  const { r, b, store } = await asSubmitted(text)
  expect(r.outcome.kind).toBe('none')
  expect(b.facts.progress ?? []).toEqual([])
  expect(await wake(store, owner, at(4, 16))).toContain('查阅 eLearning 时')
})

it.each(['交了。', '做完了，还没提交。'])(
  '重启后直接回答进度追问，区分提交和完工 %s',
  async (text) => {
    const s = await disputed(true)
    const ask = vi.fn(answer)
    const r = await receiveTogether(s, say(text, 'fix'), now + 1, ask)
    const submitted = text === '交了。'
    expect(r.requests).toBe(2)
    const b = await saved(s)
    const outcome = b.receipts[1]!.outcome
    expect(outcome.kind).toBe('clarify')
    for (const [, input] of ask.mock.calls)
      expect(JSON.parse(input).当前事项).toEqual({
        作业: '生态学 · 观鸟记录',
        本人回复的询问: 'reply' in outcome ? outcome.reply : '',
      })
    expect(b.facts.progress).toMatchObject([
      { matterId: ids[1], status: submitted ? 'submitted' : 'finished' },
    ])
    expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
    // 已交不再催上传，有新的改期仍须告知。
    expect(await reschedule(s)).toEqual([2])
    const message = await wake(s, owner, at(3, 16))
    if (submitted) expect(message).toBeUndefined()
    else expect(message).toContain('查阅 eLearning 时')
  },
)

it('另一门同名作业改期后不猜短答。引用原追问则仍能接回生态学', async () => {
  const s = await disputed()
  await move(s, now + 1, [2])
  expect(await wake(s, owner, now + 1)).toContain('动物学')
  const r = await receiveTogether(s, say('交了。', 'short'), now + 1, answer)
  expect(r.outcome.kind).toBe('clarify')
  expect((await saved(s)).facts.progress ?? []).toEqual([])
  const turn = { ...say('交了。', 'fix'), replyToCheckIn: 'change' }
  const fixed = await receiveTogether(s, turn, now + 1, answer)
  expect(fixed.requests).toBe(2)
  expect((await saved(s)).facts.progress).toMatchObject([{ matterId: ids[1], status: 'submitted' }])
  expect(await receiveTogether(s, turn, now + 1, outage)).toEqual(fixed)
  await expect(receiveTogether(s, { ...turn, id: 'again' }, now + 1, answer)).rejects.toThrow(
    '无法核对',
  )
})

it('紧邻追问只补足进度，未点名的停联即使两次都猜中同一编号也要问清', async () => {
  const s = await disputed()
  const text = '交了，别再提醒我了。'
  const r = await receiveTogether(s, say(text, 'fix'), now + 1, async (_, input) => {
    const data = JSON.parse(input)
    expect(data.当前作业).toBeNull()
    return {
      current: { kind: '已交', quote: '交了，' },
      reminders: data.约定
        ? {
            parts: [
              { quote: '交了，', voice: '其他交代' },
              { ...stopPart, quote: '别再提醒我了。' },
            ],
          }
        : {
            items: [
              { id: 1, effect: '停止' },
              { id: 2, effect: '无变更' },
            ],
          },
    }
  })
  const b = await saved(s)
  expect(r.outcome.kind).toBe('report')
  expect(b.facts.progress).toMatchObject([{ matterId: ids[1], status: 'submitted' }])
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
  expect(b.facts.reminderQuestions?.map((q) => q.matterId)).toEqual(ids.slice(1))
})

it('隔天的短答不能直接沿用昨天的进度追问', async () => {
  const s = await disputed()
  const r = await receiveTogether(s, say('交了。', 'fix'), at(3, 8), answer)
  expect(r.outcome.kind).toBe('clarify')
  expect((await saved(s)).facts.progress ?? []).toEqual([])
})

it('追问之后另起话题时不把新任务套回旧问题', async () => {
  const s = await disputed()
  const turn = say('动物学 · 观鸟记录我交了。', 'fix')
  const r = await receiveTogether(s, turn, now + 1, async (system, input) => {
    if (JSON.parse(input).本人这次说)
      return { scope: 'current', date: false, follow: { kind: 'report', status: 'submitted' } }
    const data = await answer(system, input)
    return { ...(data as object), current: { kind: '另办' } }
  })
  expect(r.outcome.kind).toBe('report')
  expect((await saved(s)).facts.progress).toMatchObject([{ matterId: ids[2], status: 'submitted' }])
})

it('模型两次都把已停联作业的进度错给被追问的课，收件保留待核', async () => {
  const s = await disputed()
  const text = '建筑史的古建调研交了。'
  await receiveTogether(s, say(text, 'fix'), now + 1, async (system, input) => ({
    ...((await answer(system, input)) as object),
    current: { kind: '已交', quote: text },
  }))
  const b = await saved(s)
  expect(b.inbox[0]?.turn.text).toBe(text)
  expect(b.facts.progress ?? []).toEqual([])
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
})

it.each(['换会话', '作业改期'])('追问不能跨过%s，也不能借普通上文写入进度', async (change) => {
  const s = await disputed()
  if (change === '作业改期') await move(s, now + 1, [1])
  const turn = { ...say('交了。', 'fix'), conversation: change === '换会话' ? 'other' : 'main' }
  const ask = vi.fn(answer)
  await expect(
    receiveTogether(s, { ...turn, replyToCheckIn: 'change' }, now + 1, ask),
  ).rejects.toThrow('无法核对')
  expect(ask).not.toHaveBeenCalled()
  const r = await receiveTogether(s, turn, now + 1, ask)
  expect(r.outcome.kind).toBe('clarify')
  expect((await saved(s)).facts.progress ?? []).toEqual([])
})

it.each([1, 2])('答复追问后中断，收件后第 %i 门观鸟课改期', async (index) => {
  const s = await disputed()
  await receiveTogether(s, say('交了。', 'fix'), now + 1, outage)
  await move(s, now + 2, [index])
  await wake(s, owner, now + 2)
  const restarted = memory(JSON.parse(JSON.stringify(await saved(s))))
  const r = await resume(restarted, owner, now + 2, answer)
  expect(r?.outcome.kind).toBe(index === 1 ? 'clarify' : 'report')
  expect((await saved(restarted)).facts.progress ?? []).toMatchObject(
    index === 1 ? [] : [{ matterId: ids[1], status: 'submitted' }],
  )
})

it.each(['另一课', '同一课', '换会话', '点名其他课', '要求恢复询问'])(
  '交了又改口，重启后核对原自报和实际催交 %s',
  async (mode) => {
    const s = await disputed(true)
    await receiveTogether(s, say('交了。', 'fix'), now + 1, answer)
    const restore = mode === '要求恢复询问'
    const turn = {
      ...say(
        restore
          ? '说错了，还没提交。按原约定再问。'
          : mode === '点名其他课'
            ? '刚才说错了，建筑史还没提交。'
            : '刚才说错了，还没提交。',
        'correction',
      ),
      conversation: mode === '换会话' ? 'other' : 'main',
    }
    await receiveTogether(s, turn, now + 2, outage)
    await move(s, now + 3, [mode === '同一课' ? 1 : 2])
    const store = memory(JSON.parse(JSON.stringify(await saved(s))))
    const r = await resume(store, owner, now + 4, async (system, input) =>
      JSON.parse(input).本人这次说
        ? { scope: 'current', date: false, follow: { kind: 'retract', restore } }
        : answer(system, input),
    )
    const b = await saved(store)
    expect(b.inbox).toHaveLength(0)
    expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: ids[0] }])
    expect(b.facts.checkIns ?? []).toEqual([])
    if (mode !== '另一课') {
      expect(r?.outcome.kind).toBe('clarify')
      expect(b.facts.progress).toMatchObject([{ matterId: ids[1], status: 'submitted' }])
      return
    }
    expect(r?.outcome.kind).toBe('retract')
    expect(b.facts.progress).toEqual([])
    expect(await wake(store, owner, now + 4)).toContain('动物学')
    const message = await wake(store, owner, at(4, 16))
    expect(message).toContain('生态学')
    expect(message).toContain('查阅 eLearning 时')
    expect(await wake(store, owner, at(4, 16))).toBeUndefined()
  },
)

it('提醒复核发现漏掉的后半句时，不能在自报后自动恢复该项', async () => {
  const s = await checkedIn()
  const r = await receiveTogether(s, reply(mixed), now, async (system, input) => {
    if (JSON.parse(input).约定)
      return {
        current: action,
        reminders: {
          parts: [
            { quote: action.quote, voice: '其他交代' },
            { ...stopPart, action: '维持' },
          ],
        },
      }
    return answer(system, input)
  })
  expect(r.outcome.kind).toBe('report')
  expect((await saved(s)).facts.reminderQuestions).toMatchObject([{ matterId: ids[0] }])
  expect(await reschedule(s)).toEqual([2])
})

it.each([
  mixed,
  retold,
  '动物学的观鸟记录我交了。',
  '写完了？',
  '写完了这几门课以后都别催了',
  '室友说他交了',
])('两次都误把整句当作当前作业的单一自报，证据不符则不办 %s', async (text) => {
  const s = await checkedIn()
  await receiveTogether(s, reply(text), now, async (_, input) => ({
    current: { kind: '已交', quote: text },
    reminders: JSON.parse(input).约定
      ? { parts: [{ quote: text, voice: '其他交代' }] }
      : { items: ids.map((_, i) => ({ id: i + 1, effect: '无变更' })) },
  }))
  const b = await saved(s)
  expect(b.inbox[0]?.turn.text).toBe(text)
  expect(b.facts.progress ?? []).toEqual([])
  expect(await reschedule(s)).toEqual([])
})

it('写完了还没交，做完和交付仍是两件事', async () => {
  const s = await checkedIn()
  const r = await receiveTogether(s, reply('写完了还没交'), now, answer)
  expect(r.outcome).toMatchObject({ kind: 'report', basis: 'finished' })
  expect((await saved(s)).facts.progress).toMatchObject([{ matterId: ids[1], status: 'finished' }])
  expect(await reschedule(s)).toEqual([1, 2])
})

it('复核服务中断后只补核，整句按序恢复，不能多问一次或改写本人接手的提醒', async () => {
  const s = await checkedIn()
  await receiveTogether(s, reply(mixed), now, (system, input) =>
    JSON.parse(input).约定 ? answer(system, input) : outage(),
  )
  const status = await inboxStatus(s, owner, now)
  expect(status.pending[0]?.submissions).toHaveLength(3)
  expect(
    await changeReminders(
      s,
      owner,
      status.reminders!,
      [{ matterId: ids[0]!, decision: '继续' }],
      now,
    ),
  ).toBe(true)
  const ask = vi.fn(answer)
  expect(await resumeContacts(s, owner, now + 1, ask)).toMatchObject({ complete: true })
  const b = await saved(s)
  expect(b.facts.progress ?? []).toEqual([])
  const restarted = memory(JSON.parse(JSON.stringify(b)))
  const r = await resume(restarted, owner, now + 1, ask)
  expect(ask).toHaveBeenCalledTimes(2)
  expect(r?.requests).toBe(4)
  expect(r?.outcome.kind).toBe('report')
  expect(await reschedule(restarted)).toEqual([1, 2])
})

it.each(['新邀请', '新偏好'])('第一遍失败后有了%s，旧话不能覆盖', async (change) => {
  const s = await invited()
  await receiveTogether(s, { ...say(pause), focus: 'audio' }, now, outage)
  expect((await inboxStatus(s, owner, now)).pending[0]?.submissions).toHaveLength(1)
  const b = await saved(s)
  if (change === '新邀请') b.facts.invitations![0]!.id = 'new'
  else
    b.facts.timings = [
      {
        goal: 'audio',
        turn: 'new',
        original: '以后都先不提',
        range: 'ongoing',
        wait: { event: 'pause' },
      },
    ]
  b.facts.version++
  const restarted = memory(JSON.parse(JSON.stringify(b)))
  await serviceReady(restarted, owner, 'flash', 1, now + 1)
  // 换约定导致待回顾，后台先唤醒再恢复收件。
  await work(restarted, owner, now + 1, answer)
  await work(restarted, owner, now + 1, answer)
  const latest = await saved(restarted)
  expect(latest.receipts.at(-1)?.outcome.kind).toBe('clarify')
  expect(latest.facts.timings ?? []).toEqual(b.facts.timings ?? [])
})

it('两遍都把明晚读成今天，不能据此暂停今晚的邀请', async () => {
  const s = await invited()
  const text = pause.replace('今晚', '明晚')
  await receiveTogether(s, { ...say(text), focus: 'audio' }, now, async (_, input) => ({
    current: { kind: '今天不提', rangeQuote: '明晚', quote: text },
    reminders: JSON.parse(input).约定
      ? { parts: [{ quote: text, voice: '其他交代' }] }
      : { items: [{ id: 1, effect: '无变更' }] },
  }))
  expect((await saved(s)).inbox[0]?.turn.text).toBe(text)
  expect((await saved(s)).facts.timings ?? []).toEqual([])
})

it('第二遍不能从缺引文的首答恢复出一个动作', async () => {
  const s = await checkedIn()
  const ask = vi.fn(async () => ({
    current: { kind: '做完' },
    reminders: { parts: [{ quote: progress, voice: '其他交代' }] },
  }))
  await receiveTogether(s, reply(progress), now, ask)
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await inboxStatus(s, owner, now)).pending[0]?.submissions).toHaveLength(3)
})

it.each([false, true])(
  '两次核对已存但整句尚未办理，其他课程照常改期，回复目标邀请=%s',
  async (goal) => {
    const s = goal ? await invited() : await checkedIn()
    const turn = goal ? { ...say(pause), focus: 'audio' } : reply(progress)
    await receiveTogether(s, turn, now, outage)
    expect(await resumeContacts(s, owner, now + 1, answer)).toMatchObject({ complete: true })
    const store = memory(JSON.parse(JSON.stringify(await saved(s))))
    const status = await inboxStatus(store, owner, now + 1)
    expect(status.pending[0]?.submissions.map((m) => m.matterId)).toEqual(goal ? [] : [ids[1]])
    expect(await reschedule(store, goal)).toEqual([1])
    const ask = vi.fn(outage)
    const r = await resume(store, owner, now + 3, ask)
    expect(ask).not.toHaveBeenCalled()
    expect(r?.outcome.kind).toBe(goal ? 'timing' : 'clarify')
    expect((await saved(store)).inbox).toHaveLength(0)
  },
)
