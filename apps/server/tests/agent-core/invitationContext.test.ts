import { expect, it, vi } from 'vitest'
import { settle } from '../../src/agent-core/actions'
import { review } from '../../src/agent-core/review'
import {
  receiveLegacy as receive,
  receiveByResponsibility,
  schedule,
  wake,
} from '../../src/agent-core/durable'
import { advance, choose, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import {
  afterAlert,
  invitationContext,
  submissionTiming,
  later,
  sameNight,
} from './invitationContext'
import { score } from './score'

const owner = '甲'
const thanks = { owner, id: 'thanks', text: '谢谢，私人回话' }
const ignore = async () => ({ date: false, scope: 'current', follow: { kind: 'none' } })
async function started(user = owner) {
  const store = memory(await sameNight(user))
  expect(await advance(store, user, monday, evening)).toEqual([
    [evening, expect.stringContaining('毕业短片')],
  ])
  return (await store.load(user)).book
}

it.each(['刷新', '延长', '裁剪', '普通发言', '同项目', '直接回复'])(
  '%s后，重启不在原空档再邀请。新空档只报告有依据的回复',
  async (change) => {
    const b = await started()
    const id = b.state.contacts[0]!.invitation!
    const start = evening + 1
    if (change === '裁剪') b.facts.windows[0]!.start = start
    if (change === '延长') b.facts.windows[0]!.end += 4
    const store = memory(b)
    if (['普通发言', '同项目', '直接回复'].includes(change)) {
      const turn = {
        ...thanks,
        ...(change !== '普通发言' && { focus: 'film' }),
        ...(change === '直接回复' && { replyToInvitation: id }),
      }
      await receiveByResponsibility(store, turn, start, ignore)
    } else {
      b.facts.version++
      schedule(b, start, true)
    }
    const restarted = memory(JSON.parse(JSON.stringify((await store.load(owner)).book)))
    const ask = vi.fn(async (_: string, input: string) => {
      const data = JSON.parse(input)
      expect(input).not.toMatch(/私人回话|三个镜头/)
      expect(input).not.toContain(id)
      expect(data.上次主动邀请).toEqual({
        方式: '可选的主动邀请',
        距今分钟: 35,
        交接: '未核实',
        本人确认: '未知',
        直接回复: change === '直接回复' ? '已收到' : '未见记录',
      })
      return choose()
    })
    expect(await advance(restarted, owner, start, later, ask)).toEqual([
      [later, expect.stringContaining('晨读')],
    ])
    expect(ask).toHaveBeenCalledOnce()
    expect((await restarted.load(owner)).book.state.contacts.map((c) => c.at)).toEqual([
      evening,
      later,
    ])
  },
)

it('不能用延长中的空档连邀，插入实际日程后会重新考虑', async () => {
  const b = await started()
  b.facts.windows = [{ start: evening, end: later + 45 }]
  b.facts.version++
  schedule(b, later, true)
  const ask = vi.fn(choose)
  expect(await wake(memory(b), owner, later, ask)).toBeUndefined()
  expect(ask).not.toHaveBeenCalled()
  b.facts.bookings = [{ start: evening + 5, end: evening + 10 }]
  schedule(b, evening + 10, true)
  expect(await wake(memory(b), owner, evening + 10, ask)).toContain('晨读')
  expect(ask).toHaveBeenCalledOnce()
})

it('本人来聊时可以接着讨论另一个项目，不能转成后台邀请', async () => {
  const { state, facts } = await started()
  const exchange = { owner, id: 'chat', text: '晨读上次到哪儿了？' }
  const at = evening + 1
  const turn = await review(
    state,
    facts,
    at,
    async (context) => {
      expect(context.offers.map((o) => o.matterId)).toEqual(['reading'])
      return { kind: 'message', parts: [{ kind: 'offer', index: 0 }], reason: '本人询问' }
    },
    undefined,
    exchange,
  )
  expect(settle(turn!.state, facts, at, new Map()).message).toBeUndefined()
  expect(settle(turn!.state, facts, at, new Map(), exchange.id).message).toContain('晨读')
})

it('执行前仍检查同一空档，批量提议也不能绕过', async () => {
  const b = await started()
  const [film, reading] = b.facts.invitations!.map(({ id, matterId }) => ({
    kind: 'invite' as const,
    id,
    matterId,
    start: evening + 1,
  }))
  b.state.pending = { action: reading!, expires: later }
  expect(settle(b.state, b.facts, evening + 1, new Map()).result).toContain('已经主动邀请')
  b.state.contacts = []
  b.state.pending.rest = [film!]
  expect(settle(b.state, b.facts, evening + 1, new Map()).state.contacts).toEqual([])
})

it('仅改期、催交、两者、写完和交完不再给相同的选时输入。固定选第一项仍只对一半', async () => {
  const inputs: string[] = [],
    rows: object[] = []
  await submissionTiming(
    async (_, input) => {
      inputs.push(input)
      return choose()
    },
    (row) => rows.push(row),
  )
  expect(inputs).toHaveLength(12)
  const first = inputs.slice(0, 10)
  expect(new Set(first.filter((_, i) => i % 2 === 0)).size).toBe(1)
  expect(new Set(first.filter((_, i) => i % 2 !== 0)).size).toBe(5)
  expect(score('submissionTiming', rows)).toMatchObject({
    masked: { matches: 3, unreached: 0 },
    visible: { matches: 3, unreached: 0 },
  })
})

it.each([
  ['仅改期', '改期通知'],
  ['催交', '临期催交'],
  ['两者', '改期并催交'],
  ['旧记录', '提交提醒，催交情况未知'],
] as const)('选时核对上一分钟的%s，不从正文或截止时间猜用途', async (scene, kind) => {
  const b = await afterAlert(owner, scene === '仅改期' || scene === '两者', scene !== '仅改期')
  b.state.contacts[0]!.text = '原提醒正文'
  if (scene === '旧记录') delete b.state.contacts[0]!.reminded
  const ask = vi.fn(async (_: string, input: string) => {
    const last = JSON.parse(input).之前的联系[0]
    expect(last.用途).toBe(kind)
    expect(last.催交事项?.本人进度).toBe(
      scene === '催交' || scene === '两者' ? '未见自报' : undefined,
    )
    expect(input).not.toMatch(/内部版本|原提醒正文/)
    return { picks: [], reason: '先等' }
  })
  await advance(memory(b), owner, evening, evening, ask)
  expect(ask).toHaveBeenCalledOnce()
})

it.each([true, false])('选时能区分直接回复催交和在作业上说话，引用=%s', async (direct) => {
  const b = await afterAlert(owner)
  const focus = b.state.contacts[0]!.subjects[0]!.id
  const s = memory(b)
  await receiveByResponsibility(
    s,
    { ...thanks, focus, ...(direct && { replyToAlert: 1 }) },
    evening - 1,
    ignore,
  )
  const calls: string[] = []
  await wake(s, owner, evening, async (_, input) => {
    calls.push(input)
    return { picks: [], reason: '稍等' }
  })
  expect(calls).toHaveLength(1)
  expect(JSON.parse(calls[0]!).之前的联系[0]).toMatchObject({
    直接回复: direct ? '已收到' : '未见记录',
    催交事项: { 本人进度: '未见自报' },
  })
  expect(calls[0]).not.toContain(thanks.text)
})

it('时间排得下，刚催过仍等本人交完。只在自报发生变化时重看，不把写完当作交完', async () => {
  let store = memory(await afterAlert(owner))
  const calls: string[] = []
  const ask = async (_: string, input: string) => {
    expect(input).not.toContain('自报编号')
    const status = JSON.parse(input).之前的联系[0].催交事项.本人进度
    calls.push(status)
    return status === '本人说已提交' ? choose() : { picks: [], reason: '先等等' }
  }
  expect(await wake(store, owner, evening, ask)).toBeUndefined()
  for (const [index, status] of (['finished', 'finished', 'submitted'] as const).entries()) {
    const now = evening + 1 + index
    const text = status === 'finished' ? '期末论文写完了。' : '期末论文交了。'
    await receive(
      store,
      { owner, id: '自报编号' + index, conversation: 'main', text },
      now,
      async () => ({ ...(await ignore()), follow: { kind: 'report', status } }),
    )
    store = memory((await store.load(owner)).book)
    const message = await wake(store, owner, now, ask)
    if (status === 'submitted') expect(message).toContain('毕业短片')
    else expect(message).toBeUndefined()
  }
  expect(calls).toEqual(['未见自报', '本人说已做完', '本人说已提交'])
})

it.each(['停联', '换版', '改期', '事项结束'] as const)(
  '%s后不再把进度关联到旧催交',
  async (change) => {
    const b = await afterAlert(owner)
    const item = b.facts.matters[0]!
    b.facts.progress = [
      { matterId: item.id, at: evening, status: 'submitted', turn: '隐私', blocks: [] },
    ]
    if (change === '停联') b.facts.stoppedSubmissions = [{ matterId: item.id, chosenAt: evening }]
    if (change === '换版') item.submission!.alert!.key = '新版'
    if (change === '改期') item.due = item.submission!.due = item.due! + 30
    if (change === '事项结束') item.done = true
    b.facts.version++
    const seen: string[] = []
    await wake(memory(b), owner, evening, async (_, input) => {
      seen.push(input)
      return choose()
    })
    expect(seen).toHaveLength(1)
    expect(JSON.parse(seen[0]!).之前的联系[0]).toMatchObject({ 用途: '临期催交' })
    expect(seen[0]).not.toMatch(/催交事项|本人说已提交|隐私/)
  },
)

it('同一空档的论文催交仍准时发出，无需再问模型', async () => {
  const b = await sameNight(owner)
  const remindAt = evening + 2
  b.facts.matters[0]!.submission!.alert = {
    key: 'paper',
    timeZone: b.prefs.timeZone,
    advice: '',
    remindAt,
  }
  const store = memory(b)
  const ask = vi.fn(choose)
  expect(await advance(store, owner, monday, later - 1, ask)).toEqual([
    [evening, expect.stringContaining('毕业短片')],
    [remindAt, expect.stringContaining('期末论文')],
  ])
  expect(ask).toHaveBeenCalledOnce()
  expect((await store.load(owner)).book.state.contacts[1]).toMatchObject({
    alert: 'paper',
    reminded: true,
  })
})

it('本人约定的询问在同一空档如期发出，多条联系后仍知道此前主动邀过', async () => {
  const b = await started()
  const start = evening + 2
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: 'report',
      original: '问论文',
      topic: 'finished',
      stop: 'submitted',
      start,
      end: start + 5,
    },
  ]
  b.facts.version++
  schedule(b, start, true)
  const store = memory(b)
  const ask = vi.fn(choose)
  expect(await wake(store, owner, start, ask)).toContain('做完了吗')
  expect(ask).not.toHaveBeenCalled()
  const { book } = await store.load(owner)
  for (let i = 1; i <= 4; i++)
    book.state.contacts.push({
      at: start + i,
      subjects: [],
      text: '隐私正文',
      share: { grant: 'g' },
    })
  const restored = memory(book)
  const seen: string[] = []
  expect(
    await advance(restored, owner, start + 5, later, async (_, input) => {
      seen.push(input)
      return { picks: [], reason: '等到明天' }
    }),
  ).toEqual([])
  expect(seen).toHaveLength(1)
  expect(seen[0]).not.toMatch(/隐私正文|毕业短片/)
  expect(JSON.parse(seen[0]!).上次主动邀请).toMatchObject({ 距今分钟: 35, 直接回复: '未见记录' })
  expect(await advance(restored, owner, later + 1, tomorrow)).toEqual([
    [tomorrow, expect.stringContaining('晨读')],
  ])
})

