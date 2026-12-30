import { expect, it } from 'vitest'
import { confirmContact, openContacts } from '../../src/agent-core/contactInbox'
import { transfer } from '../../src/agent-core/delivery'
import { receiveLegacy as receive } from '../../src/agent-core/durable'
import { reviewSubmissions } from '../../src/agent-core/handoff'
import { runWorker } from '../../src/agent-core/scanner'
import { work, workAt } from '../../src/agent-core/worker'
import { now } from './boundaryDay'
import { late, tomorrow } from './conditions'
import { mixedPlan, scoreDelivery, type Rule, type Trace } from './deliveryAudit'
import { accept, evening, fresh, message, monday } from './direct'
import { blank, coverage, feed, sample, task } from './evidence'
import { experiment, local } from './experiment'
import { owner } from './mixedWeek'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { at } from './week'

// 周一约好询问，周二没有回复。改期登记后插入交接故障，周三再给一次空档。
// 验收窗口固定在原定分钟。后来本人暂停或确认也不算接收端按时拿到。
const plan: Rule[] = [
  ...mixedPlan.slice(0, 4),
  { name: '邀剪片', kind: '静默', from: late, to: tomorrow + 30 },
  { name: '夜间联系', kind: '静默', from: at(2, 23), to: at(3, 7) },
]

