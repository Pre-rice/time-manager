import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, wake, resume } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { observe } from '../../src/agent-core/inquiry'
import { inboxStatus, retrySignal } from '../../src/agent-core/handoff'
import { initial, review, settle } from '../../src/agent-core/review'
import { at } from './week'
import { monday, memory } from './direct'
import { feed, sample, assessment, coverage } from './evidence'
import {
  setup,
  group,
  writing,
  literature,
  owner,
  risk,
  judgment,
  reply,
  listening,
  prepare,
} from './attribution'

const load = async (store: Awaited<ReturnType<typeof setup>>) => (await store.load(owner)).book
const recognize = async () => judgment(risk)
const noModel = async () => {
  throw new Error('不应再次推理')
}

it('用简称和中文时间识别线索，刚问过的问题可直接回答第二门，不用手动引用或再次推理', async () => {
  const text = '论文今晚九点半必须交。'
  const store = await setup(text)
  const first = await wake(store, owner, monday, async () =>
    judgment({
      ...risk,
      title: '论文',
      quote: text,
      time: '今晚九点半',
    }),
  )
  expect(first).toContain('12-14 21:30')
  const turn = { owner, conversation: 'main', text: '第二门', id: 'short' }
  const result = await receive(store, turn, monday + 1, noModel)
  expect(result.outcome).toMatchObject({ kind: 'attribute', selected: matterId(literature) })
  expect(result.reply).toContain('近代文学')
  expect(result.reply).toContain('12-17 18:00')
  expect(await receive(store, turn, monday + 4, noModel)).toEqual(result)
  expect(await wake(store, owner, at(1, 20, 30), noModel)).toContain('近代文学')
})

it('跨会话和插入闲聊后不把课程名当作早先问题的短答', async () => {
  const store = await setup()
  await wake(store, owner, monday, recognize)
  const answer = async () => ({ date: false, scope: 'other', follow: { kind: 'none' } })
  const turn = { owner, id: 'side', conversation: 'side', text: '第二门' }
  await receive(store, turn, monday + 1, answer)
  await receive(store, { ...turn, id: 'back', conversation: 'main' }, monday + 2, answer)
  expect((await load(store)).facts.signals![0]!.choice).toBeUndefined()
})

it('两个同名作业，只问一次区别。短答、改口改变后续提醒，提交时间、考核和查证预算不动', async () => {
  const store = await setup()
  await feed(store, coverage)
  const ask = vi.fn(recognize)
  const lookup = vi.fn(noModel)
  const messages = await Promise.all(
    [1, 2].map(() => wake(store, owner, monday, ask, () => monday, lookup)),
  )
  expect(messages.filter(Boolean)).toHaveLength(1)
  expect(messages.find(Boolean)).toContain('「学术写作」还是「近代文学」')
  expect(ask).toHaveBeenCalledTimes(1)
  expect(lookup).not.toHaveBeenCalled()
  const key = (await load(store)).state.contacts[0]!.signal!.key
  const answer = reply(key, '近代文学')
  const result = await receive(store, answer, monday + 1, noModel)
  expect(result.reply).toContain('近代文学')
  expect(await receive(store, answer, monday + 2, noModel)).toEqual(result)
  expect(await wake(store, owner, monday + 2, noModel)).toBeUndefined()
  const change = reply(key, '不对，应该是学术写作。', 'fix')
  const corrected = await receive(store, change, monday + 3, async () => ({
    kind: 'select',
    course: '学术写作',
  }))
  expect(corrected.reply).toContain('学术写作')
  await wake(store, owner, monday + 4, noModel)
  expect(await store.due(at(1, 19, 59))).toEqual([])
  expect(await store.due(at(1, 20))).toEqual([owner])
  const final = await wake(store, owner, at(1, 20), noModel)
  expect(final).toContain('学术写作')
  expect(final).not.toContain('近代文学')
  expect(final).toContain('12-17 18:00')
  expect(await store.due(at(1, 20, 1))).toEqual([])
  const book = await load(store)
  expect(book.facts.matters.map((m) => [m.due, m.submission?.assessment])).toEqual([
    [sample.due, null],
    [sample.due, null],
  ])
  expect(book.school!.attempts).toEqual([])
  expect(book.state.contacts.at(-1)!.subjects).toMatchObject([{ id: matterId(writing) }])
})

