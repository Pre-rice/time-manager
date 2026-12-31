import { expect, it, vi } from 'vitest'
import { transfer } from '../../src/agent-core/delivery'
import {
  receiveByResponsibility,
  receiveLegacy,
  resume,
  resumeContacts,
  wakeBatch,
  type Store,
} from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { describeAlert, matterId } from '../../src/agent-core/submission'
import { cyclingBook, due } from './contactReview'
import { coverage, feed, sample, task } from './evidence'
import { experiment, local } from './experiment'
import { owner } from './mixedWeek'
import { saved } from './recovery'

const id = matterId(task)
const limit = due + 10

// 对照组在入队前按旧版生成，落库后两组都不允许改写。每份作业只有一次首次提醒。
async function queued(legacy = false) {
  const { db } = await experiment()
  await db.seed(await cyclingBook())
  const store: Store = {
    ...db.queuedStore,
    async save(owner, revision, book, batch) {
      if (legacy && batch) {
        const item = book.facts.matters.find((m) => m.id === id)!
        const contact = book.state.contacts.find((c) => c.batch === batch)!
        expect(contact.reminded).toBe(true)
        delete contact.alertEvidence
        contact.text = describeAlert(item, {
          fresh: true,
          remind: true,
          evidence: undefined,
        })
      }
      return db.queuedStore.save(owner, revision, book, batch)
    },
  }
  const received: string[] = []
  async function send(now: number) {
    const clock = () => now
    const channel = db.delivery(clock)
    for (const key of await channel.pending())
      await transfer(
        {
          ...channel,
          async accept(packet, ...args) {
            const ok = await channel.accept(packet, ...args)
            if (ok) received.push(...packet.parts.map((p) => p.text))
            return ok
          },
        },
        key,
        clock,
      )
  }
  return { store, received, send, db }
}

it.skipIf(!local).each(['同伴代交', '已有回执', '入口提前', '明确停联'])(
  '接收端比较新旧提醒，分别核对联系次数、语气、时限和成本 · %s',
  async (scene) => {
    for (const legacy of [true, false]) {
      const { store, received, send, db } = await queued(legacy)
      const ask = vi.fn(async (_system: string, input: string) => {
        const data = JSON.parse(input)
        if (data.约定) return { parts: [{ quote: data.本人原话, voice: '陈述' }] }
        if (data.提醒清单) return { items: [{ id: 1, effect: '无变更' }] }
        return { date: false, scope: 'current', follow: { kind: 'none' } }
      })
      const changed = scene === '入口提前'
      const stopped = scene === '明确停联'
      if (changed) {
        await feed(
          store,
          { ...coverage, revision: 2, reminder: { original: '提前一小时提醒', lead: 60 } },
          due,
        )
        await feed(store, { ...sample, lock: limit, checked: due, revision: 2 }, due)
      }
      expect(await wakeBatch(store, owner, due, ask)).toBeDefined()
      const original = (await saved(store)).state.contacts.at(-1)!
      if (stopped) {
        const { reminders } = await inboxStatus(store, owner, due + 1)
        expect(
          await changeReminders(
            store,
            owner,
            reminders!,
            [{ matterId: id, decision: '停止' }],
            due + 1,
          ),
        ).toBe(true)
      } else if (!changed) {
        const text =
          scene === '同伴代交'
            ? '学术写作的期末论文，组长刚才帮我们这组交上去了。'
            : '期末论文那边我已经看见回执了，页面好像还没刷新。'
        await receiveByResponsibility(
          store,
          { owner, id: 'a', text, focus: 'project' },
          due + 1,
          async () => null,
        )
        await send(due + 1)
        expect(received).toEqual([])
        await resumeContacts(store, owner, due + 2, ask)
        await resume(store, owner, due + 3, ask)
        const book = await saved(store)
        expect(book.inbox).toEqual([])
        expect(book.facts.progress ?? []).toEqual([])
      }
      // 同一状态又查过一次。原批次不冒用新时间，也不能由此追加一次提醒。
      await feed(
        store,
        { ...sample, ...(changed && { lock: limit }), checked: due + 4, revision: 3 },
        due + 4,
      )
      await send(due + 4)
      await wakeBatch(store, owner, due + 5, ask)
      await send(due + 5)
      expect(ask).toHaveBeenCalledTimes(changed || stopped ? 0 : 3)
      expect((await saved(store)).school!.attempts).toEqual([])
      expect((await db.log(owner)).outbox).toEqual({})
      expect(received).toEqual(stopped ? [] : [original.text])
      if (stopped) continue
      const text = received[0]!
      expect(text).toContain('2026-12-17 18:00')
      expect(text).not.toMatch(/你还没交|你未提交|提交失败/)
      if (changed) {
        expect(text).toContain('2026-12-15 10:10')
        expect(text).toContain('原定入口关闭时间为 2026-12-19 18:00')
      }
      if (legacy) expect(text).toContain('记得留出上传的时间')
      else {
        expect(text).not.toMatch(/快到|上传|请先|留出|重交/)
        const stamp = changed ? '2026-12-15 10:00' : '2026-12-14 15:00'
        expect(text).toContain(stamp + ' 查阅 eLearning 时，提交状态为「未提交」。')
        if (changed) expect(text).toContain('提交入口于 2026-12-15 10:10 关闭，早于应交时间')
      }
    }
  },
)