it.skipIf(!local).each(['正常', '延迟', '部分接收', '本人确认', '对账中断'])(
  '三天无人回复，后台照办，两晚主动静默，独立核对接收端 · %s',
  async (mode) => {
    const partial = mode === '部分接收' || mode === '本人确认'
    // 事先写明新约定。暂停只影响生态学，首分钟必须安静。本人确认后不再补发。
    const ecology = plan[2]!
    const authorized: Rule[] = plan.flatMap((r): Rule[] => {
      if (r !== ecology || !partial) return [r]
      if (mode === '本人确认') return [{ ...r, kind: '撤销', to: tomorrow + 30 }]
      return [
        { ...r, kind: '静默' },
        { ...r, to: now + 1 },
      ]
    })
    const { db, restart } = await experiment()
    await db.seed(await saved(await setup()))
    const store = db.queuedStore
    const messages: Trace['messages'] = []
    const decisions: number[] = []
    let minute = evening
    const clock = () => minute
    const channel = db.delivery(clock)
    async function advance(until: number) {
      for (let i = 0; i < 48; i++) {
        const next = workAt(await saved(store))
        if (next === null || next > until) return
        minute = Math.max(minute, next)
        const result = await work(store, owner, minute, async (_, input) => {
          expect(JSON.parse(input).选项).toHaveLength(1)
          decisions.push(minute)
          return { picks: [], reason: '本次不打扰' }
        })
        if (result?.kind === 'contact') messages.push({ ...result, at: minute })
      }
      throw Error('未走完三天的后台唤醒')
    }
    await advance(evening)
    await transfer(channel, messages[0]!, clock)
    minute = now
    await move(store, now, [0, 1, 2])
    await advance(now)
    const key = messages[1]!
    if (partial) {
      const { book, revision } = await store.load(owner)
      book.facts.stoppedSubmissions = [{ matterId: ids[1]!, turn: 'pause', until: now + 1 }]
      book.facts.version++
      expect(await store.save(owner, revision, book)).toBe(true)
    }
    if (mode === '对账中断') {
      const finish = async () => {
        throw Error('对账中断')
      }
      await expect(transfer({ ...channel, finish }, key, clock)).rejects.toThrow('对账中断')
    } else if (mode !== '延迟') await transfer(channel, key, clock)

    async function score(through: number, expected = plan) {
      const { received } = await db.log(owner)
      return scoreDelivery(
        plan,
        { state: (await saved(store)).state, messages, reads: [], through },
        received,
        expected,
      )
    }
    const before = await score(now)
    const overview = await reviewSubmissions(store, owner, now)
    expect(overview.today).toEqual([])
    expect(overview.deliveryGaps).toEqual([])
    expect(
      overview.rows
        .filter((r) => r.changeGap)
        .map((r) => r.matterId)
        .sort(),
    ).toEqual((mode === '正常' ? [] : partial ? [ids[0], ids[2]] : [...ids]).sort())
    if (mode !== '正常') {
      expect(overview.text).toContain('改期通知尚未完成交接')
      expect(overview.text).toContain('12-16 22:00')
      expect(overview.text).toContain('12-17 18:00')
      expect(overview.text).not.toMatch(/接收端未收到|催交/)
      if (partial) expect(overview.text).not.toContain('生态学')
    }
    expect(before.reception!.rows.map((r) => r.status)).toEqual([
      '按时',
      ...(mode === '延迟' ? ['漏项', '漏项', '漏项'] : ['按时', partial ? '漏项' : '按时', '按时']),
      '未走完',
      '未走完',
    ])
    if (partial || mode === '对账中断') {
      expect((await db.log(owner)).confirmed[key.batch]).toBeUndefined()
      const page = await openContacts(db.contacts, owner, now)
      if (mode === '本人确认')
        expect(await confirmContact(db.contacts, owner, page.batches[0]!.reference, now)).toBe(now)
      expect((await score(now)).reception).toEqual(before.reception)
    }
    minute++
    if (mode !== '正常') await restart(minute, 'reliable')
    const recovered = await reviewSubmissions(store, owner, minute)
    expect(recovered.rows.some((r) => r.changeGap)).toBe(false)
    expect(recovered.text).not.toContain('改期通知')
    await advance(tomorrow + 30)
    expect(decisions).toEqual([late, tomorrow])
    expect((await db.log(owner)).outbox).toEqual({})
    const result = await score(tomorrow + 30)
    expect(result.backendPassed).toBe(true)
    expect(result.reception!.rows.map((r) => r.status)).toEqual([
      '按时',
      ...(mode === '延迟'
        ? ['迟到', '迟到', '迟到']
        : ['按时', mode === '本人确认' ? '漏项' : partial ? '迟到' : '按时', '按时']),
      '守住',
      '守住',
    ])
    expect(result.reception).toMatchObject({
      repeats: 0,
      extra: Number(mode === '延迟' || mode === '部分接收'),
    })
    expect(result.passed).toBe(mode === '正常' || mode === '对账中断')
    const effective = await score(tomorrow + 30, authorized)
    expect(effective.passed).toBe(mode !== '延迟')
    expect(effective.ledger).toEqual(result.ledger)
    expect(effective.actual).toEqual(result.actual)
    if (partial)
      expect(
        effective.reception!.rows.filter((r) => r.name === ecology.name).map((r) => r.status),
      ).toEqual(mode === '本人确认' ? ['守住'] : ['守住', '按时'])
  },
)

it.skipIf(!local)('两席交接，前一人积压两批，另一人只剩一分钟。接收后中断再重启', async () => {
  const { db, restart } = await experiment()
  const store = db.queuedStore
  await db.seed(await saved(await setup()))
  await work(store, owner, evening, async () => null)
  await move(store, now, [0, 1, 2])
  await work(store, owner, now, async () => null)
  const other = 'reader'
  const book = fresh(other)
  book.prefs.periods[0]!.end = now + 1
  await db.seed(book)
  await receive(store, { ...message, owner: other }, monday, async () => accept)
  await work(store, other, evening, async () => null)
  let minute = now
  const clock = () => minute
  const channel = db.delivery(clock)
  const keys = await channel.pending()
  const slow = keys.filter((k) => k.owner === owner)
  const fast = keys.find((k) => k.owner === other)!
  expect(slow).toHaveLength(2)
  expect(fast).toBeDefined()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const failures: string[] = []
  let started = 0
  await runWorker(db.store, {
    clock,
    concurrency: 2,
    next: async () => false,
    services: () => ({ ask: async () => null }),
    result: () => {
      throw Error('不应交给普通回调')
    },
    failed(id, error) {
      failures.push(String(error))
      if (id === other) release()
    },
    delivery: {
      ...channel,
      pending: async () => [...slow, fast],
      async load(key) {
        if (key.owner === other) return channel.load(key)
        // 如果两个位置都被占用，另一人的窗口会在故障恢复前结束。
        if (++started === 2) {
          minute = now + 1
          release()
        }
        await blocked
        throw Error('暂时离线')
      },
      async finish() {
        throw Error('对账中断')
      },
    },
  })
  expect(failures.sort()).toEqual(['Error: 对账中断', 'Error: 暂时离线', 'Error: 暂时离线'])
  const { received, confirmed } = await db.log(other)
  expect(received[fast.batch]).toMatchObject([{ owner: other, at: now, positions: [1] }])
  expect(confirmed).toEqual({})
  await restart(now + 1, 'reliable')
  expect(await db.log(other)).toEqual({ received, confirmed: received, outbox: {} })
  expect((await db.log(owner)).outbox).toEqual({})
})

