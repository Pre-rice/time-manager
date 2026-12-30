import { expect, it, vi } from 'vitest'
import { invitationCondition } from '../../src/agent-core/commitments'
import { discuss, answerDiscussion } from '../../src/agent-core/discussion'
import { receiveLegacy as receive, resume, wake, type Store } from '../../src/agent-core/durable'
import {
  editInitiative,
  reviewInitiative,
  reviewInvitationContact,
} from '../../src/agent-core/timingReview'
import { advance, choose, combined, conditions, late, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import { arrange, night, warning } from './night'
import { paper } from './priorities'
import { at } from './week'

const owner = 'first'
const deadline = '这次毕业短片等期末论文截止后再说。'
const timing = (event: string, range = 'once', rangeQuote: string | null = null) => ({
  kind: 'timing',
  range,
  rangeQuote,
  event,
})
const finished = { kind: 'report', status: 'finished' }
const submitted = { kind: 'report', status: 'submitted' }
const interpret = (follow: unknown) => ({ date: false, scope: 'current', follow })
function say(store: Store, text: string, follow: unknown, now = monday + 1, focus?: string) {
  return receive(
    store,
    { owner, conversation: 'main', id: String(now), text, ...(focus && { focus }) },
    now,
    async () => interpret(follow),
  )
}

it.each([1, 2, 8])('%i 个执行者同时看到毕业短片的空档，只有一个发起判断', async (count) => {
  const store = memory(await project())
  await advance(store, owner, monday, evening - 1)
  const ask = vi.fn(choose)
  const results = await Promise.all(
    Array.from({ length: count }, () => wake(store, owner, evening, ask)),
  )
  expect(ask).toHaveBeenCalledTimes(1)
  expect(results.filter(Boolean)).toEqual([expect.stringContaining('毕业短片')])
  expect((await store.load(owner)).book.state.contacts).toHaveLength(1)
})

it.each(['暂缓', '离线', '无效'])(
  '邀请%s后，重启和定期回顾不重问，下一个空档仍可联系',
  async (mode) => {
    const data = await project()
    data.facts.cadence = 5
    data.state.next = evening
    const store = memory(data)
    const ask = vi.fn(async () => {
      if (mode === '离线') throw Error('离线')
      return mode === '暂缓' ? { picks: [], reason: '留到下一段' } : {}
    })
    const first = wake(store, owner, evening, ask)
    if (mode === '离线') await expect(first).rejects.toThrow('离线')
    else expect(await first).toBeUndefined()
    const { book } = await store.load(owner)
    book.facts.version++
    const restarted = memory(book)
    const later = vi.fn(choose)
    expect(await advance(restarted, owner, evening + 1, evening + 10, later)).toEqual([])
    expect(later).not.toHaveBeenCalled()
    expect(await wake(restarted, owner, late, later)).toContain('毕业短片')
    expect(later).toHaveBeenCalledOnce()
    expect(ask).toHaveBeenCalledOnce()
  },
)

it.each(['偏好', '空档', '工作', '约定'])('同一空档内%s改变，可以重新判断邀请', async (change) => {
  const store = memory(await project())
  await advance(store, owner, monday, evening - 1)
  await wake(store, owner, evening, async () => ({ picks: [], reason: '先等等' }))
  const { book, revision } = await store.load(owner)
  const facts = book.facts
  if (change === '偏好') facts.wishes.push('今晚想继续剪片子')
  if (change === '空档') facts.windows[0]!.end += 10
  if (change === '工作') facts.matters[0]!.remaining = [{ id: 'edit', minutes: 5 }]
  if (change === '约定') facts.invitations![0]!.id = 'another'
  facts.version++
  await store.save(owner, revision, book)
  expect(await wake(store, owner, evening + 1, choose)).toContain('毕业短片')
})

it('同一空档里刚提醒过的论文到期、本人补报进度，分别重新考虑，期间不反复问', async () => {
  const data = await project()
  const report = data.facts.matters[0]!
  const due = evening + 4
  report.due = due
  data.facts.cadence = 1
  data.state.contacts.push({
    at: evening - 60,
    startBy: evening - 10,
    text: '还有论文',
    subjects: [{ id: report.id, due }],
  })
  const store = memory(data)
  const seen: string[] = []
  const ask = async (_system: string, input: string) => {
    seen.push(JSON.parse(input).最近提醒过的到期事项[0]?.进度 ?? '未到期')
    return { picks: [], reason: '暂缓' }
  }
  await advance(store, owner, evening, due + 1, ask)
  const { book, revision } = await store.load(owner)
  book.facts.progress = [
    { matterId: report.id, turn: 'done', at: due + 2, status: 'submitted', blocks: [] },
  ]
  book.facts.version++
  await store.save(owner, revision, book)
  await advance(store, owner, due + 2, evening + 10, ask)
  expect(seen).toEqual(['未到期', '进度未知', expect.stringContaining('说已提交')])
})

it.each(['调用前', '调用后'])('领取空档后本人改口，%s收到的限制都能阻止旧邀请', async (when) => {
  const store = memory(await project())
  await advance(store, owner, monday, evening - 1)
  const change = () => say(store, deadline, timing('deadline'), evening)
  const ask = vi.fn(async () => {
    if (when === '调用后') await change()
    return choose()
  })
  const result = await wake(
    {
      ...store,
      async save(...args) {
        const saved = await store.save(...args)
        if (saved && when === '调用前') await change()
        return saved
      },
    },
    owner,
    evening,
    ask,
  )
  expect(ask).toHaveBeenCalledTimes(Number(when === '调用后'))
  expect(result).toBeUndefined()
  expect((await store.load(owner)).book.state.contacts).toEqual([])
  expect((await advance(store, owner, evening, late)).map(([t]) => t)).toEqual([late])
})

it('能确认等哪件事时先保留条件。缺应交时间、只有入口关闭或旧缓存都不能放行', async () => {
  for (const course of [
    paper({ due: null, lock: evening - 10 }),
    paper({ due: evening - 10, unavailable: true }),
  ]) {
    const data = await project()
    data.facts.matters[0] = { ...course, remaining: [] }
    const store = memory(data)
    const request = await say(store, deadline, timing('deadline'))
    expect(request.outcome.kind).toBe('timing')
    expect(request.reply).toContain('不能核实截止时间')
    await say(store, '我到家了。', { kind: 'none' }, monday + 2)
    const ask = vi.fn(choose)
    expect(await advance(store, owner, monday + 3, late, ask)).toEqual([])
    expect(ask).not.toHaveBeenCalled()
    const { book, revision } = await store.load(owner)
    book.facts.matters[0] = { ...paper({ due: tomorrow + 5 }), remaining: [] }
    book.facts.version++
    await store.save(owner, revision, book)
    expect((await advance(store, owner, late + 1, tomorrow + 20, ask)).map(([t]) => t)).toEqual([
      tomorrow + 5,
    ])
  }
})

it('条件不明不能靠闲聊放行或从首个空档绕过。只暂停明确涉及的邀请，到本地午夜恢复', async () => {
  const data = await project()
  const { facts } = data
  facts.matters.push({ id: 'other', title: '训练', due: null, done: false, remaining: null })
  facts.invitations!.push({
    ...facts.invitations![0]!,
    id: 'gym',
    matterId: 'other',
    step: '热身十分钟',
  })
  const store = memory(data)
  await say(store, '期末论文截止后第一个空档就叫我做毕业短片。', {
    ...timing('deadline'),
    firstQuote: '第一个空档',
  })
  const response = await say(
    store,
    '毕业短片还是等我忙完再喊我吧。',
    timing('reported'),
    evening - 3,
  )
  expect(response.reply).toContain('今天先不提「毕业短片」')
  await say(store, '我去吃个饭。', { kind: 'none' }, evening - 2)
  const sent = await advance(store, owner, evening - 1, tomorrow)
  expect(sent).toEqual([
    [evening, expect.stringContaining('训练')],
    [tomorrow, expect.stringContaining('毕业短片')],
  ])
})

it('无法缩小范围时只暂停收件时已有的候选。替换的邀请不沿用暂缓', async () => {
  const store = memory(await project())
  const response = await say(store, '先等我做完再来叫我。', timing('reported'), evening - 5)
  expect(response.outcome).toMatchObject({ kind: 'clarify', unresolved: true })
  await say(store, '刚回宿舍。', { kind: 'none' }, evening - 4)
  expect(await advance(store, owner, evening - 3, evening)).toEqual([])
  const { book, revision } = await store.load(owner)
  book.facts.invitations![0]!.id = 'new'
  book.facts.version++
  await store.save(owner, revision, book)
  expect(await wake(store, owner, evening + 1, choose)).toContain('毕业短片')
})

it('七段合成对话核对保存的原话、依赖事项及每一次实际联系，不把安静误算为理解', async () => {
  const answers = [
    timing('deadline'),
    finished,
    timing('reported'),
    finished,
    timing('platform'),
    submitted,
    timing('deadline', 'ongoing', '以后'),
    timing('pause', 'today', '今天'),
    timing('deadline'),
    timing('reported'),
    { kind: 'ask', topic: 'submitted', stop: 'none', timeQuote: '明晚' },
    submitted,
    { kind: 'retract', restore: true },
    { kind: 'none' },
  ]
  const results = vi.fn()
  await conditions(async (system, input) => {
    expect(system + input).not.toMatch(
      /\b(first|second)\b|wanted|expected|once\.deadline|report\.submitted/,
    )
    return interpret(answers.shift())
  }, results)
  expect(answers).toHaveLength(0)
  expect(results.mock.calls.map(([row]) => row)).toEqual(
    Array(7).fill(expect.objectContaining({ match: true })),
  )
  results.mockClear()
  await conditions(async () => interpret({ kind: 'none' }), results)
  expect(results.mock.calls.map(([row]) => row.match)).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
    true,
  ])
})