it.each([true, false])('两种来源共用归属判断和时机。教务线索 %s', async (exam) => {
  const text = exam ? '近代文学期末论文（课程考核）' : '近代文学期末论文改到今晚 21:00 交。'
  const store = await setup(text, exam)
  const response = await wake(store, owner, monday, async (_system, input) => {
    expect(JSON.parse(input)).toEqual({
      时刻: exam ? [] : [risk.time],
      来源: exam ? '教务' : '年级群',
      原文: text,
      候选: [
        ['学术写作', '期末论文'],
        ['近代文学', '期末论文'],
      ],
    })
    return judgment({ ...risk, course: '近代文学', quote: text, time: exam ? null : risk.time })
  })
  expect(response).toContain('这可能关系到「近代文学')
  expect(response).toContain('21:00')
  expect(response).toContain('12-17')
  expect((await load(store)).facts.matters.every((m) => m.submission?.assessment === null)).toBe(
    true,
  )
  expect(await wake(store, owner, at(1, 20), noModel)).toContain('快到')
})

it.each([
  { ...risk, status: 'unrelated' },
  { ...risk, course: '学术写作' },
  { ...risk, quote: '期末论文改到今晚 19:00 交。' },
  { ...risk, time: '今晚 18:00' },
  { ...risk, title: '学期论文' },
  { ...risk, course: '外校课', grant: 'read' },
  { ...risk, grant: 'school' },
])('不落实无关、伪造、越界或证据不足的提议 %#', async (output) => {
  const store = await setup()
  expect(await wake(store, owner, monday, async () => judgment(output))).toBeUndefined()
  expect(await store.due(at(1, 20))).toEqual([])
  expect((await load(store)).school!.attempts).toEqual([])
})

it('来源换版、不同会话或把旧答复挪给另一个问题都不生效', async () => {
  const store = await setup()
  await wake(store, owner, monday, recognize)
  const key = (await load(store)).state.contacts[0]!.signal!.key
  const first = reply(key, '学术写作')
  await expect(receive(store, { ...first, conversation: 'side' }, monday, noModel)).rejects.toThrow(
    '来源消息',
  )
  await expect(
    receive(store, { ...first, focus: matterId(literature) }, monday, noModel),
  ).rejects.toThrow('来源消息')
  await feed(store, { ...group, revision: 2, text: '期末论文时间没改。' })
  await expect(receive(store, first, monday, noModel)).rejects.toThrow('来源消息')
  await wake(store, owner, monday, async () => ({ kind: 'ignore' }))
  expect(await store.due(at(1, 20))).toEqual([])
  expect(await feed(store, group)).toBe(false)
})

it('本人答复中断后保留原话，候选已换时不能套用旧选择', async () => {
  const store = await setup()
  await wake(store, owner, monday, recognize)
  const key = (await load(store)).state.contacts[0]!.signal!.key
  await expect(receive(store, reply(key, '是近代文学那门'), monday + 1, noModel)).rejects.toThrow(
    '推理',
  )
  await feed(store, { ...writing, courseId: 'AAA', course: '戏剧理论' }, monday + 2)
  const result = await resume(store, owner, monday + 3, noModel)
  expect(result?.reply).toContain('已经变了')
  expect((await load(store)).facts.signals![0]!.choice).toBeUndefined()
})

it('撤销群消息关联不取消平台提醒。即使模型臆造选项也不能替本人改口', async () => {
  const store = await setup()
  await feed(store, { ...coverage, reminder: { original: '提前一小时', lead: 60 } })
  await wake(store, owner, monday, recognize)
  const key = (await load(store)).state.contacts[0]!.signal!.key
  const invalid = await receive(store, reply(key, '我也不知道'), monday + 1, async () => ({
    kind: 'select',
    course: '近代文学',
  }))
  expect(invalid.outcome.kind).toBe('clarify')
  await receive(store, reply(key, '近代文学', 'answer'), monday + 2, noModel)
  await receive(store, reply(key, '都不是', 'withdraw'), monday + 3, async () => ({
    kind: 'withdraw',
  }))
  expect(await wake(store, owner, at(1, 20), noModel)).toBeUndefined()
  expect(await wake(store, owner, sample.due - 60, noModel)).toContain('查阅 eLearning 时')
})

