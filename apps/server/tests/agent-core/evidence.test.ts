import { it, expect, vi } from 'vitest'
import { wake, receiveLegacy as receive, type Store } from '../../src/agent-core/durable'
import { matterId, type Query } from '../../src/agent-core/evidence'
import { observe, type Lookup } from '../../src/agent-core/inquiry'
import { remainingWork } from '../../src/agent-core/availability'
import { inboxStatus } from '../../src/agent-core/handoff'
import { advance } from './conditions'
import { memory, monday } from './direct'
import { at } from './week'
import { blank, task, assessment, coverage, feed, response, sample } from './evidence'

const owner = 'student'
async function setup() {
  const store = memory(blank())
  await feed(store, coverage)
  await feed(store, assessment)
  expect(await store.due(monday)).toEqual([])
  await feed(store, task)
  return store
}
const run = (store: Store, lookup: Lookup, now = monday) =>
  wake(store, owner, now, undefined, () => now, lookup)
const load = async (store: Store) => (await store.load(owner)).book

it.each(['只列关门', '同时关闭', '重新开放'])(
  '提前提醒保留实际限制和平台变化 · %s',
  async (scene) => {
    const s = memory(blank())
    await feed(s, { ...coverage, read: null, reminder: { original: '提前一小时提醒', lead: 60 } })
    await feed(s, task)
    if (scene === '重新开放') await feed(s, { ...sample, submitted: true })
    const lock = monday + 30
    await feed(
      s,
      {
        ...sample,
        revision: 2,
        due: scene === '只列关门' ? null : lock,
        lock,
        checked: monday + 1,
      },
      monday + 1,
    )
    const text = await wake(s, owner, monday + 1)
    expect(text).toContain('2026-12-14 15:01 查阅 eLearning 时，提交状态为「未提交」')
    if (scene === '只列关门')
      expect(text).toContain('提交入口于 2026-12-14 15:30 关闭。未列应交时间')
    else expect(text).toContain('应交时间为 2026-12-14 15:30，入口同时关闭')
    expect(text?.includes('此前平台曾显示已提交')).toBe(scene === '重新开放')
  },
)

it('最后一次催交落库后重启，待处理为空仍可核对时限，改期后不展示旧催交正文', async () => {
  const s = memory(blank())
  await feed(s, { ...coverage, read: null, reminder: { original: '提前一小时提醒', lead: 60 } })
  await feed(s, task)
  await feed(s, sample)
  const time = sample.due - 60
  expect(await wake(s, owner, time)).toContain('查阅 eLearning 时')
  const store = memory(JSON.parse(JSON.stringify(await load(s))))
  const before = await store.load(owner)
  const status = await inboxStatus(store, owner, time + 1)
  expect(status.summary.count).toBe(0)
  expect(status.submissions).toMatchObject([
    {
      platform: '未提交',
      due: sample.due,
      expired: false,
      lastAlertRecordedAt: time,
      evidence: { checked: monday, lock: sample.lock },
    },
  ])
  expect(await store.load(owner)).toEqual(before)
  expect(await wake(store, owner, time + 1)).toBeUndefined()
  const updated = { ...sample, revision: 2, checked: time + 2, due: time + 100, lock: time + 40 }
  await feed(store, updated, time + 2)
  const rows = (await inboxStatus(store, owner, time + 3)).submissions
  expect(rows).toMatchObject([
    {
      platform: '未提交',
      due: time + 40,
      deadline: '入口关闭',
      lastAlertRecordedAt: time,
      evidence: { checked: time + 2, due: time + 100 },
    },
  ])
  expect(JSON.stringify(rows)).not.toContain('查阅 eLearning 时')
  expect((await inboxStatus(store, owner, time + 40)).submissions[0]!.expired).toBe(true)
})

it('本人说交了、平台仍显示未交、平台确认和查新失败分别展示，查阅本身不触发查新', async () => {
  const s = await setup()
  const rows = async (t: number) => (await inboxStatus(s, owner, t)).submissions
  expect(await rows(monday)).toMatchObject([
    { platform: '未核实', due: null, evidence: { assessment: assessment.at } },
  ])
  await feed(s, sample)
  await receive(
    s,
    { owner, id: 'submitted', focus: matterId(task), text: '交了' },
    monday + 1,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status: 'submitted' },
    }),
  )
  expect(await rows(monday + 1)).toMatchObject([
    { reported: { status: 'submitted' }, platform: '未提交', mismatch: false },
  ])
  await feed(s, { ...sample, revision: 2, checked: monday + 2 }, monday + 2)
  expect(await rows(monday + 2)).toMatchObject([{ mismatch: true }])
  await feed(s, { ...sample, revision: 3, checked: monday + 3, submitted: true }, monday + 3)
  expect(await rows(monday + 3)).toMatchObject([{ platform: '已提交', mismatch: false }])
  await feed(s, { ...task, revision: 4 }, monday + 4)
  expect(await rows(monday + 4)).toMatchObject([
    { platform: '未核实', evidence: { checked: monday + 3, unavailable: true } },
  ])
  expect((await load(s)).school!.attempts).toEqual([])
})

