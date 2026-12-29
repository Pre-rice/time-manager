import { expect, it } from 'vitest'
import { confirmContact, openContacts } from '../../src/agent-core/contactInbox'
import { transfer } from '../../src/agent-core/delivery'
import { work, workAt } from '../../src/agent-core/worker'
import { now } from './boundaryDay'
import { late, tomorrow } from './conditions'
import { mixedPlan, scoreDelivery, type Rule, type Trace } from './deliveryAudit'
import { evening } from './direct'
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
