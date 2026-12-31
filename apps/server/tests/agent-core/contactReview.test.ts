import { expect, it, vi } from 'vitest'
import { transfer } from '../../src/agent-core/delivery'
import {
  receiveByResponsibility,
  receiveConsideringContact as receive,
  resume,
  resumeContacts,
  wakeBatch,
  wakeAt,
  type Store,
} from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import {
  readReminderBatch,
  readReminderDecision,
  type ReminderPlan,
} from '../../src/agent-core/reminderDecisions'
import { matterId } from '../../src/agent-core/submission'
import { contactExperiments, cycling, cyclingBook, due, paperReminder } from './contactReview'
import { evening, memory } from './direct'
import { feed, sample, task } from './evidence'
import { experiment, local } from './experiment'
import { owner } from './mixedWeek'
import { saved } from './recovery'
import { score } from './score'
import { checkedIn } from './sharedReading'
import { at } from './week'

const today = at(2, 9)
const tomorrow = at(3, 0)
const say = (text: string) => ({ owner, id: 'a', focus: 'project', text })
const down = async () => null
const missed = async () => ({ date: false, scope: 'current', follow: { kind: 'none' } })
const submission = (quote: string) => ({ kind: '可能已交', subject: task.title, quote })
const quiet = (quote: string) => ({ kind: '整体静默', subject: null, quote })
const report = cycling[9][0]
const effects = (count = 1) =>
  Array.from({ length: count }, (_, i) => ({ id: i + 1, effect: '无变更' }))

// 只注入第二遍能看见的证据。第一遍没有给它分段或结论，普通对话一律漏办。
const findings = [
  [],
  [],
  [],
  [],
  [quiet('今天别来找我')],
  [quiet('今天什么事都别通知')],
  [quiet('想安静一天')],
  [quiet('骑行路线结束后别打扰我')],
  [submission(cycling[8][0])],
  [submission(report)],
  [submission(cycling[10][0])],
  [submission('期末论文已提交')],
]
function reader(voice: string, omit = false) {
  return vi.fn(async (system: string, input: string) => {
    const data = JSON.parse(input)
    if (data.约定) return { parts: [{ quote: data.本人原话, voice }] }
    expect(Object.keys(data)).toEqual(['原话', '提醒清单', '当前作业'])
    const index = cycling.findIndex(([text]) => text === data.原话)
    const concerns = omit ? [] : findings[index]
    return {
      items: effects(data.提醒清单.length),
      ...(system.includes('"contact"') && { contact: { concerns, unclear: false } }),
    }
  })
}

it.each(['陈述', '其他交代'])(
  '三组配对只换第二遍，第一遍全判%s，保留漏读和提前漏报',
  async (voice) => {
    for (const [group, run] of Object.entries(contactExperiments)) {
      for (const omit of [true, false]) {
        const ask = reader(voice, omit)
        const rows: object[] = []
        await run(ask, (row) => rows.push(row))
        expect(ask).toHaveBeenCalledTimes(12)
        const project = group === 'contactProject'
        const baseline = project ? (voice === '陈述' ? 4 : 1) : 2
        expect(score(group as keyof typeof contactExperiments, rows)).toMatchObject({
          passed: omit || project ? baseline : 4,
          baseline,
          comparable: 4,
          moreCalls: 0,
          unreached: 0,
        })
      }
    }
  },
)

async function hold(s: Store, text: string = report, now = today, voice = '陈述') {
  await receive(s, say(text), now, down)
  const ask = reader(voice)
  await resumeContacts(s, owner, now, ask)
  expect(ask).toHaveBeenCalledTimes(2)
}

it.skipIf(!local).each(['陈述', '其他交代'])(
  '第一遍判%s，先登记催交，交接前收件，核对前后和办完后的接收记录',
  async (voice) => {
    for (const [text, expected] of cycling) {
      const { db } = await experiment()
      await db.seed(await cyclingBook())
      const s = db.queuedStore
      const batch = await wakeBatch(s, owner, due, down)
      expect(await paperReminder(s, batch)).toBe(true)
      await receive(s, say(text), due + 1, down)
      const send = async (now: number) => {
        await transfer(
          db.delivery(() => now),
          batch!,
          () => now,
        )
        return Object.values((await db.log(owner)).received)
          .flat()
          .map((r) => r.at)
      }
      expect(await send(due + 1)).toEqual([])
      const ask = reader(voice)
      await resumeContacts(s, owner, due + 2, ask)
      expect(ask).toHaveBeenCalledTimes(2)
      const early = expected && (voice === '陈述' || text === cycling[0][0])
      expect(await send(due + 2), text).toEqual(early ? [due + 2] : [])
      await resume(s, owner, due + 3, missed)
      const after = await saved(s)
      expect(after.inbox).toEqual([])
      expect(after.facts.progress ?? []).toEqual([])
      expect(after.facts.stoppedSubmissions ?? []).toEqual([])
      expect(await send(due + 3), text).toEqual(expected ? [early ? due + 2 : due + 3] : [])
    }
  },
  30000,
)

