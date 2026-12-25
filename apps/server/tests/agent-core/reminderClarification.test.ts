import { expect, it, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByScope, restoreSubmission, resume, wake } from '../../src/agent-core/durable'
import { changeReminders, confirmReminders, inboxStatus } from '../../src/agent-core/handoff'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { coverage, feed } from './evidence'
import { owner, update } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { original } from './restored'
import { none } from './reminderCases'
import {
  all,
  ambiguous,
  delivered,
  ids,
  mixed,
  progress,
  reminderClarification,
  retold,
  short,
  threeCourses,
} from './reminderClarification'
import { score } from './score'
import { at } from './week'

const change = (quote: string, scope: number[] | '全部', action = '停止', duration = '持续') => ({
  quote,
  scope,
  action,
  voice: '本人要求',
  duration,
  except: [],
})
const agree =
  (parts: unknown[], effects: string[]): Ask =>
  async (_, input) => {
    const data = JSON.parse(input)
    if (data.约定) return { parts }
    if (data.提醒清单) return { items: effects.map((effect, i) => ({ id: i + 1, effect })) }
    if (data.本人这次说 === progress)
      return { scope: 'current', date: false, follow: { kind: 'report', status: 'submitted' } }
    return none
  }
const guess = agree([change(ambiguous, [2])], ['无变更', '停止', '无变更'])
const ignore = (text: string) => agree([{ quote: text, voice: '陈述' }], Array(3).fill('无变更'))
const wrongVoice = agree([change(retold, [1])], ['停止', '无变更', '无变更'])
const options = ['生态学 · 观鸟记录', '动物学 · 观鸟记录']
const respond: Ask = async (s, i) => {
  const data = JSON.parse(i)
  expect(data.上次追问.选项).toEqual(options.map((title, i) => ({ id: i + 1, title })))
  expect(data.上次追问.问题).toContain('继续提醒')
  expect(data.约定 ?? data.提醒清单).toEqual([
    ...data.上次追问.选项,
    { id: 3, title: '建筑史 · 古建调研' },
  ])
  return agree(
    [change('就第二个，', [2], '维持'), change('第一份以后都别再催了。', [1])],
    ['停止', '维持', '无变更'],
  )(s, i)
}
const failed = async () => {
  throw new ModelUnavailable('flash', 1)
}
async function asking() {
  const store = await threeCourses()
  const answer = await receiveByScope(store, say(ambiguous), monday, guess)
  expect(answer.outcome.kind).toBe('clarify')
  expect(answer.reply).toContain('1. 「' + options[0] + '」\n2. 「' + options[1] + '」')
  expect(answer.reply).not.toContain('古建调研')
  return store
}

it.each([true, false])(
  '逐句核对本人原话、两次同向误读和三份作业同刻改期，注入错误 %s',
  async (wrong) => {
    const rows: object[] = []
    const ask: Ask = async (s, i) => {
      const data = JSON.parse(i)
      const text = data.本人原话 ?? data.原话
      if (text === ambiguous) return guess(s, i)
      if (text === short) return respond(s, i)
      if (text === all)
        return (wrong ? ignore(all) : agree([change(all, '全部')], Array(3).fill('停止')))(s, i)
      if (text === retold)
        return (
          wrong ? wrongVoice : agree([{ quote: retold, voice: '转述' }], Array(3).fill('无变更'))
        )(s, i)
      if (text === mixed || data.本人这次说 === progress)
        return agree(
          [
            change(mixed.slice(0, -progress.length), [2], '停止', '今天'),
            { quote: progress, voice: '其他交代' },
          ],
          ['无变更', '今天暂停', '无变更'],
        )(s, i)
      return none
    }
    await reminderClarification(ask, (r) => rows.push(r))
    expect(score('reminderClarification', rows)).toMatchObject({
      passed: wrong ? 2 : 4,
      unreached: 0,
    })
    if (wrong) {
      expect(rows[1]).toMatchObject({ match: false, actual: { sent: [1, 2, 3] } })
      // 引号内的转述不再永久停联，但多问和漏报仍算失败。
      expect(rows[2]).toMatchObject({
        match: false,
        actual: { stopped: [], waiting: [1], sent: [2, 3] },
      })
    }
  },
)