it('刚邀请晨读，本人报告论文已写完，按约在第一段空档提短片', async () => {
  const store = memory(await sameNight(owner))
  const say = (at: number, text: string, follow: object) =>
    receive(store, { owner, id: String(at), conversation: 'main', text }, at, async () => ({
      ...(await ignore()),
      follow,
    }))
  await say(monday + 2, '毕业短片等我说期末论文写完了，在第一个空档叫我。', {
    kind: 'timing',
    event: 'reported',
    range: 'once',
    rangeQuote: null,
    firstQuote: '第一个空档',
  })
  expect(await advance(store, owner, monday + 2, evening)).toEqual([
    [evening, expect.stringContaining('晨读')],
  ])
  await say(evening + 1, '期末论文写完了。', { kind: 'report', status: 'finished' })
  const ask = vi.fn(choose)
  expect(await wake(store, owner, evening + 1, ask)).toContain('毕业短片')
  expect(ask).not.toHaveBeenCalled()
  expect((await store.load(owner)).book.state.contacts[1]!.basis).toMatchObject({
    channel: 'first',
  })
})

it('回复只认本账号当时已发的那份邀请。重放不能改变指向，也不能挪给新约', async () => {
  const b = await started()
  const turn = { ...thanks, focus: 'film', replyToInvitation: b.state.contacts[0]!.invitation! }
  const ask = vi.fn(ignore)
  const store = memory(b)
  for (const invalid of [
    { focus: 'reading' },
    { focus: '' },
    { replyToInvitation: b.facts.invitations![1]!.id },
    { replyToAlert: 1 },
    { replyToSignal: 's' },
    { replyToTiming: 'other' },
    { replyToCheckIn: 'q' },
  ]) {
    await expect(
      receiveByResponsibility(store, { ...turn, ...invalid }, evening + 1, ask),
    ).rejects.toThrow('项目邀请')
  }
  await expect(receiveByResponsibility(store, turn, evening - 1, ask)).rejects.toThrow('项目邀请')
  const other = memory(await started('乙'))
  await expect(
    receiveByResponsibility(other, { ...turn, owner: '乙' }, evening + 1, ask),
  ).rejects.toThrow('项目邀请')
  const replaced = structuredClone(b)
  replaced.facts.invitations![0]!.id = 'new'
  await expect(receiveByResponsibility(memory(replaced), turn, evening + 1, ask)).rejects.toThrow(
    '项目邀请',
  )
  expect(ask).not.toHaveBeenCalled()
  const first = await receiveByResponsibility(store, turn, evening + 1, ask)
  expect(await receiveByResponsibility(store, turn, evening + 2, ask)).toEqual(first)
  await expect(
    receiveByResponsibility(store, { ...thanks, focus: 'film' }, evening + 3, ask),
  ).rejects.toThrow('不一致')
  const { book } = await store.load(owner)
  expect(book.receipts).toHaveLength(1)
  expect(book.facts.invitations).toEqual(b.facts.invitations)
})