it('来源判断在途时换版，旧输出不能落地。另一条已授权读取不会被消息文字扩大', async () => {
  const store = await setup()
  await feed(store, coverage)
  expect(
    await wake(store, owner, monday, async () => {
      await feed(store, { ...group, revision: 2, text: '已澄清，无需处理。' })
      return judgment(risk)
    }),
  ).toBeUndefined()
  expect((await load(store)).facts.signals).toEqual([])
  expect(await store.due(at(1, 20))).toEqual([])
  await expect(observe(store, owner, monday, { owner: 'other', event: group })).rejects.toThrow(
    '账号',
  )
})

it('消息先来、事项后到。相对日期从发表日算，安静期间不问，时限远时等到影响当日安排再问', async () => {
  const data = listening()
  data.facts.quietUntil = at(2, 21, 10)
  const store = memory(data)
  const text = '期末论文后天 21:00 截止。'
  await feed(store, { ...group, text })
  expect(await store.due(monday)).toEqual([])
  await prepare(store)
  expect(
    await wake(store, owner, at(2, 8), async () =>
      judgment({ ...risk, quote: text, time: '后天 21:00' }),
    ),
  ).toBeUndefined()
  expect(await store.due(at(2, 20, 59))).toEqual([])
  await wake(store, owner, at(2, 21), noModel)
  expect(await wake(store, owner, at(2, 21, 10), noModel)).toContain('哪门课')
  expect(await store.due(at(3, 20))).toEqual([])
})

it('模型中断不循环重试，不挡已有的临期提醒', async () => {
  const store = await setup()
  await feed(store, { ...coverage, reminder: { original: '提前一小时', lead: 60 } })
  await expect(wake(store, owner, monday, noModel)).rejects.toThrow('推理')
  expect((await load(store)).facts.signals![0]!.finding).toEqual({ kind: 'interrupted' })
  expect(await wake(store, owner, monday, noModel)).toBeUndefined()
  expect(await wake(store, owner, sample.due - 60, noModel)).toContain('学术写作')
})

it('群消息判断中断，重连可看原文。本人明确要求后只再核一次，竞争不重复花费', async () => {
  const s = await setup()
  await expect(wake(s, owner, monday, noModel)).rejects.toThrow()
  const store = memory(await load(s))
  const status = async (at: number) => (await inboxStatus(store, owner, at)).signals
  expect(await status(monday + 1)).toMatchObject([
    { source: group.source, text: group.text, retry: undefined },
  ])
  const at = monday + 5
  const retry = (await status(at))[0]!.retry!
  expect(retry).toBeDefined()
  expect(await retrySignal(store, owner, { ...retry, owner: 'other' }, at)).toBe(false)
  const approvals = await Promise.all([1, 2].map(() => retrySignal(store, owner, retry, at)))
  expect(approvals.filter(Boolean)).toHaveLength(1)
  const ask = vi.fn(recognize)
  const replies = await Promise.all([1, 2].map(() => wake(store, owner, at, ask)))
  expect(ask).toHaveBeenCalledOnce()
  expect(replies.filter(Boolean)).toEqual([expect.stringContaining('哪门课')])
  expect(await status(at)).toEqual([])
  expect(await retrySignal(store, owner, retry, at)).toBe(false)
})

it('重新核对也失败，旧请求迟到不能覆盖，不能再试第三次', async () => {
  const store = await setup()
  const later = monday + 5
  const first = vi.fn(async () => {
    const retry = (await inboxStatus(store, owner, later)).signals[0]!.retry!
    expect(await retrySignal(store, owner, retry, later)).toBe(true)
    await expect(wake(store, owner, later, noModel)).rejects.toThrow()
    return recognize()
  })
  expect(await wake(store, owner, monday, first)).toBeUndefined()
  expect(first).toHaveBeenCalledOnce()
  expect((await inboxStatus(store, owner, later + 5)).signals).toMatchObject([{ retry: undefined }])
  expect((await load(store)).state.contacts).toEqual([])
})

