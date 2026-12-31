import { expect, it, vi } from 'vitest'
import {
  wake,
  wakeAt,
  receiveLegacy as receive,
  receiveTogether,
  type Book,
  type Store,
} from '../../src/agent-core/durable'
import { advance } from './conditions'
import { memory, monday } from './direct'
import { at, examples, period } from './week'
import { ordinary } from './overview'
import { coverage, feed, sample, task } from './evidence'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { matterId } from '../../src/agent-core/submission'
import { answer } from './sharedReading'

const owner = 'student'
const first = at(1, 18, 25)
const last = at(4, 18, 25)
const stop = at(5, 9)
const yes = { picks: [1], reason: '提醒' }
const choose = async () => yes
const load = async (store: Store) => (await store.load(owner)).book
async function change(store: Store, update: (b: Book) => void) {
  const { book, revision } = await store.load(owner)
  update(book)
  book.facts.version++
  expect(await store.save(owner, revision, book)).toBe(true)
}

const paperId = matterId(task)
const later = monday + 11

it.each(['仅回顾', '合并改期', '本人停联'])('临近提交，问过进度后又看到矛盾 %s', async (mode) => {
  const stopped = mode === '本人停联'
  const store = await reported()
  if (mode !== '仅回顾') await feed(store, { ...coverage, read: null }, later)
  await feed(store, { ...sample, checked: later, revision: 2, due: later + 20 }, later)
  await change(store, (b) => {
    b.state.contacts.push({
      at: monday,
      progress: true,
      subjects: [{ id: paperId, due: later + 20 }],
      text: '进展如何？',
    })
  })
  if (stopped) {
    const form = (await inboxStatus(store, owner, later)).reminders!
    expect(
      await changeReminders(store, owner, form, [{ matterId: paperId, decision: '停止' }], later),
    ).toBe(true)
  }
  const ask = vi.fn(choose)
  const messages = await advance(store, owner, later, later + 20, ask)
  expect(messages).toHaveLength(stopped ? 0 : 1)
  if (!stopped) expect(messages[0]![1]).toContain('未提交')
  if (mode === '合并改期') expect(messages[0]![1]).toContain('提交要求有变')
  expect(ask).toHaveBeenCalledTimes(mode === '仅回顾' ? 1 : 0)
  expect((await load(store)).state.contacts.filter((c) => c.mismatch)).toHaveLength(stopped ? 0 : 1)
})

async function reported() {
  const b = ordinary()
  b.facts.matters = []
  const s = memory(b)
  await feed(s, task)
  await feed(s, sample)
  const r = await receive(
    s,
    { owner, id: 'mine', focus: paperId, text: '交了。' },
    monday + 1,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status: 'submitted' },
    }),
  )
  expect(r.outcome.kind).toBe('report')
  return s
}

it('已交自报后平台撤去两个时限，说明缺项和回执分歧，不能虚构日期', async () => {
  const s = await reported()
  await feed(s, { ...coverage, read: null }, later)
  await feed(s, { ...sample, revision: 2, checked: later, due: null, lock: null }, later)
  const text = await wake(s, owner, later, choose)
  expect(text).toContain('未列应交和入口关闭时间')
  expect(text).toContain('核对时 eLearning 仍显示未提交')
  expect(text).not.toMatch(/1970|留出上传/)
})