it('查证落账后、读取前撤权，既不请求也不追发。普通来源不能给自己授权', async () => {
  const store = await setup()
  const lookup = vi.fn(async (q: Query) => response(q))
  const interrupted: Store = {
    ...store,
    save: async (...args) => {
      const saved = await store.save(...args)
      if (saved && args[2].school?.attempts.some((a) => !a.result))
        await feed(store, { ...coverage, revision: 2, warn: null, read: null })
      return saved
    },
  }
  expect(await run(interrupted, lookup)).toBeUndefined()
  expect(lookup).not.toHaveBeenCalled()
  expect((await load(store)).school!.attempts).toMatchObject([{ result: 'superseded' }])
  await expect(observe(store, owner, monday, { owner, event: coverage as never })).rejects.toThrow()
})

it('两门课各自决定能否查证，关闭主动联系仍可读取已授权的一门', async () => {
  const data = blank()
  data.prefs.allowed = false
  const store = memory(data)
  await feed(store, coverage)
  await feed(store, { ...task, courseId: 'other', exam: undefined })
  await feed(store, task)
  const lookup = vi.fn(async (q: Query) => response(q))
  expect(await run(store, lookup)).toBeUndefined()
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(lookup.mock.calls[0]![0].courseId).toBe(task.courseId)
  expect(await store.due(monday + 10)).toEqual([])
})

it('按本人约定稍后再谈，只有新的提交限制早于跟进才提前联系', async () => {
  const store = await setup()
  const row = await store.load(owner)
  row.book.facts.followUps.push({ id: 'friday', matterId: matterId(task), at: at(3, 18) })
  await store.save(owner, row.revision, row.book)
  expect(await run(store, async (q) => response(q))).toBeUndefined()
  await feed(store, { ...sample, due: at(2, 18), revision: 2 })
  expect(await wake(store, owner, monday)).toContain('12-15 18:00')
})

it('没有改期、没有考核冲突、用时未知，仍在约好的时间醒来。自报已交后不再催', async () => {
  for (const reported of [false, true]) {
    const store = memory(blank())
    await feed(store, { ...coverage, reminder: { original: '提前两小时提醒我提交', lead: 120 } })
    await feed(store, task)
    await feed(store, { ...sample, due: at(3, 18) })
    if (reported)
      await receive(
        store,
        { owner, id: 'report', focus: matterId(task), text: '我刚交了' },
        monday,
        async () => ({
          date: false,
          scope: 'current',
          follow: { kind: 'report', status: 'submitted' },
        }),
      )
    const messages = await advance(store, owner, monday, at(4, 18))
    expect(messages.map(([at]) => at)).toEqual(reported ? [] : [at(3, 16)])
    if (!reported) expect(messages[0]![1]).toContain('查阅 eLearning 时')
    expect((await load(store)).school!.attempts).toHaveLength(0)
  }
})

it('现在指出日期差异，失去提交机会之前还有一次独立提醒。到点复核时没有重复解释', async () => {
  const store = await setup()
  await feed(store, {
    ...coverage,
    revision: 2,
    reminder: { original: '提前一小时提醒', lead: 60 },
  })
  const start = monday + 90
  expect(await run(store, async (q) => response(q, monday, start))).toContain('两个日期不同')
  expect(await store.due(start - 61)).toEqual([])
  expect(await store.due(start - 60)).toEqual([owner])
  const message = await wake(store, owner, start - 60)
  expect(message).toContain('查阅 eLearning 时')
  expect(message).not.toContain('两个日期不同')
  expect(await store.due(start)).toEqual([])
})

