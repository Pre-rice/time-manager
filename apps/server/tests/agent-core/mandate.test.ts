import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, wakeAt, type Store } from '../../src/agent-core/durable'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { reviewPreparedMaterials } from '../../src/agent-core/projectDiscussion'
import { memory, monday } from './direct'
import {
  advancePreparation,
  choose,
  office,
  project,
  proof,
  readGuide,
  release,
} from './preparation'

const owner = 'student'
const request = {
  owner,
  focus: 'project',
  id: 'first',
  text: '想报冬令营。帮忙查查看，要提前办手续才告诉我。',
}
const edit = { ...request, id: 'edit', text: '再加一条，只有必须去现场的才告诉我。' }
const proposal = (notify: boolean) => ({
  date: false,
  scope: 'current',
  follow: { kind: 'propose', notify },
})
const correction = { change: '追加限制', quote: edit.text }
const load = async (store: Store) => (await store.load(owner)).book
const job = async (store: Store) => (await load(store)).preparations![0]!
function blank() {
  const b = project()
  delete b.preparations
  b.facts.wishes = []
  return b
}
async function draft(notify = true) {
  const store = memory(blank())
  const r = await receive(store, request, monday, async () => proposal(notify))
  if (r.outcome.kind !== 'propose') throw Error('未收到提议')
  const approval = {
    turn: request.id,
    edition: '2027年',
    limit: 4,
    notify: true,
    proposal: r.outcome,
  }
  return { store, approval, reply: r.reply }
}

it('从本人原话提出委托。确认前不查，原样确认只生效一次，不能偷换条件或挑别的来源', async () => {
  const { store, approval, reply } = await draft()
  expect(reply).toContain('提前')
  expect(reply).toContain(office)
  expect(wakeAt(await load(store))).toBeNull()
  for (const tamper of ['条件', '来源', '消息']) {
    const changed = structuredClone(approval)
    if (tamper === '条件') changed.proposal.original = '办手续'
    if (tamper === '来源') changed.proposal.grant.sources.push('私人网盘')
    if (tamper === '消息') changed.turn = 'other'
    expect(await confirmPreparation(store, owner, changed, monday)).toBe(false)
  }
  const confirm = () => confirmPreparation(store, owner, approval, monday)
  expect((await Promise.all([confirm(), confirm()])).sort()).toEqual([false, true])
  expect(wakeAt(await load(store))).toBe(monday)
  expect(await job(store)).toMatchObject({
    original: request.text,
    mandate: [request.text],
  })
  expect(await confirm()).toBe(false)
})

it('模型不能改写委托原话，不借另一项的授权', async () => {
  for (const other of [false, true]) {
    const b = blank()
    if (other) b.facts.grants[0]!.matterId = 'other'
    const store = memory(b)
    const result = await receive(store, request, monday, async () =>
      other
        ? proposal(true)
        : { ...proposal(true), follow: { kind: 'propose', notify: true, original: '现场' } },
    )
    expect(result.outcome.kind).toBe('invalid')
    expect(wakeAt(await load(store))).toBeNull()
  }
})

it('本人只托付查阅时，确认不能打开主动联系', async () => {
  const { store, approval } = await draft(false)
  expect(await confirmPreparation(store, owner, approval, monday)).toBe(false)
  expect(await confirmPreparation(store, owner, { ...approval, notify: false }, monday)).toBe(true)
  expect(await advancePreparation(store, owner, choose, readGuide)).toEqual([])
  expect((await job(store)).step).toMatchObject({ reason: '保留资料，不主动联系' })
})

it('撤回待发转达后本人仍可查阅，不能借留存重新唤醒', async () => {
  const { store, approval } = await draft()
  expect(await confirmPreparation(store, owner, approval, monday)).toBe(true)
  await advancePreparation(store, owner, choose, readGuide, monday + 4)
  expect((await job(store)).step.kind).toBe('share')
  const view = () => reviewPreparedMaterials(store, owner, request.focus, monday + 5)
  expect(await view()).toEqual([])
  const text = '资料留着，不要主动找我了。'
  await receive(store, { ...edit, text }, monday + 5, async () => ({
    change: '只查不说',
    quote: text,
  }))
  expect((await view())[0]!.quotes.filter((q) => q.selected).map((q) => q.text)).toEqual([proof])
  expect(wakeAt(await load(store))).toBeNull()
  expect((await load(store)).state.contacts).toEqual([])
})