it.each(['确认已交', '交错入口', '未到催交时间', '更正前停联', '过期才更正'])(
  '改期与核对同发，重启后本人回应，按实际催交记录履约 %s',
  async (mode) => {
    let s = await reported()
    const reminder = { original: '提前两小时提醒我提交', lead: 120 }
    const due = later + (mode === '未到催交时间' ? 180 : 60)
    await feed(s, { ...coverage, read: null, reminder }, later)
    await feed(s, { ...sample, revision: 2, checked: later, due }, later)
    const warning = await wake(s, owner, later, choose)
    expect(warning).toContain('提交要求有变')
    expect(warning).toContain('未提交')
    expect(warning).not.toContain('查阅 eLearning 时')
    s = memory(JSON.parse(JSON.stringify(await load(s))))
    if (mode === '更正前停联') {
      const form = (await inboxStatus(s, owner, later)).reminders!
      expect(
        await changeReminders(s, owner, form, [{ matterId: paperId, decision: '停止' }], later),
      ).toBe(true)
    }
    const confirmed = mode === '确认已交'
    const text = confirmed ? '交了。' : '刚刚看了，交到别的地方了，撤回刚才说的已交。'
    const at = mode === '过期才更正' ? due : later + 1
    const reply = await receiveTogether(
      s,
      { owner, id: 'reply', focus: paperId, text },
      at,
      async (system, input) =>
        !confirmed && JSON.parse(input).本人这次说
          ? { scope: 'current', date: false, follow: { kind: 'retract', restore: false } }
          : answer(system, input),
    )
    expect(reply.outcome.kind).toBe(confirmed ? 'report' : 'retract')
    await feed(s, { ...sample, revision: 3, checked: at + 1, due }, at + 1)
    s = memory(JSON.parse(JSON.stringify(await load(s))))
    const messages = await advance(s, owner, at + 1, due + 1, choose)
    if (mode === '交错入口' || mode === '未到催交时间') {
      expect(messages).toEqual([
        [Math.max(at + 1, due - 120), expect.stringContaining('查阅 eLearning 时')],
      ])
      expect(messages[0]![1]).not.toMatch(/提交要求有变|核对时/)
    } else expect(messages).toEqual([])
    const b = await load(s)
    expect(b.state.contacts.filter((c) => c.mismatch)).toHaveLength(1)
    expect(b.facts.progress?.map((p) => p.turn)).toEqual(confirmed ? ['reply'] : [])
    expect(b.school?.attempts).toEqual([])
  },
)

it('撤回后重新提交可以核对新矛盾，同一版时限已经催过就不再催', async () => {
  const s = await reported()
  const reminder = { original: '提前两小时提醒我提交', lead: 120 }
  const due = later + 60
  await feed(s, { ...coverage, read: null, reminder }, later)
  await feed(s, { ...sample, checked: later, due, revision: 2 }, later)
  expect(await wake(s, owner, later, choose)).toContain('核对时')
  const correct = (id: string, now: number) =>
    receive(s, { owner, id, focus: paperId, text: '说错了，还没交。' }, now, async () => ({
      scope: 'current',
      date: false,
      follow: { kind: 'retract', restore: false },
    }))
  expect((await correct('first', later + 1)).outcome.kind).toBe('retract')
  expect(await wake(s, owner, later + 1, choose)).toContain('查阅 eLearning 时')
  await receiveTogether(
    s,
    { owner, id: 'again', focus: paperId, text: '交了。' },
    later + 2,
    answer,
  )
  await feed(s, { ...sample, checked: later + 3, due, revision: 3 }, later + 3)
  expect(await wake(s, owner, later + 3, choose)).toContain('核对时')
  expect((await correct('second', later + 4)).outcome.kind).toBe('retract')
  expect(await advance(s, owner, later + 4, due, choose)).toEqual([])
  const contacts = (await load(s)).state.contacts
  expect(contacts.filter((c) => c.reminded)).toHaveLength(1)
  expect(contacts.flatMap((c) => c.mismatch ?? [])).toEqual(['mine', 'again'])
})

it('自报后平台仍显示未提交，单靠回顾发现矛盾。重启、重查也只提一次', async () => {
  const s = await reported()
  expect(wakeAt(await load(s))).toBeNull()
  await feed(s, { ...sample, revision: 2, checked: later }, later)
  const store = memory(JSON.parse(JSON.stringify(await load(s))))
  const ask = vi.fn(async (_: string, input: string) => {
    const options = JSON.parse(input).选项
    expect(options).toHaveLength(1)
    expect(options[0].提议).toContain('未提交')
    expect(input).not.toContain('mine')
    return yes
  })
  const messages = await advance(store, owner, later, later, ask)
  expect(messages).toHaveLength(1)
  const text = messages[0]![1]
  expect(text).toContain('学术写作 · 期末论文')
  expect(text).toContain('15:01')
  expect(text).toContain('15:11')
  expect(text).toContain('eLearning')
  expect(text).toContain('未提交')
  expect(text).not.toMatch(/提交失败|催交|留出上传|查阅 eLearning 时/)
  await feed(store, { ...sample, revision: 3, checked: later + 1 }, later + 1)
  await change(store, (b) => b.facts.wishes.push('重要的事情早点说。'))
  const restarted = memory(JSON.parse(JSON.stringify(await load(store))))
  expect(await advance(restarted, owner, later + 1, later + 120, ask)).toEqual([])
  expect(ask).toHaveBeenCalledOnce()
  const b = await load(restarted)
  expect(b.facts.progress).toMatchObject([{ turn: 'mine', status: 'submitted' }])
  expect(b.facts.matters[0]?.submission?.submitted).toBe(false)
  expect(b.school?.attempts).toEqual([])
})