it.skipIf(!local)('同批改期明确只有一份未接收，回看只列这份，本人确认后不再突出', async () => {
  const { db } = await experiment()
  await db.seed(await saved(await setup()))
  const store = db.queuedStore
  await work(store, owner, evening, async () => null)
  await move(store, now, [0, 1, 2])
  const message = await work(store, owner, now, async () => null)
  if (message?.kind !== 'contact') throw Error('没有改期消息')
  const { batch } = message
  const d = db.delivery(() => now)
  const { book, revision } = await store.load(owner)
  const parts = [2, 4].map((position) => ({
    position,
    text: book.state.contacts[position - 1]!.text,
  }))
  expect(await d.accept({ owner, batch, parts }, revision, now, [], false)).toBe(true)
  expect(await d.finish({ owner, batch }, revision, (await db.log(owner)).received[batch]!)).toBe(
    true,
  )
  const view = await reviewSubmissions(store, owner, now)
  expect(view.text).toContain('生态学 · 观鸟记录')
  expect(view.text).toContain('接收端未收到改期通知')
  expect(view.text).not.toMatch(/动物学|建筑史|催交/)
  expect(view.rows.every((r) => !r.reminder)).toBe(true)
  expect(await store.load(owner)).toEqual({ book, revision })
  const page = await openContacts(db.contacts, owner, now)
  expect(await confirmContact(db.contacts, owner, page.batches[0]!.reference, now)).toBe(now)
  expect((await reviewSubmissions(store, owner, now)).text).not.toContain('改期通知')
})

it.skipIf(!local).each(['提前关门', '延后应交', '关门仍晚于应交'])(
  '改期仍在交接，只有实际可用的时间缩短才提前列出 · %s',
  async (mode) => {
    const { db } = await experiment()
    await db.seed(blank())
    const store = db.queuedStore
    await feed(store, { ...coverage, read: null })
    await feed(store, task)
    await feed(store, sample)
    const lock = mode === '提前关门' ? at(3, 16) : at(5, 20)
    const due = mode === '延后应交' ? at(5, 18) : sample.due
    await feed(store, { ...sample, checked: now, revision: 2, due, lock }, now)
    const message = await work(store, owner, now, async () => null)
    if (message?.kind !== 'contact') throw Error('没有改期消息')
    expect(message.text).toContain('提交要求有变')
    const view = await reviewSubmissions(store, owner, now)
    expect(view.text.includes('期末论文')).toBe(mode === '提前关门')
    if (mode !== '提前关门') return
    expect(view.text).toContain('12-16 16:00')
    expect(view.text).toContain('12-17 18:00')
    expect(view.text).toContain('12-19 18:00')
    const expired = await reviewSubmissions(store, owner, lock)
    expect(expired.text).toContain('核对入口状态')
    expect(expired.text).not.toContain('改期通知')
    await transfer(
      db.delivery(() => lock),
      message,
      () => lock,
    )
    expect((await db.log(owner)).received).toEqual({})
  },
)
