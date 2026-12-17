import { expect, it, vi } from 'vitest'
import { receive, wakeAt, type Store } from '../../src/agent-core/durable'
import { confirmPreparation } from '../../src/agent-core/preparation'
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
const proposal = (terms: string[]) => ({
  date: false,
  scope: 'current',
  follow: { kind: 'propose', terms: { 时间: terms[0] ?? null } },
})
const correction = {
  date: false,
  scope: 'current',
  follow: { kind: 'narrow', terms: { 方式: '去现场' } },
}
const load = async (store: Store) => (await store.load(owner)).book
const job = async (store: Store) => (await load(store)).preparations![0]!
function blank() {
  const b = project()
  delete b.preparations
  b.facts.wishes = []
  return b
}
async function draft(parts = ['提前']) {
  const store = memory(blank())
  const r = await receive(store, request, monday, async () => proposal(parts))
  if (r.outcome.kind !== 'propose') throw Error('未收到提议')
  const approval = {
    turn: request.id,
    edition: '2027年',
    limit: 5,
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
    if (tamper === '条件') changed.proposal.terms = [{ 维度: '动作', 原话: '办手续' }]
    if (tamper === '来源') changed.proposal.grant.sources.push('私人网盘')
    if (tamper === '消息') changed.turn = 'other'
    expect(await confirmPreparation(store, owner, changed, monday)).toBe(false)
  }
  const confirm = () => confirmPreparation(store, owner, approval, monday)
  expect((await Promise.all([confirm(), confirm()])).sort()).toEqual([false, true])
  expect(wakeAt(await load(store))).toBe(monday)
  expect(await job(store)).toMatchObject({
    original: request.text,
    mandate: [{ original: request.text, terms: [{ 维度: '时间', 原话: '提前' }] }],
  })
  expect(await confirm()).toBe(false)
})

it('原话中找不到的条件不当作委托，不借另一项的授权', async () => {
  for (const other of [false, true]) {
    const b = blank()
    if (other) b.facts.grants[0]!.matterId = 'other'
    const store = memory(b)
    const result = await receive(store, request, monday, async () =>
      proposal([other ? '提前' : '现场']),
    )
    expect(result.outcome.kind).toBe('invalid')
    expect(wakeAt(await load(store))).toBeNull()
  }
})

it('本人只托付查阅时，确认不能打开主动联系', async () => {
  const { store, approval } = await draft([])
  expect(await confirmPreparation(store, owner, approval, monday)).toBe(false)
  expect(await confirmPreparation(store, owner, { ...approval, notify: false }, monday)).toBe(true)
  expect(await advancePreparation(store, owner, choose, readGuide)).toEqual([])
  expect((await job(store)).step).toMatchObject({ reason: '保留资料，不主动联系' })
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
    if (mode === '预算用完') approval.limit = 4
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
          if (data.步骤) {
            const required = data.联系条件.length === 2
            const place = mode === '线上' ? '不符' : '符合'
            return {
              checks: [{ id: 1, who: '本人', matches: required ? ['符合', place] : ['符合'] }],
            }
          }
          if (data.资料.length === 4)
            return {
              kind: 'finish',
              cite: [2, 4],
              duties: [
                {
                  line: 4,
                  role: null,
                  time: '提前',
                  method: mode === '线上' ? '网上' : mode === '未知' ? null : '到服务中心柜台',
                },
              ],
            }
          return choose(s, i)
        },
        read,
        end,
      )
    expect(await run(release - 1)).toEqual([])
    expect((await job(store)).step.kind).toBe('share')
    const result = await receive(store, edit, release, async (_, i) => {
      expect(JSON.parse(i).当前准备的联系条件).toEqual([{ 维度: '时间', 原话: '提前' }])
      return correction
    })
    expect(result.reply).toContain(mode === '预算用完' ? '没能' : '去现场')
    expect((await job(store)).checks).toBeUndefined()
    expect(await run()).toEqual(
      mode === '现场' ? [[release + 1, expect.stringContaining(proof)]] : [],
    )
    const p = await job(store)
    expect(p.step).toMatchObject({
      reason: {
        现场: '已模拟联系',
        线上: '没有同时符合的步骤',
        未知: '缺少适用依据',
        预算用完: '已收紧条件，无法继续核对',
      }[mode],
    })
    expect(p.mandate).toEqual([
      { original: request.text, terms: [{ 维度: '时间', 原话: '提前' }] },
      { original: edit.text, terms: [{ 维度: '方式', 原话: '去现场' }] },
    ])
    expect(read).toHaveBeenCalledTimes(2)
    expect(p.decisions).toBe(approval.limit)
  },
)

