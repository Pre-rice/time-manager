import { expect, it, vi } from 'vitest'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveByScope, restoreSubmission, resume, wake } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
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
      expect(rows[2]).toMatchObject({ match: false, actual: { stopped: [1] } })
    }
  },
)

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
  expect(form.items.map((t) => t.status)).toEqual([stop ? '按约定' : '已停止', '按约定', '按约定'])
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
  expect((await inboxStatus(s, owner, monday + 2)).reminders).toBeUndefined()
  expect(await changeReminders(s, owner, fresh, [pick], monday + 2)).toBe(false)
})
