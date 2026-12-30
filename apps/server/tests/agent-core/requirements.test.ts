import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, wake } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { advance } from './conditions'
import { monday, memory } from './direct'
import { at } from './week'
import { feed, sample } from './evidence'
import {
  setup,
  first,
  updated,
  correction,
  owner,
  risk,
  judgment,
  listening,
  prepare,
  literature,
  writing,
  reply,
} from './attribution'

const none = async () => {
  throw Error('不应调用模型')
}
const read = async (store: ReturnType<typeof memory>) => (await store.load(owner)).book
const original = async () => judgment(risk)
async function confirmed() {
  const store = memory(listening())
  await prepare(store)
  await feed(store, first)
  await wake(store, owner, monday, original)
  const result = await receive(
    store,
    { owner, id: 'choice', text: '第二门', conversation: 'main' },
    monday + 1,
    none,
  )
  expect(result.outcome).toMatchObject({ kind: 'attribute', selected: matterId(literature) })
  return store
}

it('两个时限分别约束两个班，补全的候选全名只能还原为上文真实出现的唯一简称', async () => {
  const before = '隔壁班今晚七点交论文。'
  const quote = '我们学术写作这边是今晚八点半前上传。'
  const other = {
    ...risk,
    title: '论文',
    who: '隔壁班',
    audience: 'others',
    time: '今晚七点',
    quote: before,
  }
  const active = {
    ...risk,
    audience: 'here',
    who: '我们学术写作这边',
    course: '学术写作',
    time: '今晚八点半',
    quote,
  }
  const store = await setup(before + quote)
  const message = await wake(store, owner, monday, async () => judgment(other, active))
  expect(message).toContain('20:30')
  expect(message).not.toContain('七点')
  expect((await read(store)).facts.signals?.map((s) => s.finding)).toMatchObject([
    { kind: 'other', who: '隔壁班', until: at(1, 19) },
    { kind: 'risk', title: '论文', until: at(1, 20, 30), suggested: matterId(writing) },
  ])
  const later = await advance(store, owner, monday + 1, at(1, 23), none)
  expect(later).toEqual([[at(1, 19, 30), expect.stringContaining('学术写作')]])
  const ambiguous = await setup(before + quote)
  await feed(ambiguous, { ...writing, title: '期中论文', assignmentId: '345' })
  expect(await wake(ambiguous, owner, monday, async () => judgment(other, active))).toBeUndefined()
})

it('同一通知分两项，首条合并，撤销其中一项不影响另一项。重复提议不重复提醒', async () => {
  const a = '学术写作的期末论文今晚 21:00 交。'
  const b = '近代文学的期末论文今晚 22:00 收。'
  const store = await setup(a + b)
  const one = { ...risk, course: '学术写作', quote: a }
  const two = { ...risk, course: '近代文学', quote: b, time: '今晚 22:00' }
  const ask = vi.fn(async () => judgment(one, two, one))
  const result = await wake(store, owner, monday, ask)
  expect(result).toMatch(/学术写作[\s\S]*近代文学/)
  const contacts = (await read(store)).state.contacts
  expect(contacts).toHaveLength(2)
  expect(contacts[0]!.signal!.key).not.toBe(contacts[1]!.signal!.key)
  await receive(store, reply(contacts[0]!.signal!.key, '这条不用'), monday + 1, async () => ({
    kind: 'withdraw',
  }))
  await feed(store, { ...sample, revision: 2 }, monday + 2)
  expect(await advance(store, owner, monday + 2, at(1, 23), none)).toEqual([
    [at(1, 21), expect.stringContaining('近代文学')],
  ])
  expect(ask).toHaveBeenCalledTimes(1)
})

it('课程名不能从旁边的提问借来，编造适用范围和未核实时间都不能生效', async () => {
  const quote = '期末论文今晚 21:00 交。'
  for (const entry of [{ course: '学术写作' }, { who: '全体学生' }, { time: '今晚 22:00' }]) {
    const store = await setup(quote + '学术写作的答疑呢？')
    expect(
      await wake(store, owner, monday, async () => judgment({ ...risk, quote, ...entry })),
    ).toBeUndefined()
    expect((await read(store)).facts.signals![0]!.finding?.kind).toBe('invalid')
  }
})