it.skipIf(!local).each(['冲突', '最晚起点'])(
  '与%s同批，延迟交接只发仍能独立核实的提醒',
  async (mode) => {
    const { store, received, send } = await queued()
    const { book, revision } = await store.load(owner)
    book.facts.startWarning = {
      original: '排不下就说',
      timeZone: book.prefs.timeZone,
      onConflict: true,
    }
    const minutes = mode === '冲突' ? 180 : 10
    book.facts.windows = [{ start: due, end: limit }]
    book.facts.bookings = []
    book.facts.matters.find((m) => m.id === id)!.remaining = [{ id: 'write', minutes }]
    expect(await store.save(owner, revision, book)).toBe(true)
    await feed(store, { ...sample, revision: 2, due: limit, checked: due }, due)
    const batch = await wakeBatch(store, owner, due)
    expect(batch?.text).toContain(minutes + ' 分钟')
    expect(batch?.text.match(/应交时间为/g)).toHaveLength(1)
    const part = (await saved(store)).state.contacts.find((c) => c.reminded)!
    expect(part.text).toContain('查阅 eLearning 时')
    expect(part.text).toContain('2026-12-15 10:10')
    await send(due + 1)
    expect(received).toEqual([part.text])
  },
)

it.skipIf(!local).each(['已交', '改期', '过期', '撤权', '无法查新'])(
  '保留原核实时间不能让失效的提醒交出 · %s',
  async (scene) => {
    const { store, received, send, db } = await queued()
    expect(await wakeBatch(store, owner, due)).toBeDefined()
    const now = due + 1
    if (scene === '已交' || scene === '改期')
      await feed(
        store,
        {
          ...sample,
          revision: 2,
          checked: now,
          ...(scene === '已交' ? { submitted: true } : { lock: limit }),
        },
        now,
      )
    if (scene === '撤权')
      await feed(store, { ...coverage, revision: 2, read: null, warn: null }, now)
    if (scene === '无法查新') await feed(store, { ...task, revision: 2 }, now)
    await send(scene === '过期' ? sample.due : now)
    expect(received).toEqual([])
    expect((await db.log(owner)).outbox).toEqual({})
  },
)

it
  .skipIf(!local)
  .each([
    '立即交接',
    '晚一分钟',
    '同状态查新',
    '再次确认',
    '平台确认',
    '本人更正',
    '停止提醒',
    '已关门',
  ])('本人说已经交了，随后关门提前且平台记录不同 · %s', async (scene) => {
  const { store, received, send } = await queued()
  async function report(turn: string, at: number, retract = false) {
    const follow = retract
      ? { kind: 'retract', restore: false }
      : { kind: 'report', status: 'submitted' }
    const result = await receiveLegacy(
      store,
      { owner, id: turn, focus: id, text: retract ? '说错了，还没交。' : '我交了。' },
      at,
      async () => ({ date: false, scope: 'current', follow }),
    )
    expect(result.outcome.kind).toBe(follow.kind)
  }
  await report('mine', due - 3)
  await feed(
    store,
    { ...coverage, read: null, revision: 2, reminder: { original: '提前一小时提醒', lead: 60 } },
    due - 2,
  )
  const changed = { ...sample, lock: limit, checked: due, revision: 2 }
  await feed(store, changed, due)
  const batch = await wakeBatch(store, owner, due)
  expect(batch?.text).toContain('提交要求有变')
  expect(batch?.text).toContain('核对时 eLearning 仍显示未提交')
  expect((await saved(store)).state.contacts.at(-1)).toMatchObject({
    reminded: false,
    mismatch: 'mine',
  })
  const now = due + 1
  if (scene === '同状态查新' || scene === '平台确认')
    await feed(
      store,
      { ...changed, checked: now, revision: 3, submitted: scene === '平台确认' },
      now,
    )
  if (scene === '再次确认' || scene === '本人更正') await report('again', now, scene === '本人更正')
  if (scene === '停止提醒') {
    const { reminders } = await inboxStatus(store, owner, now)
    expect(
      await changeReminders(store, owner, reminders!, [{ matterId: id, decision: '停止' }], now),
    ).toBe(true)
  }
  await send(scene === '立即交接' ? due : scene === '已关门' ? limit : now)
  await send(limit)
  const expected = ['立即交接', '晚一分钟', '同状态查新'].includes(scene)
  expect(received).toEqual(expected ? [batch!.text] : [])
  if (expected) expect(received[0]).not.toMatch(/留出|上传|请先核实|查阅 eLearning 时/)
})