it('原消息已办完，待澄清的同名作业仍能逐项回看改期依据', async () => {
  const s = await asking()
  const { courseId, assignmentId } = original[1]!
  await feed(s, { ...update, checked: monday + 1, courseId, assignmentId }, monday + 1)
  const view = await inboxStatus(s, owner, monday + 1)
  expect(view.pending).toEqual([])
  expect(view.questions).toMatchObject([
    {
      matterId: ids[1],
      text: ambiguous,
      evidence: { checked: monday + 1, due: update.due },
      detail: expect.stringContaining('原定应交时间为'),
    },
    { matterId: ids[2], text: ambiguous, evidence: { checked: monday } },
  ])
  expect(view.questions[1]?.detail).not.toContain('原定')
  expect(await wake(s, owner, monday + 1)).toBeUndefined()
})

it.each([
  ['这份以后别再提醒我提交了。', 2, 2],
  ['观鸟记录不用提醒了。', 3, 3],
  ['建筑史的古建调研不用提醒了。', 2, 1],
] as const)('从具体作业发起时明确交代优先，省略或同名可用当前作业 %s', async (text, focus, id) => {
  const s = await threeCourses()
  const turn = { ...say(text), focus: ids[focus - 1]! }
  await receiveByScope(s, turn, monday, failed)
  const fresh = memory(JSON.parse(JSON.stringify(await saved(s))))
  await serviceReady(fresh, owner, 'flash', 1, monday + 1)
  const seen: number[] = []
  const ask = agree(
    [change(text, [id])],
    ids.map((_, i) => (i === id - 1 ? '停止' : '无变更')),
  )
  await work(fresh, owner, monday + 1, async (s, i) => {
    seen.push(JSON.parse(i).当前作业)
    return ask(s, i)
  })
  expect(seen).toEqual([focus, focus])
  expect(await delivered(fresh)).toMatchObject({
    pending: 0,
    stopped: [id],
    waiting: [],
    sent: [1, 2, 3].filter((i) => i !== id),
  })
  expect(await restoreSubmission(fresh, owner, turn.id, ids[id - 1]!, monday + 11)).toBe(true)
})

it('省略称呼时两次都猜错焦点，也不能由此关掉另一项', async () => {
  const s = await threeCourses()
  const text = '这份不用再提醒了。'
  await receiveByScope(
    s,
    { ...say(text), focus: ids[2]! },
    monday,
    agree([change(text, [2])], ['无变更', '停止', '无变更']),
  )
  expect(await delivered(s)).toMatchObject({ stopped: [], waiting: [2, 3], sent: [1] })
})

it('从作业进入后本人先停掉这一份，另一项仍能独立恢复且不会覆盖选择', async () => {
  const s = await threeCourses()
  const text = '这份和建筑史的古建调研都不要再提醒了。'
  await receiveByScope(s, { ...say(text), focus: ids[2]! }, monday, failed)
  const form = (await inboxStatus(s, owner, monday)).reminders!
  expect(
    await changeReminders(
      s,
      owner,
      form,
      [
        { matterId: ids[2]!, decision: '停止' },
        { matterId: ids[1]!, decision: '继续' },
      ],
      monday,
    ),
  ).toBe(true)
  const state = await delivered(s)
  expect(state).toMatchObject({ sent: [2], stopped: [3], pending: 1 })
})

it('焦点不能放大成整组，新的明确交代仍能接手', async () => {
  const s = await threeCourses()
  const text = '这份不用你操心了。'
  await receiveByScope(
    s,
    { ...say(text), focus: ids[2]! },
    monday,
    agree([change(text, '全部')], Array(3).fill('停止')),
  )
  expect((await saved(s)).facts.reminderQuestions).toHaveLength(3)
  const form = (await inboxStatus(s, owner, monday + 1)).reminders!
  expect(
    await changeReminders(
      s,
      owner,
      form,
      ids.map((matterId, i) => ({ matterId, decision: i === 2 ? '停止' : '继续' })),
      monday + 1,
    ),
  ).toBe(true)
  expect(await delivered(s)).toMatchObject({ stopped: [3], waiting: [], sent: [1, 2] })
})