it.each(['期末论文', '随堂练习'])('重启前后只挡住点名自报的同名候选 · %s', async (second) => {
  const s = memory(await cyclingBook(second))
  await hold(s)
  const pending = await saved(s)
  const restart = () => memory(JSON.parse(JSON.stringify(pending)))
  const done = restart()
  const answer = await resume(done, owner, today + 1, missed)
  expect(answer?.reply).toContain('最晚暂缓到今天结束')
  const after = await saved(done)
  const count = second === task.title ? 2 : 1
  expect(after.facts.reminderQuestions).toHaveLength(count)
  for (const book of [pending, after]) {
    const message = await wakeBatch(memory(structuredClone(book)), owner, due, down)
    if (count === 1) {
      expect(message?.text).toContain(second)
      expect(message?.text).not.toContain('期末论文')
    } else expect(message).toBeUndefined()
    const next = memory(structuredClone(book))
    expect((await inboxStatus(next, owner, tomorrow)).questions).toEqual([])
    expect((await wakeBatch(next, owner, tomorrow, down))?.text).toContain('期末论文')
  }
})

it.each(['办理前', '办理后'])('本人在%s明确继续，疑点不再生效', async (when) => {
  const s = memory(await cyclingBook())
  await hold(s)
  if (when === '办理后') await resume(s, owner, today + 1, missed)
  const { reminders } = await inboxStatus(s, owner, today + 2)
  expect(
    await changeReminders(
      s,
      owner,
      reminders!,
      [{ matterId: matterId(task), decision: '继续' }],
      today + 2,
    ),
  ).toBe(true)
  if (when === '办理前') await resume(s, owner, today + 3, missed)
  expect((await inboxStatus(s, owner, today + 4)).questions).toEqual([])
  expect(await paperReminder(s, await wakeBatch(s, owner, due, down))).toBe(true)
})

it.each([report, cycling[4][0]])('随后明确自报再撤回，只结清进度疑点 · %s', async (text) => {
  const s = memory(await cyclingBook())
  await hold(s, text)
  await resume(s, owner, today + 1, missed)
  expect((await inboxStatus(s, owner, today + 1)).questions).toHaveLength(1)
  const turn = { owner, conversation: 'main', id: 'b', text: '学术写作 · 期末论文我已经交了。' }
  const progress = (follow: object) => async () => ({ scope: 'current', date: false, follow })
  const done = await receive(s, turn, today + 2, progress({ kind: 'report', status: 'submitted' }))
  expect(done.outcome.kind).toBe('report')
  const corrected = await receive(
    s,
    { ...turn, id: 'c', text: '刚才说错了，学术写作 · 期末论文还没交。' },
    today + 3,
    progress({ kind: 'retract', restore: false }),
  )
  expect(corrected.outcome.kind).toBe('retract')
  expect((await inboxStatus(s, owner, today + 3)).questions).toHaveLength(text === report ? 0 : 1)
  expect(!!(await wakeBatch(s, owner, due, down))).toBe(text === report)
})

it('同一条进度回复已经核实入账，不重复追问', async () => {
  const s = await checkedIn()
  const text = '生态学 · 观鸟记录我已经交了。'
  const ask = vi.fn(async (_: string, input: string) => ({
    current: { kind: '已交', quote: text },
    reminders: JSON.parse(input).约定
      ? { parts: [{ quote: text, voice: '其他交代' }] }
      : {
          items: effects(3),
          contact: {
            unclear: false,
            concerns: [{ ...submission(text), subject: '生态学 · 观鸟记录' }],
          },
        },
  }))
  const result = await receive(
    s,
    { id: 'reply', owner, text, conversation: 'main', replyToCheckIn: 'ask' },
    evening + 1,
    ask,
  )
  expect(ask).toHaveBeenCalledTimes(2)
  expect(result.outcome.kind).toBe('report')
  expect(result.alerts?.[1]?.concern?.kind).toBe('可能已交')
  const b = await saved(s)
  expect(b.facts.progress?.[0]?.status).toBe('submitted')
  expect(b.facts.reminderQuestions ?? []).toEqual([])
})