it('不能表达改口时先暂停，重新确认后沿用已查原文和剩余预算，不沿用旧结论', async () => {
  const { store, approval } = await draft()
  approval.limit = 6
  await confirmPreparation(store, owner, approval, monday)
  const read = vi.fn(readGuide)
  await advancePreparation(
    store,
    owner,
    async (s, i) =>
      JSON.parse(i).步骤 ? { checks: [{ id: 1, who: '本人', matches: ['符合'] }] } : choose(s, i),
    read,
    monday + 5,
  )
  expect((await job(store)).step.kind).toBe('share')
  const result = await receive(store, edit, monday + 6, async () => ({
    date: false,
    scope: 'current',
    follow: { kind: 'unsupported' },
  }))
  expect(result.reply).toContain('已暂停')
  expect(wakeAt(await load(store))).toBeNull()
  expect((await job(store)).checks).toBeUndefined()
  const turn = 'reopen'
  const { outcome } = await receive(
    store,
    { ...request, id: turn, text: '查查冬令营，只有必须提前去现场才告诉我。' },
    release,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'propose', terms: { 时间: '提前', 方式: '去现场' } },
    }),
  )
  if (outcome.kind !== 'propose') throw Error('缺委托')
  const renewed = { ...approval, turn, proposal: outcome }
  for (const change of [{ edition: '其他年份' }, { limit: 7 }, { limit: 4 }])
    expect(await confirmPreparation(store, owner, { ...renewed, ...change }, release)).toBe(false)
  expect(await confirmPreparation(store, owner, renewed, release)).toBe(true)
  expect((await job(store)).decisions).toBe(4)
  expect(await advancePreparation(store, owner, choose, read)).toEqual([
    [release + 2, expect.stringContaining(proof)],
  ])
  expect(read).toHaveBeenCalledTimes(2)
  expect((await job(store)).decisions).toBe(6)
})

it('收紧与旧判断并发时，迟到的肯定答复不能复活已废弃的联系', async () => {
  const store = memory(project())
  await advancePreparation(
    store,
    owner,
    async (s, i) => {
      if (JSON.parse(i).步骤) await receive(store, edit, monday + 5, async () => correction)
      return choose(s, i)
    },
    readGuide,
  )
  expect((await load(store)).state.contacts).toEqual([])
  expect((await job(store)).step).toMatchObject({ reason: '已收紧条件，无法继续核对' })
})

it('没有本步的时间和方式引文，肯定判断不能补齐。引用另一步的原文也无效', async () => {
  for (const time of [null, '提前', '无须到场报名']) {
    const store = memory(project())
    const messages = await advancePreparation(
      store,
      owner,
      async (s, i) => {
        const data = JSON.parse(i)
        if (!data.步骤 && data.资料.length === 4)
          return {
            kind: 'finish',
            cite: [2, 4],
            duties: [{ line: 4, role: null, time, method: null }],
          }
        return choose(s, i)
      },
      readGuide,
    )
    expect(messages).toEqual([])
    const p = await job(store)
    if (time === '无须到场报名') expect(p.step).toMatchObject({ reason: '要求缺少原文依据' })
    else expect(p.checks?.[0]?.matches).toEqual([time ? '符合' : '不明', '不明'])
  }
})

it('对同一项的放宽提议不能借用过去的联系许可', async () => {
  const store = memory(project())
  const text = '改成只要有手续就说吧。'
  const r = await receive(store, { ...edit, text }, monday, async () => ({
    date: false,
    scope: 'current',
    follow: { kind: 'preparation', change: '重新确认', quote: text },
  }))
  expect(r.reply).toContain('暂停')
  expect(wakeAt(await load(store))).toBeNull()
})

it('恢复时缺少委托、偷换等长条件、篡改引文、旧版单个结论均不得转达', async () => {
  const store = memory(project())
  await advancePreparation(store, owner, choose, readGuide, monday + 5)
  const book = await load(store)
  for (const change of ['删除', '换条件', '换证据', '旧版']) {
    const b = structuredClone(book)
    const p = b.preparations![0]!
    expect(p.step.kind).toBe('share')
    if (change === '删除') delete p.mandate
    if (change === '换条件') p.mandate![0]!.terms[0]!.原话 = '办手续'
    if (change === '换证据') p.duties![0]!.method = '提交资格证明'
    if (change === '旧版') Object.assign(p, { checks: [{ id: 1, who: '本人', answer: '是' }] })
    expect(await advancePreparation(memory(b), owner, choose, readGuide)).toEqual([])
  }
})