it('没有适配器不能扣费。读取许可过期、查询返回过迟也不能放行', async () => {
  const store = await setup()
  await expect(wake(store, owner, monday)).rejects.toThrow('未配置')
  expect((await load(store)).school!.attempts).toHaveLength(0)
  await feed(store, { ...coverage, revision: 2, read: { ...coverage.read, until: monday + 1 } })
  expect(
    await wake(
      store,
      owner,
      monday,
      undefined,
      () => monday + 1,
      async (q) => response(q),
    ),
  ).toContain('未能核实')
  expect((await load(store)).school!.samples).toEqual([])
  const other = await setup()
  const lookup = vi.fn(async (q: Query) => response(q))
  await run(other, lookup, coverage.read.until)
  expect(lookup).not.toHaveBeenCalled()
  expect(await other.due(coverage.read.until + 1)).toEqual([])
})

it('同一项的排期冲突和查证结论一次给出，只列一次日期。改期指出原时间', async () => {
  const store = await setup()
  const data = await store.load(owner)
  data.book.facts.startWarning = {
    original: '排不下就说',
    timeZone: data.book.prefs.timeZone,
    onConflict: true,
  }
  data.book.facts.matters[0]!.remaining = [{ id: 'write', minutes: 180 }]
  await store.save(owner, data.revision, data.book)
  const msg = await run(store, async (q) => response(q))
  expect(msg?.match(/应交时间为/g)).toHaveLength(1)
  expect(msg).toContain('180 分钟')
  expect(msg).toContain('两个日期不同')
  await feed(store, { ...sample, revision: 2, due: at(3, 17) })
  const changed = await wake(store, owner, monday)
  expect(changed).toContain('原定应交时间为 2026-12-17 18:00')
  expect(changed).toContain('应交时间为 2026-12-16 17:00')
})

it('本人消息理解中断，待判断期间不能开启查证。读取途中新消息到达则先让本人说完', async () => {
  const store = await setup()
  const lookup = vi.fn(async (q: Query) => response(q))
  const turn = { owner, id: 'what', focus: matterId(task), text: '只看记录，应交是什么时候？' }
  await expect(
    receive(store, turn, monday, async () => {
      throw new Error('模型中断')
    }),
  ).rejects.toThrow('模型中断')
  expect(await store.due(monday)).toEqual([])
  await run(store, lookup)
  expect(lookup).not.toHaveBeenCalled()
  const answer = async () => ({ date: true, scope: 'current', follow: { kind: 'none' } })
  expect((await receive(store, turn, monday, answer)).reply).toContain('没有查新')
  const next = { ...turn, id: 'again' }
  expect(
    await run(store, async (q) => {
      await receive(store, next, monday, async () => null)
      return response(q)
    }),
  ).toBeUndefined()
  const saved = await load(store)
  expect(saved.inbox).toHaveLength(1)
  expect(saved.state.contacts).toHaveLength(0)
  expect((await receive(store, next, monday, answer)).reply).toContain('12-17 18:00')
  expect(await wake(store, owner, monday)).toContain('两个日期不同')
})

it.each([
  [at(4, 18), at(6, 18), at(4, 18), '12-17 18:00'],
  [at(6, 18), at(7, 18), at(6, 18), '12-19 18:00'],
  [at(6, 18), at(4, 18), at(4, 18), '12-19 18:00'],
] as const)(
  '无需先开口。考核固定周五，应交 %i，入口 %i，按证据联系一次',
  async (due, lock, limit, date) => {
    const store = await setup()
    const lookup = vi.fn(async (q: Query) => response(q, monday, due, lock))
    expect(await store.due(monday)).toEqual([owner])
    const messages = await Promise.all([run(store, lookup), run(store, lookup)])
    expect(lookup.mock.calls).toEqual([
      [
        {
          owner,
          courseId: task.courseId,
          assignmentId: task.assignmentId,
          purpose: 'submission',
          revision: 1,
        },
      ],
    ])
    expect(messages.filter(Boolean)).toHaveLength(1)
    const text = messages.find(Boolean)!
    expect(text).toContain('应交时间为 2026-' + date)
    expect(text).toContain('教务考核时间为 2026-12-18 18:00')
    expect(text).toContain('按时提交要看应交时间')
    expect(text.includes('更早关闭')).toBe(lock < due)
    expect((await load(store)).facts.matters).toMatchObject([
      { due: limit, submission: { due, lock } },
    ])
    expect(await feed(store, task)).toBe(false)
    await feed(store, { ...task, revision: 2 }, monday + 1)
    expect(
      await run(store, async (q) => response(q, monday + 1, due, lock), monday + 1),
    ).toBeUndefined()
    expect(await store.due(at(4, 12))).toEqual([])
  },
)