it.each(['有新话', '过期', '授权变化', '已完成'])('提议后%s，旧确认不能开工', async (change) => {
  const { store, approval } = await draft()
  if (change === '有新话')
    await receive(store, edit, monday, async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'none' },
    }))
  const { book, revision } = await store.load(owner)
  const grant = book.facts.grants[0]!
  if (change === '授权变化') grant.reads++
  if (change === '已完成') book.facts.matters[0]!.done = true
  await store.save(owner, revision, book)
  expect(
    await confirmPreparation(store, owner, approval, change === '过期' ? grant.until : monday),
  ).toBe(false)
  expect(wakeAt(await load(store))).toBeNull()
})

it('确认后同一许可编号下增加来源也要重新确认', async () => {
  const { store, approval } = await draft()
  await confirmPreparation(store, owner, approval, monday)
  const { book, revision } = await store.load(owner)
  book.facts.grants[0]!.sources.push('私人网盘')
  await store.save(owner, revision, book)
  expect(wakeAt(await load(store))).toBeNull()
})

it.each(['现场', '线上', '未知', '预算用完'])(
  '已核对，等到次日才转达。本人收紧条件时重用资料，重算是否联系：%s',
  async (mode) => {
    const { store, approval } = await draft()
    if (mode === '预算用完') approval.limit = 3
    await confirmPreparation(store, owner, approval, monday)
    const { book, revision } = await store.load(owner)
    book.facts.quietUntil = release
    await store.save(owner, revision, book)
    const line = mode === '线上' ? '须提前网上申请。' : mode === '未知' ? '须提前申请。' : proof
    const read = vi.fn<typeof readGuide>(async (q) =>
      q.source === office
        ? { ...q, kind: 'published', paragraphs: ['往届免办。', line] }
        : readGuide(q),
    )
    const run = (end?: number) =>
      advancePreparation(
        store,
        owner,
        async (s, i) => {
          const data = JSON.parse(i)
          if (!data.可查来源) {
            const required = data.本人交代.length === 2
            const result =
              required && mode === '线上' ? '不符' : required && mode === '未知' ? '不明' : '符合'
            return { reason: '核实申请渠道', result, cite: [4] }
          }
          return choose(s, i)
        },
        read,
        end,
      )
    expect(await run(release - 1)).toEqual([])
    expect((await job(store)).step.kind).toBe('share')
    const result = await receive(store, edit, release, async (_, i) => {
      expect(JSON.parse(i).当前准备的本人交代).toEqual([request.text])
      return correction
    })
    expect(result.reply).toContain(mode === '预算用完' ? '没能' : '都满足')
    expect((await job(store)).reading).toBeUndefined()
    expect(wakeAt(await load(store))).toBeNull()
    if (result.outcome.kind !== 'propose') throw Error('缺少修订提议')
    const revisionApproval = { ...approval, turn: edit.id, proposal: result.outcome }
    expect(await confirmPreparation(store, owner, revisionApproval, release)).toBe(
      mode !== '预算用完',
    )
    expect(await confirmPreparation(store, owner, revisionApproval, release)).toBe(false)
    expect(await run()).toEqual(
      mode === '现场' ? [[release + 1, expect.stringContaining(proof)]] : [],
    )
    const p = await job(store)
    expect(p.step).toMatchObject({
      reason: {
        现场: '已模拟联系',
        线上: '没有同时符合的步骤',
        未知: '缺少适用依据',
        预算用完: '修订时无法继续核对',
      }[mode],
    })
    expect(p.mandate).toEqual(mode === '预算用完' ? [request.text] : [request.text, edit.text])
    expect(read).toHaveBeenCalledTimes(2)
    expect(p.decisions).toBe(approval.limit)
  },
)

it('不能表达改口时先暂停，重新确认后沿用已查原文和剩余预算，不沿用旧结论', async () => {
  const { store, approval } = await draft()
  approval.limit = 4
  await confirmPreparation(store, owner, approval, monday)
  const read = vi.fn(readGuide)
  await advancePreparation(store, owner, choose, read, monday + 4)
  expect((await job(store)).step.kind).toBe('share')
  const result = await receive(store, edit, monday + 6, async () => ({
    change: '重新确认',
    quote: edit.text,
  }))
  expect(result.reply).toContain('已暂停')
  expect(wakeAt(await load(store))).toBeNull()
  expect((await job(store)).reading).toBeUndefined()
  const turn = 'reopen'
  const { outcome } = await receive(
    store,
    { ...request, id: turn, text: '查查冬令营，只有必须提前去现场才告诉我。' },
    release,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'propose', notify: true },
    }),
  )
  if (outcome.kind !== 'propose') throw Error('缺委托')
  const renewed = { ...approval, turn, proposal: outcome }
  for (const change of [{ edition: '其他年份' }, { limit: 5 }, { limit: 3 }])
    expect(await confirmPreparation(store, owner, { ...renewed, ...change }, release)).toBe(false)
  expect(await confirmPreparation(store, owner, renewed, release)).toBe(true)
  expect((await job(store)).decisions).toBe(3)
  expect(await advancePreparation(store, owner, choose, read)).toEqual([
    [release + 1, expect.stringContaining(proof)],
  ])
  expect(read).toHaveBeenCalledTimes(2)
  expect((await job(store)).decisions).toBe(4)
})