it('本人确认课程后原发布者另发更正。识别同一时间、同一作业，保留选择并停掉旧提醒', async () => {
  const store = await confirmed()
  const key = (await read(store)).state.contacts[0]!.signal!.key
  await feed(store, updated, monday + 30)
  const message = await wake(store, owner, monday + 30, async () => correction)
  expect(message).toContain('近代文学')
  expect(message).toContain('更正')
  expect(message).toContain('22:00')
  await expect(receive(store, reply(key, '学术写作'), monday + 31, none)).rejects.toThrow(
    '来源消息',
  )
  await feed(store, { ...first, id: 'forward', publishedAt: monday + 35 }, monday + 35)
  await feed(store, { ...updated, id: 'duplicate', publishedAt: monday + 36 }, monday + 36)
  const later = await advance(store, owner, monday + 36, at(1, 23), none)
  expect(later).toEqual([[at(1, 21), expect.stringContaining('近代文学')]])
  const book = await read(store)
  expect(book.school!.attempts).toEqual([])
  expect(book.facts.matters.every((m) => m.due === sample.due)).toBe(true)
})

it('同一分钟到期和更正并发，判断完成前不抢发旧催促，之后只发新版', async () => {
  const store = await confirmed()
  const now = at(1, 20)
  await feed(store, { ...updated, publishedAt: now }, now)
  const message = await wake(store, owner, now, async () => {
    expect(await wake(store, owner, now, none)).toBeUndefined()
    return correction
  })
  expect(message).toContain('更正')
  expect(message).not.toContain('快到')
  expect((await read(store)).state.contacts).toHaveLength(2)
  expect(await advance(store, owner, now + 1, at(1, 23), none)).toEqual([
    [at(1, 21), expect.stringContaining('近代文学')],
  ])
})

it('更正判断中断，保留旧依据，只暂缓同一来源可能受影响的提醒，五分钟后恢复', async () => {
  const store = await confirmed()
  const now = at(1, 20)
  await feed(store, { ...updated, publishedAt: now }, now)
  await expect(wake(store, owner, now, none)).rejects.toThrow('不应调用模型')
  const later = await advance(store, owner, now, at(1, 23), none)
  expect(later).toEqual([[now + 5, expect.stringContaining('近代文学')]])
})

it.each(['author', 'course', 'ambiguous', 'unverified'])(
  '不能凭另一个人的更正或含混关系撤掉原有催促 %s',
  async (reason) => {
    const store = await confirmed()
    if (reason === 'ambiguous') {
      const text = '期末论文今晚 21:00 之前要交。'
      await feed(store, { ...first, id: 'another', text, publishedAt: monday + 10 }, monday + 10)
      await wake(store, owner, monday + 10, async () => judgment({ ...risk, quote: text }))
    }
    const course = reason === 'course' ? '学术写作' : null
    const text = (course ?? '') + updated.text
    await feed(
      store,
      { ...updated, text, author: reason === 'author' ? '群成员' : first.author },
      monday + 30,
    )
    await wake(store, owner, monday + 30, async () =>
      judgment(
        ...correction.claims.map((c) => ({
          ...c,
          course,
          quote: text,
          ...(reason === 'unverified' ? { who: '原发件人' } : {}),
        })),
      ),
    )
    expect((await read(store)).facts.signals?.some((s) => s.correction)).toBe(false)
    expect(await wake(store, owner, at(1, 20), none)).toContain('近代文学')
  },
)

it('同一发布者跨日重发相同原文，相对时间重新计算', async () => {
  const store = await confirmed()
  const next = at(2, 15)
  await feed(store, { ...first, id: 'new', publishedAt: next }, next)
  expect(await wake(store, owner, next, original)).toContain('12-15 21:00')
})

it('更正先到，旧通知迟到。补齐后不能复活旧时限', async () => {
  const store = memory(listening())
  await prepare(store)
  await feed(store, updated, monday + 30)
  await wake(store, owner, monday + 30, async () => correction)
  await feed(store, first, monday + 40)
  expect(await wake(store, owner, monday + 40, original)).toBeUndefined()
  expect((await read(store)).state.contacts).toHaveLength(1)
})

it('一条通知问了两个问题，新增同名事项时保留已答项，作废另一项的旧序号', async () => {
  const b = '期末论文今晚 22:00 也要交。'
  const store = await setup(first.text + b)
  await wake(store, owner, monday, async () =>
    judgment(risk, { ...risk, quote: b, time: '今晚 22:00' }),
  )
  const [a, other] = (await read(store)).state.contacts
  await receive(store, reply(a!.signal!.key, '第二门'), monday + 1, none)
  await feed(store, { ...writing, courseId: '101', course: '摄影' }, monday + 2)
  await expect(
    receive(store, reply(other!.signal!.key, '第二门', 'late'), monday + 2, none),
  ).rejects.toThrow('来源消息')
  expect(await wake(store, owner, monday + 2, none)).toContain('摄影')
  expect(await wake(store, owner, at(1, 20), none)).toContain('近代文学')
})

