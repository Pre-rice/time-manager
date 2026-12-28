import { onTestFinished, it, expect, vi, describe } from 'vitest'
import {
  invitationEvidence,
  receiptFor,
  transfer,
  type Delivery,
} from '../../src/agent-core/delivery'
import { runWorker } from '../../src/agent-core/scanner'
import { receiveByResponsibility, wake, schedule, type Store } from '../../src/agent-core/durable'
import { advance, choose, late, project, tomorrow } from './conditions'
import { reviewInitiative, editInitiative } from '../../src/agent-core/timingReview'
import { sameNight, later, beforeAlert } from './invitationContext'
import { confirmContact, openContacts } from '../../src/agent-core/contactInbox'
import {
  changeReminders,
  inboxStatus,
  reviewSubmissions,
  stopPreparation,
} from '../../src/agent-core/handoff'
import { checkpoint } from './checkpoint'
import { experiment, local } from './experiment'
import { move, setup } from './sharedDays'
import { evening, memory, monday } from './direct'
import { commissioned } from './projectReturn'
import { advancePreparation, choose as prepareDecision, proof, readGuide } from './preparation'
import { blank, coverage, feed, sample, task } from './evidence'
import { ids } from './reminderClarification'
import { feedbackModel } from './responsibilityCases'
import { scan as scanSchool } from './schoolList'
import { at } from './week'

function withQueue(store: Store, channel: Delivery): Store {
  return {
    ...store,
    save: (id, rev, book, batch) =>
      batch ? channel.enqueue(id, rev, book, batch) : store.save(id, rev, book),
  }
}

async function changedCourses() {
  const s = await setup()
  await wake(s, 'student', evening)
  await move(s, evening + 1, [0, 1, 2])
  return (await s.load('student')).book
}

async function pendingBatch() {
  const test = await experiment()
  const { db } = test
  const owner = 'student'
  const clock = () => evening + 1
  await db.seed(await changedCourses())
  const failed = vi.fn()
  const result = vi.fn()
  await runWorker(db.store, {
    clock,
    next: async () => false,
    concurrency: 1,
    services: () => ({ ask: async () => null }),
    delivery: {
      ...db.delivery(clock),
      accept: async () => {
        throw Error('模拟接收端离线')
      },
    },
    result,
    failed,
  })
  const [key] = await db.delivery(clock).pending()
  expect(failed).toHaveBeenCalledExactlyOnceWith(owner, Error('模拟接收端离线'), key!.batch)
  expect(result).not.toHaveBeenCalled()
  return { ...test, key: key! }
}

it('同批其他分项已收到，不能算邀请已收到。跨账号、正文变动和未来的确认无法核实', async () => {
  const owner = 'student'
  const book = await sameNight(owner)
  book.state.next = evening
  const store = memory(book)
  await wake(store, owner, evening, choose)
  const { state } = (await store.load(owner)).book
  const first = state.contacts[0]!
  const batch = first.batch!
  state.contacts.push({ batch, at: evening, text: '同批其他消息', subjects: [] })
  const packet = { owner, batch, parts: [{ position: 2, text: '同批其他消息' }] }
  const evidence = (id = owner) =>
    invitationEvidence(
      state,
      later,
      { [batch]: [receiptFor({ ...packet, owner: id }, evening)] },
      { [batch]: later + 1 },
    )
  expect(evidence().get(1)).toEqual({
    delivery: { status: '接收端未接收' },
    acknowledged: undefined,
  })
  expect(evidence().get(2)?.delivery).toEqual({ status: '接收端已接收', at: evening })
  expect(evidence('另一人').get(1)?.delivery.status).toBe('未核实')
  state.contacts[1]!.text = '变更过的内容'
  expect(evidence().get(1)?.delivery.status).toBe('未核实')
  for (let i = 0; i < 4; i++)
    state.contacts.push({ at: evening, text: '其他联系', subjects: [], batch: 'other' + i })
  expect([...evidence().keys()].sort()).toEqual([1, 3, 4, 5, 6])
})