it.each(['过期', '换版', '撤权'])('%s后不能沿用重核确认，撤权后不再返回原文', async (change) => {
  const store = await setup()
  await expect(wake(store, owner, monday, noModel)).rejects.toThrow()
  const now = monday + 5
  const retry = (await inboxStatus(store, owner, now)).signals[0]!.retry!
  const later = change === '过期' ? at(1, 21) : now
  if (change === '换版')
    await feed(store, { ...group, revision: 2, text: '改到明天 17:00 交期末论文。' }, now)
  if (change === '撤权') {
    const { book, revision } = await store.load(owner)
    delete book.facts.signalRule
    book.facts.version++
    await store.save(owner, revision, book)
  }
  expect(await retrySignal(store, owner, retry, later)).toBe(false)
  const status = await inboxStatus(store, owner, later)
  if (change === '过期') expect(status.signals).toMatchObject([{ retry: undefined }])
  else expect(status.signals).toEqual([])
})

it('一份原文的部分要求已经核实，不用整份重试来覆盖本人已经收到的问题', async () => {
  const store = await setup()
  const question = await wake(store, owner, monday, async () => judgment(risk, {}))
  expect(question).toContain('哪门课')
  expect((await inboxStatus(store, owner, monday + 5)).signals).toMatchObject([
    { text: group.text, issue: expect.stringContaining('没能核实'), retry: undefined },
  ])
})

it('已核实提交后不再用同名猜测，主动联系前重新核对原来的约定', async () => {
  const store = await setup()
  await wake(store, owner, monday, recognize)
  const { facts } = await load(store)
  const turn = await review(initial(owner, monday), facts, monday, noModel)
  expect(turn!.state.pending!.action.kind).toBe('signal')
  delete facts.signalRule
  expect(settle(turn!.state, facts, monday, new Map()).message).toBeUndefined()
  await feed(store, { ...sample, submitted: true, revision: 2 })
  expect(await wake(store, owner, monday + 1, noModel)).toBeUndefined()
})

it('没有获准的来源或已有明确考核关联时不再问模型', async () => {
  const store = memory(listening())
  await prepare(store)
  await feed(store, { ...group, source: '隔壁班' })
  await feed(store, { ...writing, exam: assessment.exam, revision: 2 })
  await feed(store, { ...assessment, description: '学术写作期末论文' })
  expect(await store.due(monday)).toEqual([])
  expect(await wake(store, owner, monday, noModel)).toBeUndefined()
})

it('连带摘录时间修饰语仍按完整时刻唤醒，截短时刻或者把多个时间一起抄下来则不能采信', async () => {
  const text = '论文今天 17:30 以前上传。'
  const store = await setup(text)
  const response = await wake(store, owner, monday, async () =>
    judgment({
      ...risk,
      title: '论文',
      quote: text,
      time: '今天 17:30 以前',
    }),
  )
  expect(response).toContain('12-14 17:30')
  for (const [quote, time] of [
    ['论文今晚九点半交。', '今晚九点'],
    ['论文今晚九点或明晚八点交。', '今晚九点或明晚八点'],
  ] as const) {
    const invalid = await setup(quote)
    expect(
      await wake(invalid, owner, monday, async () =>
        judgment({ ...risk, title: '论文', quote, time }),
      ),
    ).toBeUndefined()
    expect((await load(invalid)).facts.signals![0]!.finding?.kind).toBe('invalid')
  }
})

it('无可核对的时刻或者已过时的线索不必交给模型', async () => {
  for (const text of ['今晚讨论期末论文。', '期末论文今天 12:00 交。']) {
    const store = await setup(text)
    expect(await wake(store, owner, monday, noModel)).toBeUndefined()
    expect(await store.due(monday + 1)).toEqual([])
  }
})