it('已经提过的旧时限改到与平台一致，只澄清一次，不再单独催', async () => {
  const store = await confirmed()
  await feed(
    store,
    { ...sample, courseId: literature.courseId, due: at(1, 22), revision: 2 },
    monday + 5,
  )
  await feed(store, updated, monday + 30)
  expect(await wake(store, owner, monday + 30, async () => correction)).toContain('与这条消息一致')
  expect(await advance(store, owner, monday + 31, at(1, 23), none)).toEqual([])
})

it('本人已经撤销的关联不因后续明确改期而再次打扰', async () => {
  const store = await confirmed()
  const key = (await read(store)).state.contacts[0]!.signal!.key
  await receive(store, reply(key, '和我无关'), monday + 2, async () => ({ kind: 'withdraw' }))
  await feed(store, updated, monday + 30)
  expect(await wake(store, owner, monday + 30, async () => correction)).toBeUndefined()
  expect(await advance(store, owner, monday + 31, at(1, 23), none)).toEqual([])
})

it('称呼带完整课名时按原文拆分。坏项和冲突字段不能吞掉相邻的两条要求', async () => {
  const a = '学术写作论文今晚七点截止'
  const b = '近代文学的论文今晚十点前上传'
  const store = await setup(a + '，' + b + '。')
  const one = { ...risk, title: '学术写作论文', time: '今晚七点', quote: a }
  const two = { ...risk, title: '近代文学的论文', time: '今晚十点', quote: b }
  await wake(store, owner, monday, async () =>
    judgment(one, { ...risk, grant: 'read' }, { ...one, course: '近代文学' }, two),
  )
  expect((await read(store)).facts.signals?.map((s) => s.finding)).toMatchObject([
    { kind: 'risk', suggested: matterId(writing) },
    { kind: 'invalid' },
    { kind: 'invalid' },
    { kind: 'risk', suggested: matterId(literature) },
  ])
  expect(await advance(store, owner, monday + 1, at(1, 23), none)).toEqual([
    [at(1, 18), expect.stringContaining('学术写作')],
    [at(1, 21), expect.stringContaining('近代文学')],
  ])
})

it('同人重申相同时限不重新问课，也不把先前的选择抄给新消息', async () => {
  const store = await confirmed()
  const text = '论文今晚九点照交'
  await feed(store, { ...updated, text }, monday + 30)
  expect(
    await wake(store, owner, monday + 30, async () =>
      judgment({ ...risk, title: '论文', time: '今晚九点', quote: text }),
    ),
  ).toBeUndefined()
  expect((await read(store)).facts.signals?.at(-1)?.choice).toBeUndefined()
  expect(await advance(store, owner, monday + 31, at(1, 23), none)).toEqual([
    [at(1, 20), expect.stringContaining('近代文学')],
  ])
})

it('更正提到的旧时刻不在引文中时不能停旧提醒', async () => {
  const store = await confirmed()
  const quote = '期末论文今晚 22:00 交。'
  await feed(store, { ...updated, text: '今晚 21:00 是答疑。' + quote }, monday + 30)
  await wake(store, owner, monday + 30, async () => judgment({ ...correction.claims[0], quote }))
  expect(await wake(store, owner, at(1, 20), none)).toContain('近代文学')
})

it('同一旧时刻有两种不同更正，不按到达顺序撤掉原提醒', async () => {
  const store = await confirmed()
  await feed(store, updated, monday + 30)
  await wake(store, owner, monday + 30, async () => correction)
  const text = updated.text.replace('22:00', '23:00')
  await feed(store, { ...updated, id: 'conflict', text, publishedAt: monday + 31 }, monday + 31)
  await wake(store, owner, monday + 31, async () =>
    judgment({ ...correction.claims[0], time: '今晚 23:00', quote: text }),
  )
  expect((await read(store)).facts.signals?.some((s) => s.correction)).toBe(false)
  expect(await wake(store, owner, at(1, 20), none)).toContain('近代文学')
})

it('两次连续改期继承最初确认，只有最终时间仍会唤醒', async () => {
  const store = await confirmed()
  await feed(store, updated, monday + 30)
  await wake(store, owner, monday + 30, async () => correction)
  const text = '期末论文从今晚 22:00 改到今晚 23:00。'
  await feed(store, { ...updated, id: 'final', text, publishedAt: monday + 31 }, monday + 31)
  const msg = await wake(store, owner, monday + 31, async () =>
    judgment({ ...risk, from: '今晚 22:00', time: '今晚 23:00', quote: text }),
  )
  expect(msg).toContain('近代文学')
  expect(await advance(store, owner, monday + 32, at(1, 23, 59), none)).toEqual([
    [at(1, 22), expect.stringContaining('近代文学')],
  ])
})
