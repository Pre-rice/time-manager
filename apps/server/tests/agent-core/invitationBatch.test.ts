import { expect, it } from 'vitest'
import {
  wake,
  receiveLegacy as receive,
  receiveByResponsibility,
  type Book,
} from '../../src/agent-core/durable'
import { invitationEvidence, receiptFor } from '../../src/agent-core/delivery'
import type { DecideFromOptions } from '../../src/agent-core/deliberate'
import { beforeAlert } from './invitationContext'
import { evening, memory } from './direct'
import { choose, project } from './conditions'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { matterId } from '../../src/agent-core/submission'
import { coverage, feed, sample, task } from './evidence'

const owner = '甲'
const now = evening - 1

// 在空档前发出催交和四份改期。可一次发出，也可以分几分钟陆续改期。
async function batch(first: boolean, count = 1, minutes: 0 | 1 | 4 = 0) {
  const b = await beforeAlert(owner)
  const [paper] = b.facts.matters
  const other = (i: number, remind: boolean) => {
    const item = structuredClone(paper!)
    item.id = 'extra' + i
    item.title = (remind ? '论文' : '改期') + i
    item.submission!.assignmentId = item.id
    if (remind) item.due = item.submission!.due = item.due! - 20 + i
    item.submission!.alert = {
      key: item.id,
      timeZone: b.prefs.timeZone,
      advice: '不可传给选时的旧正文',
      ...(remind ? { remindAt: now } : { previous: { due: item.due! + 20, lock: null } }),
    }
    return item
  }
  for (let i = 1; i < count; i++) b.facts.matters.push(other(i, true))
  const changes = Array.from({ length: 4 }, (_, i) => other(count + i, false))
  if (minutes) {
    paper!.submission!.alert!.remindAt = now - minutes
    const initial = memory(b)
    expect(await wake(initial, owner, now - minutes)).toContain('期末论文')
    let { book } = await initial.load(owner)
    for (let t = now - minutes + 1; t <= now; t++) {
      book.facts.matters.push(...changes.splice(0, 4 / minutes))
      book.facts.version++
      const store = memory(book)
      expect(await wake(store, owner, t)).toContain('改期')
      book = (await store.load(owner)).book
    }
    return book
  }
  if (first) b.facts.matters.push(...changes)
  else b.facts.matters.unshift(...changes)
  const store = memory(b)
  await wake(store, owner, now)
  const { book } = await store.load(owner)
  expect(book.state.contacts).toHaveLength(count + 4)
  expect(new Set(book.state.contacts.map((c) => c.batch)).size).toBe(1)
  return book
}

type History = Parameters<DecideFromOptions>[0]['之前的联系']

async function decide(book: Book, at = evening, received = [1], waitForReceipt = false) {
  const store = memory(JSON.parse(JSON.stringify(book)))
  const inputs: History[] = []
  const { contacts } = book.state
  const batchId = contacts[0]!.batch
  if (batchId) {
    const parts = received.map((position) => ({ position, text: contacts[position - 1]!.text }))
    const receipts = parts.length ? [receiptFor({ owner, batch: batchId, parts }, now)] : []
    const load = store.load
    store.load = async (id, query) => {
      const edition = await load(id, query)
      return query
        ? {
            ...edition,
            contactEvidence: invitationEvidence(
              edition.book.state,
              at,
              { [batchId]: receipts },
              {},
            ),
          }
        : edition
    }
  }
  const sent = await wake(store, owner, at, async (_, input) => {
    expect(input).not.toMatch(/不可传给选时|私人回话/)
    const rows: History = JSON.parse(input).之前的联系
    inputs.push(rows)
    return rows.some(
      (r) =>
        r.催交事项 &&
        r.催交事项.本人进度 !== '本人说已提交' &&
        (!waitForReceipt || r.接收距今分钟 === 1 || r.同进度未展开的催交?.最近接收距今分钟 === 1),
    )
      ? { picks: [], reason: '先等提交' }
      : choose()
  })
  expect(inputs).toHaveLength(1)
  return { sent, rows: inputs[0]!, store }
}

it('同一批只收到一份催交，不论收到的是哪一份，仍能按本人偏好暂缓邀请', async () => {
  const book = await batch(true, 12)
  book.facts.wishes = ['刚收到催交就别叫我剪片了，没收到就照常叫我。']
  const none = await decide(book, evening, [], true)
  expect(none.sent).toContain('毕业短片')
  const invited: number[] = []
  for (let i = 1; i <= 12; i++) {
    const { sent, rows } = await decide(book, evening, [i], true)
    expect(rows).toHaveLength(5)
    if (sent) invited.push(i)
  }
  expect(invited).toEqual([])
})