it('同名作业只有一门未交也要问归属。选了已交的那门就安静', async () => {
  const store = await setup()
  await feed(store, { ...sample, submitted: true, revision: 2 })
  expect(await wake(store, owner, monday, recognize)).toContain('「学术写作」还是「近代文学」')
  const answer = await receive(
    store,
    { id: 'one', owner, conversation: 'main', text: '第一门' },
    monday + 1,
    noModel,
  )
  expect(answer.reply).toContain('已经显示已交')
  expect(await store.due(at(1, 20))).toEqual([])
})

it.each(['平台核实', '自报已交'])('本人选好后%s，不再为这条消息单独提醒', async (update) => {
  const store = await setup()
  await wake(store, owner, monday, recognize)
  await receive(
    store,
    { id: 'selected', owner, conversation: 'main', text: '学术写作' },
    monday + 1,
    noModel,
  )
  if (update === '平台核实')
    await feed(store, { ...sample, due: at(1, 21), revision: 2 }, monday + 2)
  else
    await receive(
      store,
      { id: 'submitted', owner, focus: matterId(writing), text: '刚交了' },
      monday + 2,
      async () => ({
        date: false,
        scope: 'current',
        follow: { kind: 'report', status: 'submitted' },
      }),
    )
  expect(await wake(store, owner, at(1, 20), noModel)).toBeUndefined()
  expect(await store.due(at(1, 20))).toEqual([])
})

it.each([true, false])('新增同名事项不能篡改已给出的选择，已撤销 %s', async (withdraw) => {
  const store = await setup()
  await wake(store, owner, monday, recognize)
  const key = (await load(store)).state.contacts[0]!.signal!.key
  await receive(store, reply(key, withdraw ? '都不是' : '第二门'), monday + 1, async () => ({
    kind: 'withdraw',
  }))
  await feed(store, { ...writing, courseId: '101', course: '摄影' }, monday + 2)
  const result = await wake(store, owner, at(1, 20), noModel)
  if (withdraw) expect(result).toBeUndefined()
  else expect(result).toContain('近代文学')
})

it('同课的两个作业要展示完整题目，按展示顺序理解回答', async () => {
  const text = '学术写作的论文今晚 21:00 收。'
  const store = memory(listening())
  await feed(store, writing)
  const other = { ...writing, title: '期中论文', assignmentId: '400' }
  await feed(store, other)
  await feed(store, { ...group, text })
  const message = await wake(store, owner, monday, async () =>
    judgment({
      ...risk,
      course: '学术写作',
      title: '论文',
      quote: text,
    }),
  )
  expect(message).toContain('「学术写作 · 期末论文」还是「学术写作 · 期中论文」')
  const result = await receive(
    store,
    { id: 'two', owner, conversation: 'main', text: '第二项' },
    monday + 1,
    noModel,
  )
  expect(result.outcome).toMatchObject({ kind: 'attribute', selected: matterId(other) })
})

it('认领与发起之间撤回许可，原文不会发给模型', async () => {
  const store = await setup()
  const interrupt = {
    ...store,
    async save(...args: Parameters<typeof store.save>) {
      const saved = await store.save(...args)
      const row = await store.load(owner)
      delete row.book.facts.signalRule
      row.book.facts.version++
      await store.save(owner, row.revision, row.book)
      return saved
    },
  }
  expect(await wake(interrupt, owner, monday, noModel)).toBeUndefined()
  expect(await store.due(monday)).toEqual([])
})

it('同一时刻有两条不同通知要核对，不能擅自把第二门绑定给最后一条', async () => {
  const store = await setup()
  const text = '期末论文今晚 22:00 收。'
  await feed(store, { ...group, id: 'other', text })
  await wake(store, owner, monday, recognize)
  await wake(store, owner, monday, async () =>
    judgment({ ...risk, quote: text, time: '今晚 22:00' }),
  )
  expect((await load(store)).state.contacts).toHaveLength(2)
  const result = await receive(
    store,
    { id: 'two', owner, conversation: 'main', text: '第二门' },
    monday + 1,
    async () => ({ date: false, scope: 'other', follow: { kind: 'none' } }),
  )
  expect(result.outcome.kind).not.toBe('attribute')
  expect((await load(store)).facts.signals!.every((s) => !s.choice)).toBe(true)
})