it('先收到查证结果，不因同名、其他学期或其他班的考核错配。后来补齐依据无需再读', async () => {
  const store = memory(blank())
  const lookup = vi.fn(async (q: Query) => response(q))
  for (const row of [
    sample,
    coverage,
    { ...assessment, exam: { ...task.exam, term: '2025秋' } },
    { ...assessment, exam: { ...task.exam, section: 'LT101.02' } },
    task,
    { ...task, courseId: '413', course: '近代文学', exam: undefined },
  ])
    await feed(store, row)
  expect(await run(store, lookup)).toBeUndefined()
  const book = await load(store)
  expect(book.facts.matters.map((m) => [m.title, m.due, m.submission?.assessment])).toEqual([
    ['学术写作 · 期末论文', sample.due, null],
    ['近代文学 · 期末论文', null, null],
  ])
  await feed(store, assessment)
  expect(await run(store, lookup)).toContain('考核时间')
  expect(lookup).not.toHaveBeenCalled()
  await expect(feed(store, { ...task, courseId: '413', revision: 2 })).rejects.toThrow('歧义')
})

it('读取和联系相互独立。不能用公开授权或考核时间填缺口，只问一件事', async () => {
  const store = memory(blank())
  const lookup = vi.fn(async (q: Query) => response(q))
  await feed(store, task)
  await feed(store, assessment)
  expect(await store.due(monday)).toEqual([])
  await feed(store, { ...coverage, read: null })
  const msg = await run(store, lookup)
  expect(msg?.match(/？/g)).toHaveLength(1)
  expect(msg).toContain('未能核实')
  expect((await load(store)).facts.matters[0]!.due).toBeNull()
  expect(lookup).not.toHaveBeenCalled()
  await feed(store, { ...coverage, warn: null, revision: 2 })
  expect(await run(store, lookup)).toBeUndefined()
  expect(lookup).toHaveBeenCalledTimes(1)
  expect((await load(store)).school!.attempts[0]!.result).toBe('verified')
})

it('最新版本只有入口时间，不拿它充当应交，不重试没有答案的问题', async () => {
  const store = await setup()
  const msg = await run(store, async (q) => response(q, monday, null))
  expect(msg).toContain('未列应交时间')
  expect(msg).toContain('另有应交时间吗')
  expect(await store.due(at(2, 9))).toEqual([])
})

it('第一次故障保留基线，旧版本不会补成功。换版可再查，预算耗尽后不再读取', async () => {
  const store = await setup()
  await feed(store, sample)
  await wake(store, owner, monday)
  const fail = vi.fn(async () => {
    throw new Error('私密响应')
  })
  await feed(store, { ...task, revision: 2 }, monday + 1)
  const text = await run(store, fail, monday + 1)
  expect(text).toContain('暂时无法查新')
  expect(text).toContain('12-14 15:00')
  expect(await run(store, fail, monday + 2)).toBeUndefined()
  expect(fail).toHaveBeenCalledTimes(1)
  await feed(store, { ...task, revision: 3 }, monday + 3)
  await run(store, async (q) => response({ ...q, revision: 2 }, monday + 3), monday + 3)
  const before = await load(store)
  expect(before.school!.samples[0]).toMatchObject(sample)
  expect(before.school!.attempts.map((a) => a.result)).toEqual(['unavailable', 'unavailable'])
  expect(JSON.stringify(before)).not.toContain('私密响应')
  await feed(store, { ...task, revision: 4 }, monday + 4)
  expect(await run(store, async (q) => response(q, monday + 4, at(3, 18)), monday + 4)).toContain(
    '12-16 18:00',
  )
  await feed(store, { ...task, revision: 5 }, monday + 5)
  expect(await run(store, fail, monday + 5)).toContain('暂时无法查新')
  expect(fail).toHaveBeenCalledTimes(1)
  expect((await load(store)).school!.samples[0]!.revision).toBe(4)
})

it.each(['课程', '提交记录'])(
  '平台答复外层标识正确，正文却属于别的%s，不能据此认定已交',
  async (kind) => {
    const store = await setup()
    await feed(store, sample)
    await feed(store, { ...task, revision: 2 }, monday + 1)
    await run(
      store,
      async (q) => {
        const result = response(q, monday + 1)
        result.data.submission.workflow_state = 'submitted'
        if (kind === '课程') Object.assign(result.data, { course_id: 413 })
        else Object.assign(result.data.submission, { assignment_id: 345 })
        return result
      },
      monday + 1,
    )
    const book = await load(store)
    expect(book.school!.samples).toEqual([sample])
    expect(book.school!.attempts.at(-1)?.result).toBe('unavailable')
  },
)