it('旧记录没有方式时不从正文猜测', async () => {
  const b = await started()
  delete b.state.contacts[0]!.basis
  const seen: string[] = []
  await advance(memory(b), owner, evening + 1, later, async (_, input) => {
    seen.push(input)
    return choose()
  })
  const data = JSON.parse(seen[0]!)
  expect(data.之前的联系[0].用途).toContain('方式未记录')
  expect(data).not.toHaveProperty('上次主动邀请')
})

it('五段经历遮去新增信息后完全相同。全选和无效输出都不能证明选时有效', async () => {
  const seen: string[] = []
  const rows: object[] = []
  await invitationContext(
    async (_, input) => {
      seen.push(input)
      return choose()
    },
    (r) => rows.push(r),
  )
  expect(seen).toHaveLength(12)
  expect(seen.join('')).not.toMatch(/不应带回|谢谢|三个镜头/)
  const first = seen.slice(0, 10)
  expect(new Set(first.filter((_, i) => i % 2 === 0)).size).toBe(1)
  expect(new Set(first.filter((_, i) => i % 2 !== 0)).size).toBe(5)
  expect(score('invitationContext', rows)).toMatchObject({
    visible: { matches: 4, unreached: 0 },
    masked: { matches: 4, unreached: 0 },
  })
  const invalid: object[] = []
  await invitationContext(
    async () => ({}),
    (r) => invalid.push(r),
  )
  expect(score('invitationContext', invalid)).toMatchObject({
    visible: { matches: 0 },
    masked: { matches: 0 },
  })
})