it('从另一个事项发起短答，不接手主对话刚展示的编号', async () => {
  const s = await asking()
  const seen: string[] = []
  await receiveByScope(
    s,
    { ...say('1', 'another'), focus: ids[0]! },
    monday + 1,
    async (_, input) => {
      seen.push(input)
      return null
    },
  )
  expect(JSON.parse(seen[0]!)).toMatchObject({ 当前作业: 1 })
  expect(JSON.parse(seen[0]!)).not.toHaveProperty('上次追问')
  expect((await saved(s)).facts.reminderQuestions).toHaveLength(2)
})

it('刚看到的纯编号不用模型。部分选择保留另一项疑问，再按新问题接续', async () => {
  const store = await asking()
  const ask = vi.fn(failed)
  const turn = say('2', 'first')
  const result = await receiveByScope(store, turn, monday + 1, ask)
  expect(result.reply).toContain('「动物学 · 观鸟记录」恢复原提醒')
  expect((await saved(store)).receipts.at(-1)?.reminderOptions?.map((t) => t.matterId)).toEqual([
    ids[1],
  ])
  expect(await receiveByScope(store, turn, monday + 1, ask)).toEqual(result)
  expect(await delivered(memory(await saved(store)))).toMatchObject({
    sent: [1, 3],
    waiting: [2],
    stopped: [],
  })
  await receiveByScope(store, say('1', 'next'), monday + 2, ask)
  expect(ask).not.toHaveBeenCalled()
  expect(await delivered(store)).toMatchObject({ sent: [1, 2, 3], waiting: [], onTime: true })
})

it('回复收件后服务中断，重启和竞争恢复都使用当时的问题', async () => {
  const store = await asking()
  const turn = say(short, 'answer')
  await receiveByScope(store, turn, monday + 1, failed)
  const fresh = memory(JSON.parse(JSON.stringify(await saved(store))))
  await serviceReady(fresh, owner, 'flash', 1, monday + 2)
  const ask = vi.fn(respond)
  await Promise.all([1, 2].map(() => work(fresh, owner, monday + 2, ask)))
  expect(ask).toHaveBeenCalledTimes(2)
  expect((await saved(fresh)).receipts.map((r) => r.turn.text)).toEqual([ambiguous, short])
  expect(await delivered(fresh)).toMatchObject({
    sent: [1, 3],
    stopped: [2],
    waiting: [],
    pending: 0,
  })
})