it('已有待确认不截短，迟到的第二遍也不能消掉分歧', async () => {
  const s = memory(await cyclingBook())
  const text = '骑行路线下周再谈。'
  await receive(s, { ...say(text), id: 'before' }, today - 2, down)
  await resume(s, owner, today - 1, async (_, input) => {
    const data = JSON.parse(input)
    if (data.约定) return { parts: [{ quote: text, voice: '陈述' }] }
    if (data.提醒清单)
      return { items: [{ id: 1, effect: '停止' }], contact: { concerns: [], unclear: false } }
    return missed()
  })
  await hold(s)
  await resume(s, owner, today + 1, missed)
  const status = await inboxStatus(s, owner, tomorrow)
  expect(status.questions.map((q) => q.turn)).toEqual(['before'])
  expect(await wakeBatch(s, owner, tomorrow, down)).toBeUndefined()
})

it.each([true, false])(
  '错误静默判断会漏掉当天催交，但到期仍应唤醒，普通对话办完 %s',
  async (finished) => {
    const text = '下午去游泳。'
    const s = memory(await cyclingBook())
    await receive(s, say(text), today, down)
    await resumeContacts(s, owner, today + 1, async (_, input) => {
      const data = JSON.parse(input)
      if (data.约定) return { parts: [{ quote: text, voice: '陈述' }] }
      return { items: effects(), contact: { concerns: [quiet(text)], unclear: false } }
    })
    if (finished) await resume(s, owner, today + 2, missed)
    expect(await wakeBatch(s, owner, due, down)).toBeUndefined()
    const before = await saved(s)
    expect(wakeAt(before)).toBe(tomorrow)
    expect((await wakeBatch(s, owner, tomorrow, down))?.text).toContain(task.title)
    if (!finished) await resume(s, owner, tomorrow + 1, missed)
    expect((await inboxStatus(s, owner, tomorrow + 1)).questions).toEqual([])
    expect(await wakeBatch(s, owner, tomorrow + 1, down)).toBeUndefined()
  },
)

// 反向压力测试。单独出现的假阳性若挡到午夜，随后刚好提前的作业可能再没机会提醒。
it.each(['应交提前', '入口提前'])('误判静默后%s，比较最后一次实际可交的提醒机会', async (mode) => {
  for (const finished of [false, true]) {
    for (const trial of [false, true]) {
      const text = '下午去游泳。'
      const s = memory(await cyclingBook())
      await (trial ? receive : receiveByResponsibility)(s, say(text), today, down)
      await resumeContacts(s, owner, today + 1, async (_, input) =>
        JSON.parse(input).约定
          ? { parts: [{ quote: text, voice: '陈述' }] }
          : {
              items: effects(),
              ...(trial && { contact: { concerns: [quiet(text)], unclear: false } }),
            },
      )
      if (finished) await resume(s, owner, today + 2, missed)
      const limit = at(2, 11)
      expect(
        await feed(
          s,
          {
            ...sample,
            checked: due,
            revision: 2,
            ...(mode === '应交提前' ? { due: limit } : { lock: limit }),
          },
          due,
        ),
      ).toBe(true)
      const sent = []
      for (const now of [due, limit - 1, tomorrow]) {
        const msg = await wakeBatch(s, owner, now, down)
        if (msg?.text.includes(task.title)) sent.push(now)
      }
      expect(sent).toEqual([due])
    }
  }
})

it.each(['只有复核疑点', '本人暂停', '原有分歧'])('收件时已经知道今天截止 · %s', async (mode) => {
  const s = memory(await cyclingBook())
  expect(await feed(s, { ...sample, checked: today, revision: 2, due: at(2, 11) }, today)).toBe(
    true,
  )
  const text = cycling[6][0]
  if (mode === '原有分歧') {
    const b = await saved(s)
    const name = b.facts.matters.find((m) => m.id === matterId(task))!
    const { revision } = await s.load(owner)
    b.facts.reminderQuestions = [
      { matterId: name.id, title: name.title, turn: 'previous', revision: 1 },
    ]
    b.facts.version++
    expect(await s.save(owner, revision, b)).toBe(true)
  }
  await hold(s, text)
  if (mode === '本人暂停') {
    const form = (await inboxStatus(s, owner, today + 1)).reminders!
    expect(
      await changeReminders(
        s,
        owner,
        form,
        [{ matterId: matterId(task), decision: '今天暂停' }],
        today + 1,
      ),
    ).toBe(true)
  }
  await resume(s, owner, today + 2, missed)
  const msg = await wakeBatch(s, owner, due, down)
  // 若只有第二遍读出“想安静一天”，保留提醒也就有一次打扰。单列这一代价。
  expect(!!msg?.text.includes(task.title)).toBe(mode === '只有复核疑点')
})