describe.skipIf(!local)('隔离库可靠交接', () => {
  it.each(['正常接收', '站内确认', '已接收未对账', '离线', '静默', '未接收'] as const)(
    '周二催交，周三回看，周四到期前接手：%s',
    async (mode) => {
      const { db, store, name } = await experiment()
      const other = checkpoint(name)
      onTestFinished(() => other.pool.end())
      const owner = 'student'
      await db.seed(blank())
      await feed(store, {
        ...coverage,
        read: null,
        reminder: { original: '提前两天提醒', lead: 2880 },
      })
      await feed(store, task)
      await feed(store, sample)
      const start = sample.due - 2880
      let now = start
      const clock = () => now
      const d = db.delivery(clock)
      const queue = withQueue(store, d)
      await wake(queue, owner, now)
      const [key] = await d.pending()
      expect(key).toBeDefined()
      if (mode === '正常接收') await transfer(d, key!, clock)
      if (mode === '已接收未对账') {
        const fail = async () => {
          throw Error('对账中断')
        }
        await expect(transfer({ ...d, finish: fail }, key!, clock)).rejects.toThrow('对账中断')
      }
      now = at(3, 9)
      if (mode === '站内确认') {
        const page = await openContacts(other.contacts, owner, now)
        await confirmContact(other.contacts, owner, page.batches[0]!.reference, now)
        await transfer(d, key!, clock)
      }
      if (mode === '静默') {
        const { book, revision } = await other.store.load(owner)
        book.facts.quietUntil = sample.due
        book.facts.version++
        await other.store.save(owner, revision, book)
        await transfer(d, key!, clock)
      }
      if (mode === '未接收') {
        // 模拟交接入口明确结清为空，同一批没有任何分项交出。
        const { revision } = await store.load(owner)
        expect(await d.finish(key!, revision, [])).toBe(true)
      }
      const before = await db.log(owner)
      const original = await store.load(owner)
      const view = await reviewSubmissions(other.store, owner, now)
      expect(view.today).toEqual([])
      expect(view.rows).toEqual((await inboxStatus(store, owner, now)).submissions)
      expect(view.rows[0]!.reminder).toMatchObject({
        recordedAt: start,
        delivery:
          mode === '正常接收'
            ? { status: '接收端已接收', at: start }
            : { status: ['站内确认', '未接收'].includes(mode) ? '接收端未接收' : '未核实' },
        acknowledged: mode === '站内确认',
        replied: false,
      })
      const gap = !['正常接收', '站内确认'].includes(mode)
      expect(view.deliveryGaps).toHaveLength(gap ? 1 : 0)
      if (gap) {
        expect(view.text).toContain('期末论文')
        expect(view.text).toContain('还剩 33 小时')
        expect(view.text).toContain(mode === '未接收' ? '接收端未收到' : '无法确认接收端是否收到')
      }
      expect(await store.load(owner)).toEqual(original)
      expect(await db.log(owner)).toEqual(before)
      now = sample.due - 30
      await wake(queue, owner, now)
      const last = await reviewSubmissions(other.store, owner, now)
      expect(last.text.match(/期末论文/g)).toHaveLength(1)
      if (gap) expect(last.text).toContain('还剩 30 分钟')
      expect((await store.load(owner)).book.state.contacts).toHaveLength(1)
      await transfer(d, key!, clock)
      const log = await db.log(owner)
      const received = Object.values(log.received).flat()
      expect(received).toHaveLength(['正常接收', '已接收未对账', '离线'].includes(mode) ? 1 : 0)
      if (received.length) {
        const after = await reviewSubmissions(other.store, owner, now)
        expect(after.deliveryGaps).toEqual([])
        expect(after.today[0]!.reminder!.delivery).toEqual({
          status: '接收端已接收',
          at: mode === '离线' ? now : start,
        })
      }
      now = sample.due
      await transfer(d, key!, clock)
      expect((await db.log(owner)).outbox).toEqual({})
      const expired = await reviewSubmissions(other.store, owner, now)
      expect(expired.rows[0]!.reminder).toBeUndefined()
      expect(expired.deliveryGaps).toEqual([])
    },
  )

  it('交出前一刻收到直接回复，判断中断暂缓，恢复后只交同批另一份', async () => {
    const { db, store, name } = await experiment()
    const second = checkpoint(name)
    onTestFinished(() => second.pool.end())
    const owner = 'student'
    await db.seed(blank())
    await feed(store, {
      ...coverage,
      read: null,
      reminder: { original: '提前两天提醒', lead: 2880 },
    })
    for (const [assignmentId, title] of [
      ['344', '观鸟记录'],
      ['345', '读书笔记'],
    ] as const) {
      await feed(store, {
        ...task,
        assignmentId,
        title,
        exam: { ...task.exam, examId: assignmentId },
      })
      await feed(store, { ...sample, assignmentId })
    }
    let now = sample.due - 2880
    const clock = () => now
    const d = db.delivery(clock)
    await wake(withQueue(store, d), owner, now)
    const [key] = await d.pending()
    now = at(3, 9)
    const page = await reviewSubmissions(second.store, owner, now)
    expect(page.deliveryGaps).toHaveLength(2)
    const reference = page.deliveryGaps[0]!.reminder!.reference
    const reply = { ...reference, id: 'r', conversation: 'main', text: '观鸟记录的提醒收到了。' }
    let first = true
    const accept: Delivery['accept'] = async (...args) => {
      if (first) {
        first = false
        await expect(
          receiveByResponsibility(second.store, reply, now, async () => {
            throw Error('判断中断')
          }),
        ).rejects.toThrow('判断中断')
      }
      return d.accept(...args)
    }
    await transfer({ ...d, accept }, key!, clock)
    expect(first).toBe(false)
    expect((await store.load(owner)).book.inbox).toHaveLength(1)
    expect((await db.log(owner)).received).toEqual({})
    const interrupted = await reviewSubmissions(second.store, owner, now)
    expect(interrupted.deliveryGaps.map((r) => r.title)).toEqual(['学术写作 · 读书笔记'])
    expect(interrupted.rows[0]!.reminder?.replied).toBe(true)
    now++
    await receiveByResponsibility(
      second.store,
      reply,
      now,
      feedbackModel(reply.text, '收到了', true),
    )
    expect((await store.load(owner)).book.inbox).toHaveLength(0)
    await transfer(d, key!, clock)
    const result = await reviewSubmissions(second.store, owner, now)
    expect(result.rows.map((r) => r.reminder?.replied)).toEqual([true, false])
    expect(result.rows.map((r) => r.reminder?.acknowledged)).toEqual([false, false])
    expect(result.rows.map((r) => r.platform)).toEqual(['未提交', '未提交'])
    expect((await db.log(owner)).received[key!.batch]?.flatMap((r) => r.positions)).toEqual([2])
    expect(result.deliveryGaps).toEqual([])
    expect(result.rows.map((r) => r.reminder?.delivery.status)).toEqual([
      '接收端未接收',
      '接收端已接收',
    ])
  })

  it.each([
    ['无关课程更新', [1, 2]],
    ['资料撤权', [1]],
    ['撤回转达', [1]],
    ['本人叫停准备', [1]],
    ['改动未引用的原文', [1]],
    ['实验报告完成', [2]],
    ['实验报告改名', [2]],
    ['新增进度', [2]],
    ['改约询问', [2]],
    ['静默', []],
    ['本人发来新话', []],
    ['跨分钟', [1]],
    ['旧存档', []],
    ['两次无关课程更新', [1, 2]],
    ['五次无关课程更新', [1, 2]],
    ['多次改课后跨分钟', [1]],
    ['撤权后原样恢复', [1]],
    ['完结后原样恢复', [2]],
    ['改约后原样恢复', [2]],
    ['原文更正后原样恢复', [1]],
    ['静默后原样恢复', []],
    ['无连续记录', []],
    ['连续记录过期', []],
    ['资料误用询问记录', [1]],
  ] as const)('询问和资料同批，接收前%s，只交出仍可核实的分项', async (mode, expected) => {
    const owner = 'student'
    const { db, store, name, restart } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const start = monday + 5
    let now = start
    const clock = () => now
    const channel = db.delivery(clock)
    const prepared = await commissioned(owner)
    await advancePreparation(prepared, owner, prepareDecision, readGuide, start - 1)
    const { book } = await prepared.load(owner)
    book.facts.matters.push({
      id: 'lab',
      title: '实验报告',
      due: start + 120,
      remaining: [],
      done: false,
    })
    book.facts.checkIns = [
      {
        id: 'q',
        matterId: 'lab',
        original: '问实验报告',
        topic: 'finished',
        stop: 'finished',
        start,
        end: start + 30,
      },
    ]
    book.facts.version++
    schedule(book, start, true)
    await db.seed(book)
    const message = await wake({ ...store, save: channel.enqueue }, owner, start)
    expect(message).toContain('实验报告')
    expect(message).toContain(proof)
    const [key] = await channel.pending()
    const pending = (await openContacts(db.contacts, owner, now)).batches[0]!
    expect(pending.parts.map((p) => p.delivery.status)).toEqual(['未核实', '未核实'])
    let changed = false
    const accept: typeof channel.accept = async (...args) => {
      if (changed) return channel.accept(...args)
      changed = true
      const { book: b, revision } = await other.store.load(owner)
      const lab = b.facts.matters.find((m) => m.id === 'lab')!
      if (mode === '无关课程更新')
        b.facts.matters.push({
          id: 'other',
          title: '体育',
          due: null,
          remaining: null,
          done: false,
        })
      if (mode === '资料撤权') b.facts.grants = []
      if (mode === '撤回转达') b.preparations![0]!.notify = false
      if (mode === '改动未引用的原文') b.preparations![0]!.evidence[0]!.text = '今年流程有变'
      if (mode === '实验报告完成') lab.done = true
      if (mode === '实验报告改名') lab.title = '实习报告'
      if (mode === '新增进度')
        b.facts.progress = [
          { matterId: 'lab', turn: '报告', at: now, status: 'finished', blocks: [] },
        ]
      if (mode === '改约询问')
        b.facts.checkIns = [{ ...book.facts.checkIns![0]!, id: 'later', start: start + 8 }]
      if (mode === '静默') b.facts.quietUntil = now + 5
      if (mode === '跨分钟') now++
      if (mode === '旧存档') for (const c of b.state.contacts) delete c.deliveryBasis
      if (mode.endsWith('原样恢复')) {
        const restored = structuredClone(b)
        if (mode === '撤权后原样恢复') b.facts.grants = []
        if (mode === '完结后原样恢复') lab.done = true
        if (mode === '改约后原样恢复')
          b.facts.checkIns = [{ ...book.facts.checkIns![0]!, id: 'later', start: start + 8 }]
        if (mode === '原文更正后原样恢复') b.preparations![0]!.evidence[0]!.text = '办理流程已取消'
        if (mode === '静默后原样恢复') b.facts.quietUntil = now + 5
        b.facts.version++
        expect(await other.store.save(owner, revision, b)).toBe(true)
        restored.facts.version += 2
        expect(await other.store.save(owner, revision + 1, restored)).toBe(true)
      } else if (
        [
          '两次无关课程更新',
          '五次无关课程更新',
          '多次改课后跨分钟',
          '无连续记录',
          '连续记录过期',
          '资料误用询问记录',
        ].includes(mode)
      ) {
        const count = mode === '五次无关课程更新' ? 5 : 2
        for (let i = 0; i < count; i++) {
          b.facts.matters.push({
            id: 'other' + i,
            title: '体育' + i,
            due: null,
            remaining: null,
            done: false,
          })
          b.facts.version++
          expect(await other.store.save(owner, revision + i, b)).toBe(true)
        }
        if (mode === '多次改课后跨分钟') now++
      } else if (mode === '本人叫停准备') {
        const form = (await inboxStatus(other.store, owner, now)).preparations[0]!.stop!
        expect(await stopPreparation(other.store, owner, form, now)).toBe(true)
      } else if (mode === '本人发来新话') {
        await receiveByResponsibility(
          other.store,
          { owner, id: 'new', text: '都先别发了。' },
          now,
          async () => null,
        )
      } else {
        b.facts.version++
        expect(await other.store.save(owner, revision, b)).toBe(true)
      }
      if (mode === '五次无关课程更新' || mode === '撤权后原样恢复') {
        // 新进程只读数据库，接收成功立刻退出。旧进程此后不能重复交出。
        await restart(now, 'exitReceived')
        expect((await db.log(owner)).received[key!.batch]!.flatMap((r) => r.positions)).toEqual(
          expected,
        )
      }
      return channel.accept(...args)
    }
    const load: typeof channel.load = async (key) => {
      const snapshot = await channel.load(key)
      if (mode === '无连续记录' && snapshot) delete snapshot.continuity
      if (mode === '连续记录过期' && snapshot?.continuity) snapshot.continuity.revision--
      if (mode === '资料误用询问记录' && snapshot?.continuity)
        snapshot.continuity.parts[2] = snapshot.continuity.parts[1]!
      return snapshot
    }
    await transfer({ ...channel, accept, load }, key!, clock)
    await transfer(other.delivery(clock), key!, clock)
    const log = await db.log(owner)
    expect(changed).toBe(true)
    expect(log.outbox).toEqual({})
    expect(log.confirmed[key!.batch]!.flatMap((r) => r.positions)).toEqual(expected)
    expect(log.received[key!.batch] ?? []).toEqual(log.confirmed[key!.batch])
    const closed = (await openContacts(other.contacts, owner, now)).batches[0]!
    expect(closed.parts.map((p) => p.delivery)).toEqual(
      [1, 2].map((n) =>
        expected.some((p) => p === n)
          ? { status: '接收端已接收', at: now }
          : { status: '接收端未接收' },
      ),
    )
    expect(closed.seenAt).toBeNull()
    if (mode === '无关课程更新')
      expect(await confirmContact(other.contacts, owner, pending.reference, now)).toBe(now)
    if (['资料撤权', '撤回转达', '改动未引用的原文', '本人叫停准备'].includes(mode)) {
      expect(closed.parts[1]!.text).not.toContain(proof)
      expect(await confirmContact(other.contacts, owner, pending.reference, now)).toBeUndefined()
    }
  })
  it.each(['未回复', '先回复', '晚回复', '只说谢谢', '今晚安静', '回复也等'])(
    '日程临时切开，双连接竞争，按接收端记录检查两晚的邀请，%s',
    async (mode) => {
      const owner = 'student'
      const { db, store, name } = await experiment()
      const other = checkpoint(name)
      onTestFinished(() => other.pool.end())
      const book = await sameNight(owner)
      book.facts.wishes = [
        mode === '回复也等' ? '今晚回了也明天再说' : '今晚先等我回复，回了可以再叫我',
      ]
      book.facts.windows = [
        { start: evening, end: later + 30 },
        { start: tomorrow, end: tomorrow + 30 },
      ]
      book.state.next = evening
      await db.seed(book)
      const calls: number[] = []
      async function tick(now: number, connection = db) {
        const clock = () => now
        const failed = vi.fn()
        await runWorker(connection.store, {
          clock,
          next: async () => false,
          concurrency: 1,
          delivery: connection.delivery(clock),
          failed,
          result: vi.fn(),
          services: () => ({
            ask: async (_, input) => {
              calls.push(now)
              const { 上次主动邀请: previous, 本人原话: wishes } = JSON.parse(input)
              if (previous) expect(previous.交接).toBe('接收端已接收')
              if (
                !previous ||
                now === tomorrow ||
                (wishes[0] === '今晚先等我回复，回了可以再叫我' && previous.直接回复 === '已收到')
              )
                return choose()
              return { picks: [], reason: '本轮暂缓' }
            },
          }),
        })
        expect(failed).not.toHaveBeenCalled()
      }
      await tick(evening)
      const { book: b, revision } = await store.load(owner)
      b.facts.version++
      b.facts.bookings = [{ start: evening + 30, end: later }]
      schedule(b, evening + 1, true)
      expect(await store.save(owner, revision, b)).toBe(true)
      const respond = async (now: number) =>
        receiveByResponsibility(
          store,
          {
            owner,
            id: 'r' + now,
            text: '谢谢',
            focus: 'film',
            ...(mode !== '只说谢谢' && { replyToInvitation: b.state.contacts[0]!.invitation! }),
          },
          now,
          async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
        )
      if (mode === '先回复') await respond(evening + 1)
      await tick(evening + 1)
      await tick(later, other)
      if (mode === '今晚安静') {
        const view = await reviewInitiative(store, owner, null, later)
        expect(
          await editInitiative(store, owner, view!, { mode: 'quiet', until: tomorrow }, later),
        ).toBe(true)
      }
      if (!['未回复', '先回复'].includes(mode)) await respond(later + 1)
      await Promise.all([tick(later + 1), tick(later + 1, other)])
      if (mode === '回复也等') {
        await respond(later + 2)
        await tick(later + 2)
      }
      await tick(tomorrow, other)
      const log = await db.log(owner)
      expect(log.outbox).toEqual({})
      expect(log.confirmed).toEqual(log.received)
      const second = mode === '先回复' ? later : mode === '晚回复' ? later + 1 : tomorrow
      const events = Object.values(log.received)
        .flat()
        .sort((a, b) => a.at - b.at)
      expect(events.map((e) => [e.at, e.positions])).toEqual([
        [evening, [1]],
        [second, [2]],
      ])
      expect(calls).toEqual([
        evening,
        later,
        ...(['晚回复', '回复也等'].includes(mode) ? [later + 1] : []),
        ...(second === tomorrow ? [tomorrow] : []),
      ])
    },
  )
  it.each(['提前收到', '选时前', '接收未对账', '判断中', '交出前'])(
    '18:25 的询问延迟到达，19 点不在刚接收后追加可选邀请，%s',
    async (mode) => {
      const { db, store, name } = await experiment()
      const other = checkpoint(name)
      onTestFinished(() => other.pool.end())
      const owner = 'student'
      const book = await project(owner)
      let now = evening - 35
      const clock = () => now
      const channel = db.delivery(clock)
      const delayed = other.delivery(clock)
      const queue = withQueue(store, channel)
      book.facts.checkIns = [
        {
          id: 'q',
          matterId: book.facts.matters[0]!.id,
          original: '问我论文写完没',
          topic: 'finished',
          stop: 'finished',
          start: now,
          end: evening + 5,
        },
      ]
      book.facts.version++
      book.state.next = now
      await db.seed(book)
      await advance(queue, owner, now, now)
      const [key] = await channel.pending()
      now = mode === '提前收到' ? evening - 20 : evening
      const deliver = () => transfer(delayed, key!, clock)
      if (mode === '选时前' || mode === '提前收到') await deliver()
      if (mode === '接收未对账')
        await expect(
          transfer(
            {
              ...delayed,
              finish: async () => {
                throw Error('接收端已收，发送端中断')
              },
            },
            key!,
            clock,
          ),
        ).rejects.toThrow('发送端中断')
      now = evening
      const ask = vi.fn(async (_: string, input: string) => {
        if (mode === '判断中') await deliver()
        if (mode === '提前收到')
          expect(JSON.parse(input).之前的联系[0]).toMatchObject({
            接收距今分钟: 20,
            用途: '约定询问',
          })
        return choose()
      })
      const text = await wake(queue, owner, now, ask)
      expect(ask).toHaveBeenCalledTimes(['选时前', '接收未对账'].includes(mode) ? 0 : 1)
      if (mode === '提前收到' || mode === '交出前') {
        expect(text).toContain('毕业短片')
        const invite = (await channel.pending()).find((k) => k.batch !== key!.batch)!
        await transfer(
          {
            ...channel,
            accept: async (...args) => {
              if (mode === '交出前') await deliver()
              return channel.accept(...args)
            },
          },
          invite,
          clock,
        )
      } else expect(text).toBeUndefined()
      await deliver()
      const log = await db.log(owner)
      expect(log.outbox).toEqual({})
      expect(
        Object.values(log.received)
          .flat()
          .map((r) => r.at)
          .sort(),
      ).toEqual(mode === '提前收到' ? [evening - 20, evening] : [evening])
      expect(log.received[key!.batch]![0]!.positions).toEqual([1])
      if (mode === '选时前' || mode === '判断中' || mode === '接收未对账')
        expect(await wake(queue, owner, late, choose)).toContain('毕业短片')
    },
  )
  it.each([
    ['正常接收', '接收端已接收', '未见记录'],
    ['已接收并确认', '接收端已接收', '已确认'],
    ['站内确认', '接收端未接收', '已确认'],
    ['关闭', '接收端未接收', '未见记录'],
    ['未结清', '未核实', '未见记录'],
  ] as const)(
    '催交后一分钟，选时看到与站内回看一致的交接和本人确认，%s',
    async (mode, delivery, seen) => {
      const { db, store } = await experiment()
      const owner = 'student'
      const b = await beforeAlert(owner)
      let now = evening - 1
      const clock = () => now
      const channel = db.delivery(clock)
      await db.seed(b)
      const queue = withQueue(store, channel)
      await advance(queue, owner, now, now)
      const [key] = await channel.pending()
      if (mode === '正常接收' || mode === '已接收并确认') await transfer(channel, key!, clock)
      if (mode === '已接收并确认' || mode === '站内确认') {
        const page = await openContacts(db.contacts, owner, now)
        expect(await confirmContact(db.contacts, owner, page.batches[0]!.reference, now)).toBe(now)
      }
      now++
      if (mode === '关闭' || mode === '站内确认') await transfer(channel, key!, clock)
      const page = await openContacts(db.contacts, owner, now)
      expect(page.batches[0]!.parts[0]!.delivery.status).toBe(delivery)
      const prompts: string[] = []
      await wake(queue, owner, now, async (_, input) => {
        prompts.push(input)
        return { picks: [], reason: '暂缓' }
      })
      expect(prompts).toHaveLength(1)
      const input = prompts[0]!
      const [previous] = JSON.parse(input).之前的联系
      expect(previous).toMatchObject({ 用途: '临期催交', 交接: delivery, 本人确认: seen })
      expect(previous.接收距今分钟).toBe(delivery === '接收端已接收' ? 1 : undefined)
      expect(input).not.toContain(key!.batch)
      expect(input).not.toContain('内部版本')
      // 对账或本人确认本身不能触发同一空档再问。
      if (mode === '未结清') await transfer(channel, key!, clock)
      await confirmContact(db.contacts, owner, page.batches[0]!.reference, now)
      await wake(queue, owner, now + 1, async (_, text) => {
        prompts.push(text)
        return choose()
      })
      expect(prompts).toHaveLength(1)
    },
  )
  it.each(['已接收', '已关闭', '已确认', '未结清', '接收后未结清'])(
    '次段空档只报告可核对的交接与本人确认，%s',
    async (mode) => {
      const { db, store, name } = await experiment()
      const owner = 'student'
      const book = await sameNight(owner)
      book.state.next = evening
      await db.seed(book)
      let at = evening
      const clock = () => at
      const channel = db.delivery(clock)
      const queue = withQueue(store, channel)
      expect(await wake(queue, owner, evening, choose)).toContain('毕业短片')
      const [key] = await channel.pending()
      if (mode === '已确认') {
        const contacts = await openContacts(db.contacts, owner, evening)
        await confirmContact(db.contacts, owner, contacts.batches[0]!.reference, evening)
      }
      if (mode === '已关闭') at++
      if (mode === '接收后未结清')
        await expect(
          transfer(
            {
              ...channel,
              finish: async () => {
                throw Error('未结清')
              },
            },
            key!,
            clock,
          ),
        ).rejects.toThrow('未结清')
      else if (mode !== '未结清') await transfer(channel, key!, clock)
      const other = checkpoint(name)
      onTestFinished(() => other.pool.end())
      const ask = vi.fn(async (_: string, input: string) => {
        const previous = JSON.parse(input).上次主动邀请
        expect(previous).toMatchObject({
          直接回复: '未见记录',
          交接:
            mode === '已接收'
              ? '接收端已接收'
              : mode === '已关闭' || mode === '已确认'
                ? '接收端未接收'
                : '未核实',
          本人确认: mode === '已确认' ? '已确认' : '未见记录',
        })
        expect(input).not.toContain(key!.batch)
        return { picks: [], reason: '先等等' }
      })
      if (mode === '已接收' || mode === '已关闭' || mode === '已确认') {
        at = later
        const failed = vi.fn()
        await runWorker(other.store, {
          clock,
          next: async () => false,
          concurrency: 1,
          services: () => ({ ask }),
          delivery: other.delivery(clock),
          result: vi.fn(),
          failed,
        })
        expect(failed).not.toHaveBeenCalled()
      } else expect(await wake(other.store, owner, later, ask)).toBeUndefined()
      expect(ask).toHaveBeenCalledOnce()
    },
  )
  it.each(['原时段', '时段结束', '本人新交代'])('询问交接中断，%s后恢复', async (mode) => {
    const { db, store, restart } = await experiment()
    const owner = 'student'
    const initial = await setup()
    await db.seed((await initial.load(owner)).book)
    expect(await restart(evening, 'exitQueued')).toEqual([])
    const question = (await store.load(owner)).book.state.contacts[0]!
    const now = mode === '时段结束' ? question.checkInEnd! : evening + 1
    if (mode === '本人新交代')
      await receiveByResponsibility(
        store,
        { owner, id: 'done', focus: ids[1]!, text: '这份交过了。' },
        now,
        async () => null,
      )
    const channel = db.delivery(() => now)
    await transfer(channel, { owner, batch: question.batch! }, () => now)
    const log = await db.log(owner)
    expect(log.outbox).toEqual({})
    if (mode === '原时段') {
      expect(log.received[question.batch!]).toMatchObject([{ at: now, positions: [1] }])
      expect(log.confirmed).toEqual(log.received)
    } else {
      expect(log.received).toEqual({})
      expect(log.confirmed).toEqual({ [question.batch!]: [] })
    }
  })

  it('旧回调已经交出过的批次，切换到可靠入口后不再扫描历史', async () => {
    const { db, restart } = await experiment()
    await db.seed(await changedCourses())
    expect(await restart(evening + 1, 'scan')).toEqual(['contact student'])
    expect(await restart(evening + 2, 'reliable')).toEqual([])
    expect(await db.log('student')).toEqual({ outbox: {}, received: {}, confirmed: {} })
  })

  it('刚到点的改期也要核对同期清单，时限相同但关门时间不同不能照发', async () => {
    const { db, restart } = await experiment()
    const book = await changedCourses()
    const now = evening + 1
    const latest = { started: now, ended: now }
    const entries = ids.map((id, i) => {
      const item = book.facts.matters.find((m) => m.id === id)!
      const { courseId, assignmentId, due, lock } = item.submission!
      return {
        courseId,
        assignmentId,
        title: item.title,
        due,
        lock: i === 0 ? at(3, 23) : lock,
        submitted: i === 1,
      }
    })
    book.schoolList = {
      termId: '30',
      latest,
      complete: { ...latest, entries, courses: [], restricted: 0, unassigned: 0 },
    }
    await db.seed(book)
    await restart(now, 'reliable')
    const log = await db.log('student')
    expect(Object.values(log.received)).toMatchObject([[{ at: now, positions: [4] }]])
    expect(log.confirmed).toEqual(log.received)
  })

  it.each(['已读', '停联', '安静', '截止', '清单已交', '在途撤回'])(
    '接收前最后一刻发生%s，旧版不能交出',
    async (mode) => {
      const { db, name, key } = await pendingBatch()
      const other = checkpoint(name)
      onTestFinished(() => other.pool.end())
      const { owner, batch } = key
      let now = evening + 2
      const clock = () => now
      const channel = db.delivery(clock)
      const accept = channel.accept
      let attempts = 0
      channel.accept = async (...args) => {
        if (++attempts === 1) {
          if (mode === '已读') {
            const page = await openContacts(other.contacts, owner, now)
            expect(
              await confirmContact(other.contacts, owner, page.batches[0]!.reference, now),
            ).toBe(now)
          } else if (mode === '停联') {
            const { reminders } = await inboxStatus(other.store, owner, now)
            expect(
              await changeReminders(
                other.store,
                owner,
                reminders!,
                [{ matterId: ids[1]!, decision: '停止' }],
                now,
              ),
            ).toBe(true)
          } else if (mode === '安静') {
            const { revision, book } = await other.store.load(owner)
            book.facts.quietUntil = now + 10
            expect(await other.store.save(owner, revision, book)).toBe(true)
          } else if (mode === '清单已交') {
            expect(await scanSchool(other.store, 'submitted', now, now)).toBe('已读完')
          } else if (mode === '在途撤回') {
            await receiveByResponsibility(
              other.store,
              { owner, id: 'withdraw', text: '这几份都别再催了。' },
              now,
              async () => null,
            )
          } else now = at(3, 22)
        }
        return accept(...args)
      }
      await transfer(channel, key, clock)
      const log = await db.log(owner)
      if (mode === '安静' || mode === '在途撤回') {
        expect(attempts).toBe(1)
        expect(log.received).toEqual({})
        expect(log.confirmed).toEqual({})
        expect(await channel.pending()).toEqual([key])
        if (mode === '安静') {
          now += 10
          await transfer(channel, key, clock)
          const after = await db.log(owner)
          expect(after.outbox).toEqual({})
          expect(after.received[batch]).toMatchObject([{ at: now, positions: [2, 3, 4] }])
          expect(after.confirmed).toEqual(after.received)
        }
        return
      }
      expect(log.outbox).toEqual({})
      if (mode === '停联' || mode === '清单已交') {
        expect(attempts).toBe(2)
        expect(log.received[batch]![0]!.positions).toEqual(mode === '停联' ? [2, 4] : [3, 4])
        expect(log.confirmed).toEqual(log.received)
      } else {
        expect(attempts).toBe(1)
        expect(log.received).toEqual({})
        expect(log.confirmed).toEqual({ [batch]: [] })
      }
    },
  )

  it.each(['继续', '已读', '已停'])(
    '暂缓一项，另两项先收到。重启后%s，不重复交出',
    async (mode) => {
      const { db, key, store, restart } = await pendingBatch()
      const { owner, batch } = key
      const now = evening + 2
      const until = at(3, 0)
      const { book, revision } = await store.load(owner)
      const matterId = ids[1]!
      book.facts.stoppedSubmissions = [{ matterId, turn: 'today', until }]
      book.facts.version++
      expect(await store.save(owner, revision, book)).toBe(true)
      const channel = db.delivery(() => now)
      await transfer(channel, key, () => now)
      const before = await db.log(owner)
      expect(before.received[batch]).toMatchObject([{ at: now, positions: [2, 4] }])
      expect(before.confirmed).toEqual({})
      expect(await channel.pending()).toEqual([key])
      const page = await openContacts(db.contacts, owner, now)
      expect(page.batches[0]!.parts.map((p) => p.delivery.status)).toEqual([
        '未核实',
        '未核实',
        '未核实',
      ])
      if (mode === '已读') {
        expect(await confirmContact(db.contacts, owner, page.batches[0]!.reference, now)).toBe(now)
      } else if (mode === '已停') {
        const { reminders } = await inboxStatus(store, owner, now)
        expect(
          await changeReminders(store, owner, reminders!, [{ matterId, decision: '停止' }], now),
        ).toBe(true)
      }
      await Promise.all([restart(until, 'reliable'), restart(until, 'reliable')])
      const after = await db.log(owner)
      expect(after.received[batch]).toMatchObject([
        ...before.received[batch]!,
        ...(mode === '继续' ? [{ at: until, positions: [3] }] : []),
      ])
      expect(after.confirmed[batch]).toEqual(after.received[batch])
      expect(after.outbox).toEqual({})
      const closed = (await openContacts(db.contacts, owner, until)).batches.find(
        (b) => b.reference.batch === batch,
      )!
      const early = { status: '接收端已接收', at: now }
      expect(closed.parts.map((p) => p.delivery)).toEqual([
        early,
        mode === '继续' ? { status: '接收端已接收', at: until } : { status: '接收端未接收' },
        early,
      ])
    },
  )

  it.each(['最后接收', '交由另一进程确认', '始终冲突'])('接收与确认分别竞争，%s', async (mode) => {
    const { db, name, key } = await pendingBatch()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const clock = () => evening + 2
    const channel = db.delivery(clock)
    const peer = other.delivery(clock)
    const { owner, batch } = key
    async function interrupt() {
      const { book, revision } = await other.store.load(owner)
      expect(await other.store.save(owner, revision, book)).toBe(true)
    }
    let attempts = 0
    let checks = 0
    const result = transfer(
      {
        ...channel,
        async accept(...args) {
          if (++attempts < 3 || mode === '始终冲突') await interrupt()
          return channel.accept(...args)
        },
        async finish(...args) {
          if (++checks < 3) await interrupt()
          else if (mode === '交由另一进程确认') expect(await peer.finish(...args)).toBe(true)
          return channel.finish(...args)
        },
      },
      key,
      clock,
    )
    if (mode === '始终冲突') {
      await expect(result).rejects.toThrow('交接尚未核实')
      expect(await channel.pending()).toEqual([key])
      expect((await db.log(owner)).received).toEqual({})
      expect(checks).toBe(0)
    } else {
      await result
      expect(checks).toBe(3)
      const log = await db.log(owner)
      expect(log.outbox).toEqual({})
      expect(log.received[batch]).toMatchObject([{ positions: [2, 3, 4] }])
      expect(log.confirmed).toEqual(log.received)
    }
    expect(attempts).toBe(3)
  })

  it('两连接同时接收只生效一次，接收后丢应答，撤回后只对账不再发送', async () => {
    const { db, name, key } = await pendingBatch()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const clock = () => evening + 2
    let ready!: () => void
    const both = new Promise<void>((resolve) => {
      ready = resolve
    })
    let arrivals = 0
    let accepted = 0
    const channels = [db, other].map((c) => c.delivery(clock))
    const attempts = channels.map((channel) =>
      transfer(
        {
          ...channel,
          async accept(...args) {
            if (++arrivals === 2) ready()
            await both
            if (await channel.accept(...args)) accepted++
            throw Error('应答丢失')
          },
        },
        key,
        clock,
      ),
    )
    const outcomes = await Promise.allSettled(attempts)
    expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'rejected'])
    expect(accepted).toBe(1)
    const { owner, batch } = key
    const before = await db.log(owner)
    expect(before.confirmed).toEqual({})
    const { reminders } = await inboxStatus(other.store, owner, clock())
    expect(
      await changeReminders(
        other.store,
        owner,
        reminders!,
        ids.map((matterId) => ({ matterId, decision: '停止' })),
        clock(),
      ),
    ).toBe(true)
    const channel = db.delivery(clock)
    const accept = vi.spyOn(channel, 'accept')
    await transfer(channel, key, () => clock() + 1)
    expect(accept).not.toHaveBeenCalled()
    const log = await db.log(owner)
    expect(log.received).toEqual(before.received)
    expect(log.confirmed[batch]).toEqual(before.received[batch])
    expect(log.outbox).toEqual({})
  })

  it('接收记录的账号、批次、正文、时刻或分项无法核实，保留待查，不确认也不重发', async () => {
    const { db, key } = await pendingBatch()
    const now = evening + 2
    const channel = db.delivery(() => now)
    const accept = vi.spyOn(channel, 'accept')
    const snapshot = (await channel.load(key))!
    const parts = snapshot.book.state.contacts
      .slice(1)
      .map((c, i) => ({ position: i + 2, text: c.text }))
    const original = receiptFor({ ...key, parts }, now)
    for (const change of [
      { owner: 'another' },
      { batch: 'other' },
      { digest: 'bad' },
      { positions: [4, 3, 2] },
      { positions: [2, 2, 4] },
      { at: now + 1 },
    ]) {
      await expect(
        transfer(
          {
            ...channel,
            load: async () => ({ ...snapshot, received: [{ ...original, ...change }] }),
          },
          key,
          () => now,
        ),
      ).rejects.toThrow('接收记录与原批次不符')
    }
    const first = receiptFor({ ...key, parts: parts.slice(0, 1) }, now)
    for (const received of [
      [first, original],
      [original, original],
    ]) {
      await expect(
        transfer({ ...channel, load: async () => ({ ...snapshot, received }) }, key, () => now),
      ).rejects.toThrow('接收记录与原批次不符')
    }
    expect(accept).not.toHaveBeenCalled()
    expect(await channel.pending()).toEqual([key])
  })

  it.each(['exitQueued', 'exitReceived', 'exitConfirmed'])(
    '可靠交接在 %s 后硬退出，两进程重启仍只收到原来三项一次',
    async (mode) => {
      const { db, store, restart } = await experiment()
      const owner = 'student'
      const now = evening + 1
      await db.seed(await changedCourses())
      expect(await restart(now, mode)).toEqual([])
      const before = await store.load(owner)
      const parts = before.book.state.contacts.slice(1)
      const batch = parts[0]!.batch!
      const packet = {
        owner,
        batch,
        parts: parts.map((c, i) => ({ position: i + 2, text: c.text })),
      }
      expect(parts).toHaveLength(3)
      const accepted = mode !== 'exitQueued'
      const finished = mode === 'exitConfirmed'
      const receipt = receiptFor(packet, accepted ? now : now + 1)
      expect(await db.log(owner)).toEqual({
        outbox: finished ? {} : { [batch]: before.revision },
        received: accepted ? { [batch]: [receipt] } : {},
        confirmed: finished ? { [batch]: [receipt] } : {},
      })
      expect(
        await Promise.all([restart(now + 1, 'reliable'), restart(now + 1, 'reliable')]),
      ).toEqual([[], []])
      expect(await db.log(owner)).toEqual({
        outbox: {},
        received: { [batch]: [receipt] },
        confirmed: { [batch]: [receipt] },
      })
      expect(await store.load(owner)).toEqual(before)
      expect((await openContacts(db.contacts, owner, now + 1)).unconfirmed).toBe(2)
    },
  )

  it('接收前一项提前关闭，一项撤回，只恢复第三项。新的改期由独立新批次负责', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'student'
    const now = evening + 2
    await db.seed(await changedCourses())
    await restart(now - 1, 'exitQueued')
    const { book } = await store.load(owner)
    const batch = book.state.contacts[1]!.batch!
    const s = book.school!.samples[0]!
    await feed(
      store,
      {
        ...sample,
        courseId: s.courseId,
        assignmentId: s.assignmentId,
        checked: now,
        revision: 3,
        due: at(3, 22),
        lock: at(3, 17),
      },
      now,
    )
    const { reminders } = await inboxStatus(store, owner, now)
    expect(
      await changeReminders(
        store,
        owner,
        reminders!,
        [{ matterId: ids[1]!, decision: '停止' }],
        now,
      ),
    ).toBe(true)
    const channel = db.delivery(() => now)
    const accept = vi.spyOn(channel, 'accept')
    await transfer(channel, { owner, batch }, () => now)
    const recovered = { owner, batch, parts: [{ position: 4, text: book.state.contacts[3]!.text }] }
    expect(accept).toHaveBeenCalledExactlyOnceWith(recovered, expect.any(Number), now, [], false)
    const receipt = receiptFor(recovered, now)
    expect(await db.log(owner)).toMatchObject({
      received: { [batch]: [receipt] },
      confirmed: { [batch]: [receipt] },
    })
    expect(await restart(now, 'reliable')).toEqual([])
    const latest = (await store.load(owner)).book.state.contacts[4]!
    expect(latest.subjects[0]!.id).toBe(ids[0])
    expect(latest.text).toContain('17:00')
    expect(latest.batch).not.toBe(batch)
    const log = await db.log(owner)
    expect(log.outbox).toEqual({})
    expect(
      Object.values(log.received)
        .flat()
        .map((r) => r.positions)
        .flat()
        .sort(),
    ).toEqual([4, 5])
    expect(log.received).toEqual(log.confirmed)
  })
})