it.each(['跨会话', '跨日', '插入联系', '换授权', '已恢复', '队列在先'])(
  '未看到或不再完整的问题不能靠纯编号执行 %s',
  async (mode) => {
    const s = await asking()
    const now = mode === '跨日' ? at(2, 1) : monday + 2
    if (mode === '插入联系') {
      await feed(s, { ...update, checked: now }, now)
      expect(await wake(s, owner, now)).toContain('古建调研')
    }
    if (mode === '换授权')
      await feed(s, { ...coverage, courseId: original[1]!.courseId, revision: 2, read: null }, now)
    if (mode === '已恢复')
      expect(await restoreSubmission(s, owner, 'change', ids[1]!, now)).toBe(true)
    if (mode === '队列在先') await receiveByScope(s, say('别的事', 'prior'), now, failed)
    const msg = say('2', 'reply')
    if (mode === '跨会话') msg.conversation = 'elsewhere'
    const ask = vi.fn(async (_: string, i: string) => {
      expect(JSON.parse(i).上次追问).toBeUndefined()
      return null
    })
    await receiveByScope(s, msg, now, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    expect((await saved(s)).inbox.at(-1)?.reminderPlan?.question).toBeUndefined()
  },
)

it('排队时还没问出来，恢复后不能借刚写入的追问执行旧编号', async () => {
  const s = await threeCourses()
  await receiveByScope(s, say(ambiguous), monday, async () => null)
  await receiveByScope(s, say('2', 'reply'), monday, async () => null)
  expect((await resume(s, owner, monday + 1, guess))?.outcome.kind).toBe('clarify')
  const ask = vi.fn(ignore('2'))
  await resume(s, owner, monday + 1, ask)
  expect(ask).toHaveBeenCalled()
  expect(await delivered(s)).toMatchObject({ waiting: [2, 3], sent: [1] })
})

it('收件后换版，不能把原来第二项换成另一门课', async () => {
  const s = await asking()
  await receiveByScope(s, say(short, 'answer'), monday + 1, async () => null)
  await feed(
    s,
    { ...coverage, courseId: original[1]!.courseId, revision: 2, read: null },
    monday + 2,
  )
  const receipt = await resume(s, owner, monday + 2, respond)
  expect(receipt?.reply).toContain('提醒约定已变化')
  expect(await delivered(s)).toMatchObject({ stopped: [], waiting: [], sent: [1, 2, 3] })
})

for (const scope of ['全部', [1, 2, 3]] as const) {
  const group = scope === '全部' ? scope : [...scope]
  it.each(['生态学的观鸟记录关掉。', '古建调研以后别提醒。', ambiguous, '古建调研之外都停掉。'])(
    '两次都误扩成整组时不能擅自停联 ' + JSON.stringify(group) + ' %s',
    async (text) => {
      const s = await threeCourses()
      await receiveByScope(
        s,
        say(text),
        monday,
        agree([change(text, group)], Array(3).fill('停止')),
      )
      expect(await delivered(s)).toMatchObject({ stopped: [], waiting: [1, 2, 3], sent: [] })
    },
  )
  it.each([
    { text: '三门都别催了。', except: [], stopped: [1, 2, 3], waiting: [], sent: [] },
    {
      text: '建筑史、生态学、动物学三门都关掉。',
      except: [],
      stopped: [1, 2, 3],
      waiting: [],
      sent: [],
    },
    {
      text: '除了生态学的观鸟记录，其他都关掉。',
      except: [2],
      stopped: [1, 3],
      waiting: [],
      sent: [2],
    },
    { text: '除了观鸟记录，其他都关掉。', except: [2], stopped: [1], waiting: [2, 3], sent: [] },
  ])(
    '整组使用同一套点名和例外依据 ' + JSON.stringify(group) + ' $text',
    async ({ text, except, stopped, waiting, sent }) => {
      const s = await threeCourses()
      await receiveByScope(
        s,
        say(text),
        monday,
        agree(
          [{ ...change(text, group), except }],
          [1, 2, 3].map((id) => (except.includes(id) ? '无变更' : '停止')),
        ),
      )
      expect(await delivered(s)).toMatchObject({ stopped, waiting, sent })
    },
  )
}

it('两次都漏读另一个点名的对象时，不能放行被遗漏的作业', async () => {
  const s = await threeCourses()
  const text = '生态学和建筑史都关掉。'
  await receiveByScope(
    s,
    say(text),
    monday,
    agree([change(text, [2])], ['无变更', '停止', '无变更']),
  )
  expect(await delivered(s)).toMatchObject({ waiting: [1, 2], stopped: [], sent: [3] })
})

it('追问后把选项误解为完整名单，不能擅自变更选项外的作业', async () => {
  const s = await asking()
  const text = '都关掉。'
  await receiveByScope(
    s,
    say(text, 'answer'),
    monday + 1,
    agree([change(text, '全部')], Array(3).fill('停止')),
  )
  expect(await delivered(s)).toMatchObject({ waiting: [1], stopped: [2, 3], sent: [] })
})

it('例外也必须能定位，不能借另一段里的课名替本人选一门', async () => {
  const s = await threeCourses()
  const a = '生态学我今天没去。'
  const b = '除了观鸟记录，其他作业的提醒都关掉。'
  await receiveByScope(
    s,
    say(a + b),
    monday,
    agree(
      [
        { quote: a, voice: '陈述' },
        { ...change(b, '全部'), except: [2] },
      ],
      ['停止', '无变更', '停止'],
    ),
  )
  expect(await delivered(s)).toMatchObject({ stopped: [1], waiting: [2, 3], sent: [] })
})

it.each([true, false])('两次同向错误，允许本人从当前约定一次纠正，保留原回执 %s', async (stop) => {
  const s = await threeCourses()
  await receiveByScope(s, say(stop ? all : retold), monday, stop ? ignore(all) : wrongVoice)
  const original = (await saved(s)).receipts
  const form = (await inboxStatus(s, owner, monday + 1)).reminders!
  expect(form.items.map((t) => t.status)).toEqual([stop ? '按约定' : '待澄清', '按约定', '按约定'])
  const apply = () =>
    changeReminders(
      s,
      owner,
      form,
      (stop ? ids : ids.slice(0, 1)).map((matterId) => ({
        matterId,
        decision: stop ? '停止' : '继续',
      })),
      monday + 1,
    )
  expect((await Promise.all([apply(), apply()])).filter(Boolean)).toHaveLength(1)
  expect(await apply()).toBe(false)
  const b = await saved(s)
  expect(b.receipts).toEqual(original)
  expect(await delivered(memory(JSON.parse(JSON.stringify(b))))).toMatchObject({
    sent: stop ? [] : [1, 2, 3],
    stopped: stop ? [1, 2, 3] : [],
    onTime: true,
  })
})

it('本人接手按事项选择，拒绝重复、错账号、跨日和被后来的原话取代的表单', async () => {
  const s = await asking()
  const form = (await inboxStatus(s, owner, monday + 1)).reminders!
  const pick = { matterId: ids[1]!, decision: '今天暂停' } as const
  expect(await changeReminders(s, owner, form, [pick, pick], monday + 1)).toBe(false)
  expect(await changeReminders(s, owner, { ...form, owner: 'other' }, [pick], monday + 1)).toBe(
    false,
  )
  expect(await changeReminders(s, owner, form, [pick], at(2, 1))).toBe(false)
  expect(await changeReminders(s, owner, form, [pick], monday + 1)).toBe(true)
  expect((await saved(s)).facts.stoppedSubmissions).toEqual([
    { matterId: ids[1], chosenAt: monday + 1, until: at(2, 0) },
  ])
  expect(await delivered(memory(await saved(s)))).toMatchObject({
    waiting: [3],
    paused: [2],
    sent: [1],
  })
  const fresh = (await inboxStatus(s, owner, monday + 1)).reminders!
  await receiveByScope(s, say('等一下', 'later'), monday + 2, failed)
  expect((await inboxStatus(s, owner, monday + 2)).reminders?.messages).toEqual([
    { id: 'later', text: '等一下', at: monday + 2 },
  ])
  expect(await changeReminders(s, owner, fresh, [pick], monday + 2)).toBe(false)
})

it.each([false, true])('本人先指定设置，再确认原话只涉及提醒。已经重定全部 %s', async (every) => {
  const s = await threeCourses()
  const turn = say(all)
  await receiveByScope(s, turn, monday, failed)
  const first = await inboxStatus(s, owner, monday)
  const stop = { matterId: ids[2]!, decision: '停止' } as const
  const chosen = every ? [pause, keep, stop] : [keep, stop]
  expect(await changeReminders(s, owner, first.reminders!, chosen, monday)).toBe(true)
  const state = await inboxStatus(s, owner, monday)
  const form = state.pending[0]!.remindersOnly!
  expect(form.targets.map((t) => t.matterId)).toEqual(every ? [] : [ids[0]])
  expect(state.reminders?.items.map((t) => t.awaiting)).toEqual([every ? [] : [turn.id], [], []])
  expect(await confirmReminders(s, owner, form, [stop], monday)).toBe(false)
  expect(
    await confirmReminders(
      s,
      owner,
      form,
      every ? [] : [{ matterId: ids[0]!, decision: '停止' }],
      monday,
    ),
  ).toBe(true)
  const done = await receiveByScope(s, turn, monday, failed)
  expect(done.reply).toContain('保留你后来选定')
  expect(done.superseded?.map((t) => t.decision)).toEqual(chosen.map((t) => t.decision))
  expect(await delivered(s)).toMatchObject({ sent: [2], paused: every ? [1] : [], pending: 0 })
})

it('本人在线确认只涉及提醒，第一次判断尚未返回也能办完，晚到结果不能覆盖', async () => {
  const s = await threeCourses()
  const result = await receiveByScope(s, say(all), monday, async (sys, input) => {
    const form = (await inboxStatus(s, owner, monday)).pending[0]!.remindersOnly!
    expect(
      await confirmReminders(
        s,
        owner,
        form,
        ids.map((matterId, i) => ({ matterId, decision: i === 1 ? '照旧' : '停止' })),
        monday,
      ),
    ).toBe(true)
    return stopAll(sys, input)
  })
  expect(result).toMatchObject({ confirmedAt: monday })
  expect(await delivered(s)).toMatchObject({ sent: [2], stopped: [1, 3], pending: 0 })
})

const stopAll = agree([change(all, '全部')], Array(3).fill('停止'))
const keep = { matterId: ids[1]!, decision: '继续' } as const
const pause = { matterId: ids[0]!, decision: '今天暂停' } as const

it('故障期间本人立即改两项。只跨过看过的原话，未选的仍等恢复', async () => {
  const s = await threeCourses()
  for (const [i, text] of [all, ambiguous].entries())
    await receiveByScope(s, say(text, 't' + i), monday, failed)
  const form = (await inboxStatus(s, owner, monday)).reminders!
  expect(form.messages.map((m) => m.text)).toEqual([all, ambiguous])
  expect(
    await changeReminders(s, owner, { ...form, messages: form.messages.slice(1) }, [keep], monday),
  ).toBe(false)
  expect(await changeReminders(s, owner, form, [keep, pause], monday)).toBe(true)
  const frozen = await saved(s)
  expect(frozen.receipts).toEqual([])
  expect(frozen.inbox.map((e) => e.requests)).toEqual([1, 1])
  const restart = () => memory(JSON.parse(JSON.stringify(frozen)))
  expect(await delivered(restart())).toMatchObject({
    sent: [2],
    paused: [1],
    pending: 2,
    onTime: true,
  })
  const newer = restart()
  await receiveByScope(newer, say(all, 'newer'), monday, failed)
  expect(await delivered(newer)).toMatchObject({ sent: [], pending: 3 })
  const resumed = restart()
  await resume(resumed, owner, monday + 1, stopAll)
  await resume(resumed, owner, monday + 1, guess)
  const book = await saved(resumed)
  expect(book.receipts.map((r) => r.turn.id)).toEqual(['t0', 't1'])
  expect(book.receipts[0]?.reply).not.toContain('生态学')
  expect(book.receipts[1]?.reply).not.toContain('生态学')
  expect(await delivered(resumed)).toMatchObject({
    sent: [2],
    paused: [1],
    stopped: [3],
    waiting: [],
    pending: 0,
  })
})

it('在第二次判断返回前重新选择，晚到的结果只办剩余约定', async () => {
  const s = await threeCourses()
  await receiveByScope(s, say(all), monday, async (sys, input) => {
    if (JSON.parse(input).提醒清单) {
      const form = (await inboxStatus(s, owner, monday)).reminders!
      expect(await changeReminders(s, owner, form, [keep], monday)).toBe(true)
    }
    return stopAll(sys, input)
  })
  expect(await delivered(s)).toMatchObject({ sent: [2], stopped: [1, 3], pending: 0 })
})

it('本人重新选择没有结清整句话，另一份作业的提交仍要记下', async () => {
  const s = await threeCourses()
  await receiveByScope(s, say(mixed), monday, failed)
  const form = (await inboxStatus(s, owner, monday)).reminders!
  expect(await changeReminders(s, owner, form, [keep], monday)).toBe(true)
  await resume(
    s,
    owner,
    monday + 1,
    agree(
      [
        change(mixed.slice(0, -progress.length), [2], '停止', '今天'),
        { quote: progress, voice: '其他交代' },
      ],
      ['无变更', '今天暂停', '无变更'],
    ),
  )
  expect(await delivered(s)).toMatchObject({
    sent: [1, 2, 3],
    reports: [1],
    paused: [],
    pending: 0,
  })
})

it('跨授权不能用之前对积压的选择放行，也不能重用旧表单', async () => {
  const s = await threeCourses()
  await receiveByScope(s, say(all), monday, failed)
  const form = (await inboxStatus(s, owner, monday)).reminders!
  expect(await changeReminders(s, owner, form, [keep], monday)).toBe(true)
  await feed(
    s,
    { ...coverage, courseId: original[1]!.courseId, revision: 2, read: null },
    monday + 1,
  )
  const next = (await inboxStatus(s, owner, monday + 1)).reminders!
  expect(next.items.map((t) => t.matterId)).toEqual([ids[0], ids[2]])
  expect(await changeReminders(s, owner, next, [keep], monday + 1)).toBe(false)
  expect(await delivered(s)).toMatchObject({ sent: [], pending: 1 })
})