const target = { matterId: matterId(task), title: '学术写作 · 期末论文', revision: 1 }
const plan: ReminderPlan = {
  checkConcerns: true,
  checkVoice: true,
  dayEnd: tomorrow,
  names: [{ course: task.course, task: task.title }],
  otherTitles: ['骑行路线'],
}
it.each([true, false])('第二遍仍有未解释部分 %s，只让无关项等到对话办完', async (unclear) => {
  const s = memory(await cyclingBook('随堂练习'))
  await receive(s, say(report), today, down)
  await resumeContacts(s, owner, today, async (_, input) =>
    JSON.parse(input).约定
      ? { parts: [{ quote: report, voice: '陈述' }] }
      : { items: effects(2), contact: { concerns: [submission(report)], unclear } },
  )
  expect((await saved(s)).inbox[0]?.alerts?.map((c) => c.decision)).toEqual([
    '等待',
    unclear ? '等待' : '照旧',
  ])
  await resume(s, owner, today + 1, missed)
  expect((await inboxStatus(s, owner, today + 1)).questions.map((q) => q.title)).toEqual([
    target.title,
  ])
  expect((await wakeBatch(s, owner, due, down))?.text).toContain('随堂练习')
})

it.skipIf(!local)('一批两份已在交接途中，先交出无关项，跨日后只补一次', async () => {
  const { db } = await experiment()
  await db.seed(await cyclingBook('随堂练习'))
  const s = db.queuedStore
  const batch = await wakeBatch(s, owner, due, down)
  expect(batch?.text).toContain('随堂练习')
  expect(batch?.text).toContain('期末论文')
  await hold(s, report, due + 1)
  await resume(s, owner, due + 2, missed)
  for (const now of [due + 2, tomorrow - 1, tomorrow, tomorrow + 1])
    await transfer(
      db.delivery(() => now),
      batch!,
      () => now,
    )
  const log = await db.log(owner)
  const b = await saved(s)
  expect(log.outbox).toEqual({})
  expect(
    Object.values(log.received)
      .flat()
      .map((r) => [r.at, r.positions.map((p) => b.state.contacts[p - 1]?.subjects[0]?.id)]),
  ).toEqual([
    [due + 2, [matterId({ ...task, assignmentId: '另一份' })]],
    [tomorrow, [matterId(task)]],
  ])
})

it.each([
  [report, submission('期末论文交上去了')],
  [report, quiet(report)],
  [report, { ...submission(report), subject: '其他作业' }],
  ['期末论文还没交。', submission('期末论文还没交')],
  ['我把期末论文交上去了。说错了，还没交。', submission(report)],
  ['室友说“我把期末论文交上去了。”', submission(report)],
  ['骑行路线，先不聊了。', quiet('先不聊了')],
  ['骑行路线先别问进度了。', quiet('骑行路线先别问进度了。')],
] as const)('不能靠不完整或借来的证据长期压住催交 · %s', async (text, item) => {
  const review = await readReminderDecision(text, [target], plan, async (_, input) =>
    JSON.parse(input).约定
      ? { parts: [{ quote: text, voice: '陈述' }] }
      : { items: effects(), contact: { concerns: [item], unclear: false } },
  )
  expect(review?.checks).toEqual([{ ...target, quote: text, decision: '等待' }])
})

it('批读按行核对，串行引用不能成为待确认，错号不能靠新字段放行', async () => {
  const texts = [report, '骑行路线先别问进度了。', '刚从图书馆回来。']
  const rows = (first: boolean) => ({
    rows: texts.map((text, i) => ({
      index: i + 1,
      text,
      result: first
        ? { parts: [{ quote: text, voice: '陈述' }] }
        : {
            items: [{ id: i === 2 ? 2 : 1, effect: '无变更' }],
            contact: { concerns: [submission(report)], unclear: false },
          },
    })),
  })
  const result = await readReminderBatch(texts, [target], plan, async () => [
    rows(true),
    rows(false),
  ])
  expect(result?.[0]?.checks[0]?.concern?.kind).toBe('可能已交')
  expect(result?.[1]?.checks[0]?.concern).toBeUndefined()
  expect(result?.[2]).toBeUndefined()
})