it('只收到改期、催交回执缺失或后来确认，不能把回执缺失当未接收或因补录而追问', async () => {
  const book = await batch(true, 12)
  const { rows, sent } = await decide(book, evening, [13], true)
  expect(sent).toContain('毕业短片')
  expect(rows[0]!.同进度未展开的催交).toEqual({
    份数: 11,
    接收端已接收: 0,
    接收端未接收: 11,
    未核实: 0,
  })
  const store = memory(book)
  let confirmed = false
  const load = store.load
  store.load = async (id, query) => {
    const edition = await load(id, query)
    if (!query) return edition
    const { state } = edition.book
    const batch = state.contacts[0]!.batch!
    const records = [2, 3].map((position) =>
      receiptFor(
        {
          owner,
          batch,
          parts: [{ position, text: state.contacts[position - 1]!.text }],
        },
        now + position - 2,
      ),
    )
    return {
      ...edition,
      contactEvidence: invitationEvidence(
        state,
        query.at,
        confirmed ? { [batch]: records } : {},
        {},
      ),
    }
  }
  const inputs: History[] = []
  const check = (at: number) =>
    wake(store, owner, at, async (_, raw) => {
      inputs.push(JSON.parse(raw).之前的联系)
      return { picks: [], reason: '先等一等' }
    })
  await check(evening)
  expect(inputs[0]![0]!.同进度未展开的催交).toEqual({
    份数: 11,
    接收端已接收: 0,
    接收端未接收: 0,
    未核实: 11,
  })
  confirmed = true
  const { book: saved, revision } = await load(owner)
  saved.state.next = evening + 1
  expect(await store.save(owner, revision, saved)).toBe(true)
  await check(evening + 1)
  expect(inputs).toHaveLength(1)
  const latest = await load(owner)
  latest.book.facts.wishes = ['刚收到催交就稍后再说。']
  latest.book.facts.version++
  latest.book.state.next = evening + 2
  expect(await store.save(owner, latest.revision, latest.book)).toBe(true)
  await check(evening + 2)
  expect(inputs[1]![0]!.同进度未展开的催交).toEqual({
    份数: 11,
    接收端已接收: 2,
    接收端未接收: 9,
    未核实: 0,
    最近接收距今分钟: 2,
  })
})

it.each([true, false])(
  '催交排在四份改期之前=%s，重启后选时仍区分交接、回复和进度',
  async (first) => {
    const book = await batch(first)
    const store = memory(book)
    await receiveByResponsibility(
      store,
      { owner, id: 'direct', focus: 'report', replyToAlert: first ? 1 : 5, text: '谢谢，私人回话' },
      now,
      async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
    )
    const { sent, rows } = await decide((await store.load(owner)).book)
    expect(sent).toBeUndefined()
    expect(rows.filter((r) => r.催交事项)).toMatchObject([
      {
        催交事项: { 本人进度: '未见自报' },
        交接: first ? '接收端已接收' : '接收端未接收',
        直接回复: '已收到',
      },
    ])
    expect(rows.at(-2)).toMatchObject({
      用途: '改期通知',
      交接: '接收端未接收',
      直接回复: '未见记录',
    })
  },
)

it('同批多份作业的进度只取各类最早时限的例子，不把接收记录分给其他催交', async () => {
  const book = await batch(true, 12)
  book.facts.progress = book.facts.matters.slice(2, 10).map((m, i) => ({
    matterId: m.id,
    at: now,
    turn: 'p' + i,
    status: i < 4 ? 'finished' : 'submitted',
    blocks: [],
  }))
  const paper = book.state.contacts.findIndex((c) => c.subjects[0]!.id === 'report') + 1
  expect(paper).toBeGreaterThan(0)
  const { rows, sent } = await decide(book, evening, [paper])
  expect(sent).toBeUndefined()
  expect(rows).toHaveLength(7)
  expect(rows.slice(0, 3)).toMatchObject([
    {
      涉及: ['论文1'],
      催交事项: { 本人进度: '本人说已做完' },
      同进度未展开的催交: { 份数: 3, 接收端未接收: 3 },
    },
    {
      涉及: ['论文5'],
      催交事项: { 本人进度: '本人说已提交' },
      同进度未展开的催交: { 份数: 3, 接收端未接收: 3 },
    },
    {
      涉及: ['论文9'],
      催交事项: { 本人进度: '未见自报' },
      同进度未展开的催交: {
        份数: 3,
        接收端已接收: 1,
        接收端未接收: 2,
        未核实: 0,
        最近接收距今分钟: 1,
      },
      交接: '接收端未接收',
    },
  ])
})