it.each([
  '更早',
  '同一分钟',
  '平台确认',
  '无法查新',
  '仅观察',
  '没开回顾',
  '停止提醒',
  '用完预算',
  '总开关关闭',
  '安静时段',
  '超期',
])('自报和来源核验要区分时间、可靠性与授权 %s', async (mode) => {
  const store = await reported()
  const checked = mode === '更早' ? monday : mode === '同一分钟' ? monday + 1 : later
  await feed(store, { ...sample, checked, revision: 2, submitted: mode === '平台确认' }, later)
  if (mode === '无法查新') await feed(store, { ...task, revision: 3 }, later)
  await change(store, (b) => {
    if (mode === '仅观察') b.overview!.mode = 'observe'
    if (mode === '没开回顾') delete b.overview
    if (mode === '用完预算') b.overview!.limit = 0
    if (mode === '总开关关闭') b.prefs.allowed = false
    if (mode === '安静时段') b.facts.quietUntil = later + 30
    if (mode === '停止提醒') b.facts.stoppedSubmissions = [{ matterId: paperId, turn: 'stop' }]
  })
  const ask = vi.fn(choose)
  const now = mode === '超期' ? sample.due : later
  expect(await advance(store, owner, now, now, ask)).toEqual([])
  expect(ask).not.toHaveBeenCalled()
  if (mode === '仅观察')
    expect((await load(store)).overview?.last?.findings).toMatchObject([
      { kind: '提交记录不符', matters: [paperId] },
    ])
})

it.each([
  '窗口新记录',
  '只有旧记录',
  '仅开回顾',
  '已核对过',
  '预算用尽',
  '仍想安静',
  '平台确认',
  '已暂停',
])('周一发现矛盾，周四临近时限再看 %s', async (mode) => {
  let s = await reported()
  const window = sample.due - 120
  if (mode !== '仅开回顾')
    await feed(
      s,
      { ...coverage, read: null, reminder: { original: '提前两小时提醒我提交', lead: 120 } },
      later,
    )
  if (mode === '预算用尽')
    await change(s, (b) => {
      b.overview!.limit = 1
    })
  const ask = vi.fn(async (_: string, input: string) => {
    const imminent = JSON.parse(input).选项[0].时机
    if (imminent) expect(imminent).toContain('已到约定的提交提醒时段')
    return mode === '已核对过' || (imminent && mode !== '仍想安静')
      ? yes
      : { picks: [], reason: '先等同步' }
  })
  const update = (checked: number, revision: number) =>
    feed(
      s,
      { ...sample, revision, checked, submitted: mode === '平台确认' && checked >= window },
      checked,
    )
  await update(later, 2)
  const early = await advance(s, owner, later, later + 30, ask)
  expect(early.length).toBe(Number(mode === '已核对过'))
  await update(window - 1, 3)
  expect(await advance(s, owner, window - 1, window, ask)).toEqual([])
  expect(ask).toHaveBeenCalledOnce()
  s = memory(JSON.parse(JSON.stringify(await load(s))))
  if (mode === '已暂停')
    await change(s, (b) => {
      b.facts.stoppedSubmissions = [{ matterId: paperId, turn: 'pause', until: sample.due }]
    })
  const messages = []
  for (const i of [0, 1, 2]) {
    if (mode !== '只有旧记录') await update(window + i, 4 + i)
    messages.push(...(await advance(s, owner, window + i, window + i, ask)))
  }
  expect(messages).toEqual(
    mode === '窗口新记录' ? [[window, expect.stringContaining('确认一下提交回执')]] : [],
  )
  expect(ask).toHaveBeenCalledTimes(mode === '窗口新记录' || mode === '仍想安静' ? 2 : 1)
  const b = await load(s)
  expect(b.state.contacts.some((c) => c.reminded)).toBe(false)
  expect(b.school?.attempts).toHaveLength(0)
})