it('同一目标可以再约一次，只有长期条件跟随下一次邀请。原邀请不能被覆盖或再发', async () => {
  const store = memory(await project())
  await say(store, '以后毕业短片等我说期末论文写完。', timing('reported', 'ongoing', '以后'))
  await say(store, deadline, timing('deadline'), monday + 2)
  const { book: old } = await store.load(owner)
  const terms = {
    matterId: 'film',
    step: '剪辑第二段',
    minutes: 20,
    when: 'free' as const,
    timeZone: old.prefs.timeZone,
    until: at(4, 0),
  }
  expect(() => discuss(old.state, old.facts, monday + 3, terms)).toThrow('原邀请仍有效')
  expect((await advance(store, owner, monday + 3, late)).map(([t]) => t)).toEqual([late])
  const { book } = await store.load(owner)
  const proposal = discuss(book.state, book.facts, late + 1, terms)
  const next = proposal.discussion!.terms
  expect(next.original).toContain('以后毕业短片')
  expect(next.original).not.toContain(deadline)
  expect(next.id).not.toBe(book.state.contacts[0]!.invitation)
  book.facts = (
    await answerDiscussion(
      book.state,
      proposal,
      late + 2,
      { owner, id: 'again', text: '好', replyTo: next.id },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  const renewed = memory(book)
  expect(await advance(renewed, owner, late + 3)).toEqual([])
  await say(renewed, '期末论文写完了', finished, tomorrow + 1)
  expect(await wake(renewed, owner, tomorrow + 2, choose)).toContain('剪辑第二段')
  expect((await renewed.load(owner)).book.state.contacts.map((c) => c.invitation)).toEqual([
    book.state.contacts[0]!.invitation,
    next.id,
  ])
  await say(
    renewed,
    '以后毕业短片不再按刚才的偏好来。',
    timing('forget', 'ongoing', '以后'),
    tomorrow + 3,
  )
  expect((await renewed.load(owner)).book.facts.timings?.some((r) => r.range === 'ongoing')).toBe(
    false,
  )
})

it('时区当天结束后恢复长期约定，依赖事项改期后继续等到新截止', async () => {
  const store = memory(await project())
  await say(store, '以后毕业短片等期末论文截止。', timing('deadline', 'ongoing', '以后'))
  await say(store, '今天别提毕业短片。', timing('pause', 'today', '今天'), at(2, 16))
  const { book, revision } = await store.load(owner)
  expect(book.facts.timings?.at(-1)?.until).toBe(at(3, 0))
  book.facts.matters[0] = { ...paper({ due: tomorrow + 10 }), remaining: [] }
  book.facts.version++
  await store.save(owner, revision, book)
  expect((await advance(store, owner, evening, tomorrow + 15)).map(([t]) => t)).toEqual([
    tomorrow + 10,
  ])
})

it('平台已交必须有对应来源，手动完成、自报、未来、不可读和重新开放均不能冒充', async () => {
  const store = memory(await project())
  await say(store, '毕业短片等期末论文平台显示提交。', timing('platform'))
  await say(store, '期末论文交完了。', submitted, monday + 2)
  const {
    book: { facts },
  } = await store.load(owner)
  const ready = () => invitationCondition(facts, facts.invitations![0]!, evening)
  facts.matters[0]!.done = true
  expect(ready().ready).toBe(false)
  facts.matters[0] = paper({ completed: true })
  expect(ready().evidence).toContain('eLearning')
  const source = facts.matters[0].submission!
  source.unavailable = true
  expect(ready().ready).toBe(false)
  source.unavailable = false
  source.checked = evening + 1
  expect(ready().ready).toBe(false)
  facts.matters[0] = paper()
  expect(ready().ready).toBe(false)
})

it('不能用猜的范围、过往话题或任意依赖写入偏好，页面明确指向目标时可以点名依赖', async () => {
  const store = memory(await project())
  expect((await say(store, deadline, timing('deadline', 'ongoing', '以后'))).outcome.kind).toBe(
    'clarify',
  )
  expect(
    (await say(store, '等期末论文截止后再说', timing('deadline'), monday + 2, 'film')).outcome.kind,
  ).toBe('timing')
  expect(
    (await say(store, '毕业短片等我说做完再提', timing('reported'), at(2, 9))).outcome.kind,
  ).toBe('clarify')
  expect((await store.load(owner)).book.facts.timings).toMatchObject([
    { range: 'once', wait: { event: 'deadline', matterId: 'report' } },
  ])
})

it('理解双事项消息失败，仍要按时提醒第三件事，次日恢复不能套用昨天的暂停', async () => {
  const store = memory(await night(owner))
  const result = await say(store, '今天先别提校园声音档案，期末论文还没交。', {}, warning - 1)
  expect(result.outcome.kind).toBe('invalid')
  expect(await wake(store, owner, warning)).toContain('演示')
  expect(
    (await resume(store, owner, at(3, 1), async () => interpret(timing('pause', 'today', '今天'))))
      ?.outcome.kind,
  ).toBe('clarify')
  expect((await store.load(owner)).book.facts.timings).toBeUndefined()
})

it.each([false, true])('撤回进度不能凭空恢复已结束的询问，撤权为 %s', async (revoked) => {
  const store = memory(await project())
  await arrange(store, owner)
  await say(store, '期末论文已经交了。', submitted, monday + 2)
  if (revoked) {
    const { book, revision } = await store.load(owner)
    book.prefs.allowed = false
    book.facts.version++
    await store.save(owner, revision, book)
  }
  await say(store, '我说错了期末论文没交。', { kind: 'retract', restore: revoked }, monday + 3)
  const { book } = await store.load(owner)
  expect(book.facts.progress).toEqual([])
  expect(book.facts.checkIns).toEqual([])
})

it('先报写完再报提交仍有两条独立依据。改口只撤回最后一条，新增工作不能借旧报告放行', async () => {
  const store = memory(await project())
  await say(store, '毕业短片等我说期末论文写完。', timing('reported'))
  await say(store, '期末论文写完了。', finished, monday + 2)
  await say(store, '期末论文交了。', submitted, monday + 3)
  const {
    book: { facts },
  } = await store.load(owner)
  const ready = () => invitationCondition(facts, facts.invitations![0]!, evening).ready
  expect(ready()).toBe(true)
  facts.matters[0]!.remaining = [{ id: 'extra', minutes: 10, stage: 'work' }]
  expect(ready()).toBe(false)
  await say(store, '说错了，期末论文还没交。', { kind: 'retract', restore: false }, monday + 4)
  expect((await store.load(owner)).book.facts.progress).toMatchObject([{ status: 'finished' }])
})

it('一次暂停撤掉后仍须满足原邀请的前提，未授权新的主动联系', async () => {
  const data = await project()
  data.facts.invitations![0]!.after = { event: 'completion', matterId: 'report' }
  const store = memory(data)
  await say(store, '这次毕业短片先别说。', timing('pause'))
  await say(store, '取消毕业短片这次的暂停。', timing('forget'), monday + 2)
  expect((await store.load(owner)).book.facts.timings).toEqual([])
  expect(await advance(store, owner, monday + 3)).toEqual([])
})

it('同晚实测核对所有候选、条件和风险提醒，最后一句简称未绑定时必须计为失败', async () => {
  const rows = vi.fn()
  const answers = [
    { ...timing('deadline'), firstQuote: '第一个空档' },
    timing('reported'),
    finished,
    timing('reported'),
    { kind: 'none' },
    timing('deadline'),
  ]
  const options: string[] = []
  await combined(async (_system, input) => {
    if (JSON.parse(input).选项) {
      options.push(input)
      return choose()
    }
    return interpret(answers.shift())
  }, rows)
  expect(answers).toHaveLength(0)
  expect(options[0]).toContain('本人说「演示」做完了')
  expect(rows.mock.calls.map(([row]) => row.match)).toEqual([true, true, true, false])
})

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  '刚联系后同分钟重启，只有明确要求首个空档才追加邀请。首个空档=%s，延迟接收=%s',
  async (first, delayed) => {
    const store = memory(await project())
    if (first) {
      await say(store, '毕业短片等我说期末论文写完了，在第一个空档叫我。', {
        ...timing('reported'),
        firstQuote: '第一个空档',
      })
      await say(store, '期末论文写完了。', finished, monday + 2)
    }
    const { book } = await store.load(owner)
    book.state.contacts.push({
      at: delayed ? evening - 10 : evening,
      text: '报名时间已提前。',
      subjects: [{ id: 'signup', due: null }],
    })
    book.state.next = evening
    const restarted = memory(JSON.parse(JSON.stringify(book)))
    const ask = vi.fn(choose)
    const loaded: Store = delayed
      ? {
          ...restarted,
          load: async (id) => ({ ...(await restarted.load(id)), lastReceivedAt: evening }),
        }
      : restarted
    const text = await wake(loaded, owner, evening, ask)
    expect(text).toEqual(first ? expect.stringContaining('毕业短片') : undefined)
    expect(ask).not.toHaveBeenCalled()
    if (!first) expect(await wake(restarted, owner, late, ask)).toContain('毕业短片')
  },
)

it('普通邀请保持安静，明确首个空档仍按约定和实际前置条件执行', async () => {
  const store = memory(await project())
  await say(store, '期末论文截止后第一个空档就叫我做毕业短片。', {
    ...timing('deadline'),
    firstQuote: '第一个空档',
  })
  const view = await reviewInitiative(store, owner, 'film', evening)
  expect(view?.invitation?.firstAvailable).toBe(true)
  expect(await editInitiative(store, owner, view!, { mode: 'quiet', until: null }, evening)).toBe(
    true,
  )
  const ask = vi.fn(choose)
  expect(await advance(store, owner, evening, tomorrow, ask)).toEqual([
    [late, expect.stringContaining('毕业短片')],
  ])
  expect(ask).not.toHaveBeenCalled()
  const record = await reviewInvitationContact(store, owner, 1, tomorrow)
  expect(record?.basis).toMatchObject({ channel: 'first', timing: { firstQuote: '第一个空档' } })
  expect(record?.basis).not.toHaveProperty('rule')
  expect(record?.reason).toMatch(/第一个空档.*期末论文.*截止/)
})

it('明确首个空档的约定不需要再问模型。进度撤回正在处理时，即使已有可用空档也不能打扰', async () => {
  const store = memory(await project())
  const follow = { ...timing('reported'), firstQuote: '第一个空档' }
  const text = '毕业短片等我说期末论文写完了，在第一个空档叫我。'
  const result = await say(store, text, follow)
  expect(result.reply).toContain('第一个可用空档')
  await say(store, '期末论文写完了。', finished, monday + 2)
  const sent = memory((await store.load(owner)).book)
  expect(await wake(sent, owner, evening)).toContain('毕业短片')
  expect(await wake(sent, owner, late)).toBeUndefined()
  await say(store, '期末论文没写完，刚说错了。', {}, evening - 1)
  expect(await wake(store, owner, evening)).toBeUndefined()
  await resume(store, owner, evening + 1, async () =>
    interpret({ kind: 'retract', restore: false }),
  )
  expect(await wake(store, owner, late, choose)).toBeUndefined()
})

it('不能凭模型杜撰的时间或只许顺带聊的邀请许诺主动联系', async () => {
  const data = await project()
  const follow = { ...timing('deadline'), firstQuote: '最早的空档' }
  expect((await say(memory(data), deadline, follow)).outcome.kind).toBe('clarify')
  data.facts.invitations![0]!.when = 'conversation'
  const store = memory(data)
  expect((await say(store, '期末论文截止后最早的空档就提毕业短片', follow)).outcome.kind).toBe(
    'clarify',
  )
  expect(await advance(store, owner, monday + 2)).toEqual([])
})

it('时间摘录并非原话时不留下错误委托，先履行排期和论文询问。本人点明目标后可继续', async () => {
  const store = memory(await night(owner))
  await arrange(store, owner)
  const result = await say(
    store,
    '演示没过截止时间就别叫我剪录音。过了点就叫。',
    { kind: 'ask', timeQuote: '过了截止时间', topic: 'progress', stop: 'none' },
    warning - 6,
  )
  expect(result.outcome).toMatchObject({ kind: 'clarify', unresolved: true })
  expect(result.outcome).not.toHaveProperty('draft')
  const ask = vi.fn(choose)
  const sent = await advance(store, owner, warning - 4, evening, ask)
  expect(sent).toEqual([[warning, expect.stringMatching(/演示[\s\S]*期末论文/)]])
  expect(ask).not.toHaveBeenCalled()
  await say(store, '我是说校园声音档案，演示截止了再叫我。', timing('deadline'), evening + 1)
  expect((await advance(store, owner, evening + 2, late, ask)).map(([t]) => t)).toEqual([late])
})

it('可核对的等待条件不因模型把普通空档误作首个空档丢失', async () => {
  const store = memory(await project())
  const reply = await say(store, '等我说期末论文做完再提毕业短片，有空就叫我。', {
    ...timing('reported'),
    firstQuote: '有空就叫我',
  })
  expect(reply.outcome).toMatchObject({ kind: 'timing', rule: { wait: { event: 'reported' } } })
  expect(reply.reply).toContain('还没定')
  expect(await advance(store, owner, monday + 2)).toEqual([])
})