it('上一分钟的催交被四条改期挤出，等本人说已交才在同一空档重新考虑', async () => {
  const { store, sent } = await decide(await batch(true))
  expect(sent).toBeUndefined()
  await receive(
    store,
    { owner, id: '交了', focus: 'report', text: '期末论文交了。' },
    evening + 1,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'report', status: 'submitted' },
    }),
  )
  const later = await decide((await store.load(owner)).book, evening + 1)
  expect(later.rows[0]?.催交事项?.本人进度).toBe('本人说已提交')
  expect(later.sent).toContain('毕业短片')
})

it.each([1, 4] as const)('催交之后连续 %i 分钟改期，恢复后保留各批实际交接', async (minutes) => {
  const book = await batch(true, 1, minutes)
  expect(new Set(book.state.contacts.map((c) => c.batch)).size).toBe(minutes + 1)
  const { rows, sent } = await decide(book)
  expect(sent).toBeUndefined()
  expect(rows[0]).toMatchObject({ 交接: '接收端已接收', 催交事项: { 本人进度: '未见自报' } })
  expect(rows[1]).toMatchObject({ 交接: '未核实', 用途: '改期通知' })
})

it('本人没回复，平台核实已交也能在同一空档重新考虑邀请', async () => {
  const initial = await decide(await batch(false))
  expect(initial.sent).toBeUndefined()
  const { book } = await initial.store.load(owner)
  const paper = book.facts.matters.find((m) => m.id === 'report')!
  paper.done = paper.submission!.submitted = true
  book.facts.version++
  const next = await decide(book, evening + 1)
  expect(next.sent).toContain('毕业短片')
  expect(next.rows.at(-1)?.催交事项).toBeUndefined()
})

it.each(['原约定', '本人重定', '换约'])(
  '%s下按同一份作业回看依据核对是否能带回进度',
  async (mode) => {
    const b = await project(owner)
    b.facts.matters.shift()
    const s = memory(b)
    const rule = { ...coverage, read: null, reminder: { original: '提前提醒', lead: 121 } }
    const add = (event: Parameters<typeof feed>[1]) => feed(s, event, now, owner)
    await add(rule)
    await add(task)
    await add({ ...sample, due: evening + 120, checked: now })
    expect(await wake(s, owner, now)).toContain('期末论文')
    if (mode === '本人重定') {
      const { reminders } = await inboxStatus(s, owner, now)
      expect(
        await changeReminders(
          s,
          owner,
          reminders!,
          [{ matterId: matterId(task), decision: '继续' }],
          now,
        ),
      ).toBe(true)
    }
    if (mode === '换约') await add({ ...rule, revision: 2 })
    const { book } = await s.load(owner)
    book.facts.matters.find((m) => m.id === matterId(task))!.remaining = []
    book.facts.version++
    const { rows } = await decide(book)
    expect(rows[0]?.用途).toBe('临期催交')
    expect(!!rows[0]?.催交事项).toBe(mode === '原约定')
  },
)

it.each(['无批次', '已停联', '已改期', '已到期', '查新失败', '平台已交'])(
  '%s不补入旧催交',
  async (mode) => {
    const book = await batch(true)
    const c = book.state.contacts[0]!
    if (mode === '无批次') for (const row of book.state.contacts) delete row.batch
    if (mode === '已停联') book.facts.stoppedSubmissions = [{ matterId: 'report', chosenAt: now }]
    const item = book.facts.matters[0]!
    if (mode === '已改期') item.due = item.submission!.due = item.due! + 1
    if (mode === '已到期') item.due = item.submission!.due = c.subjects[0]!.due = evening
    if (mode === '查新失败') item.submission!.unavailable = true
    if (mode === '平台已交') item.submission!.submitted = item.done = true
    const { rows, sent } = await decide(book)
    expect(rows).toHaveLength(4)
    expect(rows.every((r) => !r.催交事项)).toBe(true)
    expect(sent).toContain('毕业短片')
  },
)