it.each(['平台已交', '本人停联', '模型静默'])('矛盾判断期间%s，不能留下过时提醒', async (mode) => {
  const store = await reported()
  await feed(store, { ...sample, checked: later, revision: 2 }, later)
  const ask = vi.fn(async () => {
    if (mode === '模型静默') return { picks: [], reason: '核对可能有延迟' }
    if (mode === '平台已交')
      await feed(store, { ...sample, checked: later, revision: 3, submitted: true }, later)
    else
      await change(store, (b) => {
        b.facts.stoppedSubmissions = [{ matterId: paperId, turn: 'stop' }]
      })
    return yes
  })
  expect(await wake(store, owner, later, ask)).toBeUndefined()
  expect(ask).toHaveBeenCalledOnce()
  expect(await advance(store, owner, later + 1, later + 61, ask)).toEqual([])
  expect(ask).toHaveBeenCalledOnce()
  expect((await load(store)).state.contacts).toEqual([])
})

it('原话本身没有授权。只观察时主动醒来并发现最晚起点，不调用模型或联系', async () => {
  const b = ordinary()
  const ask = vi.fn(choose)
  const { overview, ...legacy } = b
  expect(wakeAt(legacy)).toBeNull()
  overview!.mode = 'observe'
  const store = memory(b)
  expect(await store.due(monday)).toEqual([owner])
  await wake(store, owner, monday, ask)
  expect(wakeAt(await load(store))).toBe(first)
  await wake(store, owner, first, ask)
  const saved = await load(store)
  expect(saved.overview!.last).toMatchObject({
    at: first,
    findings: [{ kind: '起点', matters: ['report', 'talk'] }],
    reason: '仅内部回顾',
  })
  expect(saved.state.contacts).toEqual([])
  expect(ask).not.toHaveBeenCalled()
})

it.each([
  ['两件事争用周四', first],
  ['周三多两段一小时', first],
  ['周三多两小时', at(3, 18, 25)],
  ['只有一件事', last],
] as const)('%s，只靠持久唤醒赶在机会消失前提出选择', async (name, when) => {
  const b = ordinary(owner, examples()[name])
  const ask = vi.fn(choose)
  const store = memory(b)
  const result = await advance(store, owner, monday, when, ask)
  expect(result).toEqual([[when, expect.stringContaining('19:30')]])
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await load(store)).facts.bookings).toEqual(b.facts.bookings)
})

it('没回复时不立刻催，留到下一次取舍即将消失时只问一次进展', async () => {
  const store = memory(ordinary())
  const sent = await advance(store, owner, monday, stop, choose)
  expect(sent).toEqual([
    [first, expect.stringContaining('19:30')],
    [last, expect.stringContaining('进展怎么样')],
  ])
  const b = await load(store)
  expect(b.state.contacts[1]?.progress).toBe(true)
  expect(b.overview!.attempts.map((a) => a.at)).toEqual([first, last])
  expect(b.facts.progress).toBeUndefined()
  expect(wakeAt(b)).toBeNull()
})

it('同一份报告分两次写，错过第一段后仍能发现下一次机会', async () => {
  const b = ordinary()
  b.facts.matters[0]!.remaining!.push(...b.facts.matters.pop()!.remaining!)
  const sent = await advance(memory(b), owner, monday, stop, choose)
  expect(sent).toEqual([
    [first, expect.stringContaining('报告')],
    [last, expect.stringContaining('只能先做一部分')],
  ])
})

it('本人说已完成一项，下一次只看剩下的一项', async () => {
  const store = memory(ordinary())
  await advance(store, owner, monday, first, choose)
  const now = at(1, 21)
  const answer = await receive(
    store,
    { owner, id: 'done', text: '报告已经写完了', focus: 'report' },
    now,
    async () => ({ date: false, scope: 'current', follow: { kind: 'report', status: 'finished' } }),
  )
  expect(answer.outcome.kind).toBe('report')
  const sent = await advance(store, owner, now, stop, choose)
  expect(sent).toEqual([[last, expect.stringContaining('演示')]])
  expect(sent[0]![1]).not.toContain('报告')
})