it.each(['账号', '课程', '作业', '过晚', '未知状态', '缺失字段'] as const)(
  '拒绝无效读取结果 %s',
  async (kind) => {
    const store = await setup()
    const text = await run(store, async (q) => {
      const result = response(q)
      if (kind === '账号') result.owner = 'other'
      if (kind === '课程') result.courseId = 'other'
      if (kind === '作业') result.data.id = 'other'
      if (kind === '过晚') result.checked++
      if (kind === '未知状态') result.data.submission.workflow_state = 'unknown'
      if (kind === '缺失字段') Reflect.deleteProperty(result.data, 'due_at')
      return result
    })
    expect(text).toContain('未能核实')
    expect((await load(store)).school!.samples).toEqual([])
    await expect(observe(store, owner, monday, { owner: 'other', event: task })).rejects.toThrow(
      '账号',
    )
  },
)

it('查证中途撤权，迟到结果不得改变基线或联系。不能复活旧授权', async () => {
  const store = await setup()
  const msg = await run(store, async (q) => {
    await feed(store, { ...coverage, revision: 2, warn: null, read: null })
    return response(q)
  })
  expect(msg).toBeUndefined()
  const data = await load(store)
  expect(data.school!.attempts).toMatchObject([{ result: 'superseded' }])
  expect(data.school!.samples).toEqual([])
  await expect(feed(store, { ...coverage, revision: 3 })).rejects.toThrow('授权')
})

it('另一条推送先证实已交，旧查证返回未交也不能覆盖。之后真的重新开放，旧自报不再抵扣', async () => {
  const store = await setup()
  const focus = matterId(task)
  const { book, revision } = await store.load(owner)
  book.facts.matters[0]!.remaining = [{ id: 'upload', minutes: 15, stage: 'submission' }]
  await store.save(owner, revision, book)
  const receipt = await receive(
    store,
    { owner, id: 'self', text: '刚交了。', focus },
    monday,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status: 'submitted' },
    }),
  )
  expect(receipt.outcome.kind).toBe('report')
  const msg = await run(store, async (q) => {
    await feed(store, { ...sample, revision: 2, submitted: true })
    return response(q)
  })
  expect(msg).toBeUndefined()
  expect((await load(store)).facts.matters[0]!.done).toBe(true)
  await feed(store, { ...sample, revision: 3, checked: monday + 1 }, monday + 1)
  expect(await wake(store, owner, monday + 1)).toContain('核对是否需要重交')
  const reopened = await load(store)
  expect(reopened.receipts[0]!.turn.id).toBe('self')
  expect(remainingWork(reopened.facts, reopened.facts.matters[0]!)).toHaveLength(1)
  expect(await feed(store, { ...sample, revision: 2, submitted: true }, monday + 2)).toBe(false)
})

it('查证写下尝试后进程中断，恢复只报告缺口，不再发起同一次读取', async () => {
  const store = await setup()
  const lookup = vi.fn(async (q: Query) => response(q))
  const broken: Store = {
    ...store,
    save: async (...args) => {
      const saved = await store.save(...args)
      if (saved) throw new Error('中断')
      return saved
    },
  }
  await expect(run(broken, lookup)).rejects.toThrow('中断')
  expect(await store.due(monday + 4)).toEqual([])
  expect(await run(store, lookup, monday + 5)).toContain('未能核实')
  expect((await load(store)).school!.attempts).toMatchObject([{ result: 'interrupted' }])
  expect(lookup).not.toHaveBeenCalled()
})

it('先兑现此刻的询问，查证另行唤醒。安静时仍能查，但不提前打扰', async () => {
  const store = await setup()
  const data = await store.load(owner)
  data.book.facts.checkIns = [
    {
      id: 'ask',
      matterId: matterId(task),
      original: '问我一次',
      topic: 'progress',
      stop: 'none',
      start: monday,
      end: monday + 2,
    },
  ]
  await store.save(owner, data.revision, data.book)
  const lookup = vi.fn(async (q: Query) => response(q))
  expect(await run(store, lookup)).toContain('进展')
  expect(lookup).not.toHaveBeenCalled()
  expect(await store.due(monday)).toEqual([owner])
  const quiet = await store.load(owner)
  quiet.book.facts.quietUntil = monday + 15
  quiet.book.facts.version++
  await store.save(owner, quiet.revision, quiet.book)
  expect(await run(store, lookup)).toBeUndefined()
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(await store.due(monday + 14)).toEqual([])
  expect(await run(store, lookup, monday + 15)).toContain('按时提交')
})