it('收紧与旧判断并发时，迟到的肯定答复不能复活已废弃的联系', async () => {
  const store = memory(project())
  await advancePreparation(
    store,
    owner,
    async (s, i) => {
      if (!JSON.parse(i).可查来源) await receive(store, edit, monday + 5, async () => correction)
      return choose(s, i)
    },
    readGuide,
  )
  expect((await load(store)).state.contacts).toEqual([])
  expect((await job(store)).step).toMatchObject({ reason: '修订时无法继续核对' })
})

it('撤回转达被误判成新增限制时，旧提醒取消，不能由模型或旧确认恢复', async () => {
  const { store, approval } = await draft()
  await confirmPreparation(store, owner, approval, monday)
  await advancePreparation(store, owner, choose, readGuide, monday + 4)
  expect((await job(store)).step.kind).toBe('share')
  const text = '可以继续查，查到留着就好，不要主动来找我。'
  const receipt = await receive(store, { ...edit, text }, release, async () => ({
    ...correction,
    quote: text,
  }))
  if (receipt.outcome.kind !== 'propose') throw Error('未复现收紧误判')
  expect(receipt.outcome.previous).toEqual([request.text])
  expect(receipt.reply).toContain('暂停')
  expect(await confirmPreparation(store, owner, approval, release)).toBe(false)
  const resumed = memory(await load(store))
  const mistaken = vi.fn(choose)
  expect(await advancePreparation(resumed, owner, mistaken, readGuide)).toEqual([])
  expect(mistaken).not.toHaveBeenCalled()
  expect((await load(resumed)).state.contacts).toEqual([])
  const revision = { ...approval, turn: edit.id, proposal: receipt.outcome }
  expect(
    await confirmPreparation(
      store,
      owner,
      { ...revision, proposal: { ...receipt.outcome, previous: ['另一件事'] } },
      release,
    ),
  ).toBe(false)
  await receive(store, { ...edit, id: 'stop', text }, release, async () => ({
    scope: 'current',
    date: false,
    follow: { kind: 'preparation', change: '只查不说', quote: text },
  }))
  expect(await confirmPreparation(store, owner, revision, release)).toBe(false)
  expect((await job(store)).notify).toBe(false)
})

it('旧版委托停在查阅前时，重启不会带着失效条件访问来源', async () => {
  const b = project()
  const p = b.preparations![0]!
  p.step = { kind: 'read', source: office }
  Object.assign(p, { mandate: [{ original: p.original, terms: [] }] })
  const read = vi.fn(readGuide)
  expect(await advancePreparation(memory(b), owner, choose, read)).toEqual([])
  expect(read).not.toHaveBeenCalled()
})

it('对同一项的放宽提议不能借用过去的联系许可', async () => {
  const store = memory(project())
  const text = '改成只要有手续就说吧。'
  const r = await receive(store, { ...edit, text }, monday, async () => ({
    change: '重新确认',
    quote: text,
  }))
  expect(r.reply).toContain('暂停')
  expect(wakeAt(await load(store))).toBeNull()
})

it('恢复时缺少委托、追加条件、篡改引文、旧版单个结论均不得转达', async () => {
  const store = memory(project())
  await advancePreparation(store, owner, choose, readGuide, monday + 4)
  const book = await load(store)
  for (const change of ['删除', '换条件', '换证据', '旧版']) {
    const b = structuredClone(book)
    const p = b.preparations![0]!
    expect(p.step.kind).toBe('share')
    if (change === '删除') delete p.mandate
    if (change === '换条件') p.mandate!.push('只有周末才去')
    if (change === '换证据') p.evidence[0]!.text = '本届全部手续已取消。'
    if (change === '旧版') delete p.reading
    expect(await advancePreparation(memory(b), owner, choose, readGuide)).toEqual([])
  }
})