it('已经留出时间，等安排结束再核对，不把安排当作完成', async () => {
  const store = memory(ordinary(owner, examples().两件事都已安排))
  expect(await advance(store, owner, monday, stop, choose)).toEqual([
    [at(1, 21), expect.stringContaining('进展怎么样')],
    [at(4, 21), expect.stringContaining('进展怎么样')],
  ])
})

it('安静时仍可内部发现，恢复后按最新空档提供取舍', async () => {
  const store = memory(ordinary(owner, examples().暂时不打扰))
  const ask = vi.fn(choose)
  await advance(store, owner, monday, first, ask)
  expect((await load(store)).overview!.last?.findings[0]?.kind).toBe('起点')
  expect(ask).not.toHaveBeenCalled()
  expect(await advance(store, owner, first + 1, stop, ask)).toEqual([
    [at(2, 8), expect.stringContaining('没法全排下')],
  ])
  expect(ask).toHaveBeenCalledTimes(1)
})

it('用时未知先问。不交出其他事情、历史原文、来源或读取授权', async () => {
  const b = ordinary(owner, examples().用时未知)
  b.facts.grants = [{ id: 'secret', matterId: 'talk', sources: ['secret'], reads: 1, until: stop }]
  b.state.readings = [
    { at: monday, matterId: 'talk', source: 'secret', grant: 'secret', material: '名单' },
  ]
  b.state.contacts = [{ at: monday, subjects: [{ id: 'report', due: stop }], text: '原始对话' }]
  const store = memory(b)
  const ask = vi.fn(async (_s: string, input: string) => {
    expect(input).not.toMatch(/报告|原始对话|secret|名单/)
    return yes
  })
  const when = at(4, 17, 55)
  expect(await advance(store, owner, monday, when, ask)).toEqual([
    [when, expect.stringContaining('还需要多久')],
  ])
  expect((await load(store)).state.readings).toEqual(b.state.readings)
})

it.each([[[]], [[1, 1]], [[2]]])('静默或无效选择消耗一次预算，无关换版不重问 %j', async (picks) => {
  const b = ordinary()
  b.overview!.limit = 1
  const store = memory(b)
  const ask = vi.fn(async () => ({ picks, reason: '模拟' }))
  expect(await advance(store, owner, monday, first, ask)).toEqual([])
  await change(store, () => {})
  expect(await advance(store, owner, first + 1, first + 1, ask)).toEqual([])
  expect((await load(store)).overview!.last?.reason).toBe('已判断过相同情况')
  expect(await advance(store, owner, first + 2, at(1, 20), ask)).toEqual([])
  expect((await load(store)).overview!.last?.reason).toBe('决策预算已用完')
  expect(ask).toHaveBeenCalledTimes(1)
  expect((await load(store)).overview!.attempts[0]?.result).toBe(picks.length ? '无效' : '静默')
})

it('判断异常保留已用预算和唤醒，不重发。后来的新风险仍能处理', async () => {
  const store = memory(ordinary())
  const ask = vi.fn(choose).mockRejectedValueOnce(Error('服务中断'))
  await expect(wake(store, owner, first, ask)).rejects.toThrow('服务中断')
  const b = await load(store)
  expect(b.overview!.attempts[0]?.result).toBe('未完成')
  expect(wakeAt(b)).toBe(first + 1)
  expect(await advance(store, owner, first + 1, at(1, 20), ask)).toEqual([
    [at(1, 19, 31), expect.stringContaining('没法全排下')],
  ])
  expect(ask).toHaveBeenCalledTimes(2)
})

it('两个扫描者只有一个能认领同一判断', async () => {
  const store = memory(ordinary())
  const ask = vi.fn(choose)
  const sent = await Promise.all([wake(store, owner, first, ask), wake(store, owner, first, ask)])
  expect(sent.filter(Boolean)).toHaveLength(1)
  expect(ask).toHaveBeenCalledTimes(1)
})

it.each(['调空日历', '停用'] as const)('模型尚未返回时%s，旧结果不能落库', async (name) => {
  const store = memory(ordinary())
  const result = await wake(store, owner, first, async () => {
    await change(store, (b) => {
      if (name === '停用') b.prefs.allowed = false
      else b.facts.bookings = [period(2)]
    })
    return yes
  })
  expect(result).toBeUndefined()
  const b = await load(store)
  expect(b.state.contacts).toEqual([])
  if (name === '停用') expect(wakeAt(b)).toBeNull()
  else
    expect(await advance(store, owner, first + 1, at(3, 18, 25), choose)).toEqual([
      [at(3, 18, 25), expect.stringContaining('19:30')],
    ])
})

it('慢响应跨过起点或授权失效时丢弃，仍有效可跨分钟执行', async () => {
  for (const [now, until, ok] of [
    [first + 1, stop, true],
    [first + 1, first + 1, false],
    [at(1, 19, 31), stop, false],
  ] as const) {
    const b = ordinary()
    b.overview!.until = until
    const store = memory(b)
    expect(Boolean(await wake(store, owner, first, choose, () => now))).toBe(ok)
    expect((await load(store)).overview!.attempts[0]!.result).toBe(ok ? '已联系' : '已过时')
  }
})

it('同刻先履行承诺，无需模型，不绕过专项询问再催同一项', async () => {
  const b = ordinary()
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: 'report',
      original: '问报告',
      topic: 'finished',
      stop: 'submitted',
      start: first,
      end: first + 30,
    },
  ]
  const store = memory(b)
  const ask = vi.fn(choose)
  expect(await advance(store, owner, monday, first + 2, ask)).toEqual([
    [first, expect.stringContaining('做完了吗')],
  ])
  expect(ask).not.toHaveBeenCalled()
})

it('明确约好的起点提醒不受一般判断预算影响，也不经一般回顾再次催促', async () => {
  const b = ordinary()
  b.facts.startWarning = { original: '提前一小时告诉我', timeZone: b.prefs.timeZone }
  const store = memory(b)
  const ask = vi.fn(choose)
  expect(await advance(store, owner, monday, stop, ask)).toEqual([
    [first, expect.stringContaining('19:30')],
  ])
  expect(ask).not.toHaveBeenCalled()
})

it('本人消息收下后尚未理解，不从一般回顾绕过，完成后重排', async () => {
  const store = memory(ordinary())
  const ask = vi.fn(choose)
  await receive(
    store,
    { owner, id: 'done', text: '报告已经写完了', focus: 'report' },
    first,
    async () => {
      expect(await wake(store, owner, first, ask)).toBeUndefined()
      expect(ask).not.toHaveBeenCalled()
      return { date: false, scope: 'current', follow: { kind: 'report', status: 'finished' } }
    },
  )
  expect(await advance(store, owner, first, stop, ask)).toEqual([
    [last, expect.stringContaining('演示')],
  ])
})

it('两件事各自放不下，一次选择、一次落库，保留各自的联系对象', async () => {
  const b = ordinary()
  b.facts.windows = []
  const store = memory(b)
  const ask = vi.fn(async () => ({ picks: [2, 1], reason: '一起核对' }))
  const sent = await advance(store, owner, monday, stop, ask)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(sent).toEqual([[monday, expect.stringMatching(/演示.*\n\n.*报告/)]])
  expect((await load(store)).state.contacts.map((c) => c.subjects[0]?.id)).toEqual([
    'talk',
    'report',
  ])
})

it('工作段过多保留未完成试排的原因，不宣称排不开', async () => {
  const b = ordinary()
  b.facts.matters[0]!.remaining = Array.from({ length: 13 }, (_, i) => ({
    id: String(i),
    minutes: 1,
  }))
  const store = memory(b)
  const ask = vi.fn(choose)
  await wake(store, owner, monday, ask)
  expect((await load(store)).overview!.last?.reason).toContain('未能完成')
  expect(ask).not.toHaveBeenCalled()
})

it('启动时已经错过周一的机会，只给当前仍成立的取舍，不补发昨天的提示', async () => {
  const store = memory(ordinary())
  const result = await wake(store, owner, at(2, 7), choose)
  expect(result).toContain('没法全排下')
  expect(result).not.toContain('12-14')
})
