import { expect, it, vi } from 'vitest'
import { openContacts } from '../../src/agent-core/contactInbox'
import { transfer } from '../../src/agent-core/delivery'
import { receiveByResponsibility, resume } from '../../src/agent-core/durable'
import {
  changeReminders,
  confirmSubmissionProgress,
  inboxStatus,
  reviewSubmissions,
} from '../../src/agent-core/handoff'
import { setMorning } from '../../src/agent-core/morning'
import { matterId } from '../../src/agent-core/submission'
import { ModelUnavailable, recoveriesPerMinute } from '../../src/agent-core/responsibilities'
import type { Ask } from '../../src/agent-core/agreements'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample, task } from './evidence'
import { experiment, local } from './experiment'
import { owner } from './mixedWeek'
import { saved } from './recovery'
import { at } from './week'

const other = { courseId: '413', assignmentId: '345' }
const paper = matterId(task)
const title = '学术写作 · 期末论文'
const messages = {
  代交: '学术写作的期末论文，组长刚才帮我们这组交上去了。',
  回执: '期末论文那边我已经看见回执了，页面好像还没刷新。',
  停联: '期末论文以后都不用提醒我了。',
  闲聊: '刚才楼下咖啡店的奶茶太甜了。',
}
async function prepare() {
  const s = memory(blank())
  for (const t of [
    task,
    { ...task, ...other, exam: undefined, course: '计算方法', title: '实验报告' },
  ]) {
    const { courseId, assignmentId } = t
    await feed(s, t)
    await feed(s, { ...sample, courseId, assignmentId })
    await feed(s, {
      ...coverage,
      courseId,
      read: null,
      reminder: { original: '提前一天提醒我交作业', lead: 1440 },
    })
  }
  expect(
    await setMorning(s, owner, (await s.load(owner)).revision, monday, {
      first: at(2, 8),
      until: at(5, 0),
      original: '早八点报未来三天的作业，一小时后就不用报了。',
      minutes: 60,
      calendar: false,
      daysAhead: 3,
    }),
  ).toBe(true)
  return saved(s)
}

type Scene = keyof typeof messages

// 两组同时走实际收件和提醒分工。漏读组把进度或停联误读成普通陈述。
function readings(scene: Scene, miss: boolean) {
  const text = messages[scene]
  const stop = !miss && scene === '停联'
  const report = !miss && (scene === '代交' || scene === '回执')
  return vi.fn(async (_: string, input: string) => {
    const d = JSON.parse(input)

    if (d.约定)
      return {
        ...(d.核对分工的事项 && {
          role: {
            title: d.核对分工的事项,
            quote: text,
            speaker: '本人',
            actor: stop ? '助理' : scene === '代交' ? '他人' : '本人',
            who: scene === '代交' ? '组长' : scene === '回执' ? '我' : '',
            verb: scene === '代交' ? '交上去了' : scene === '回执' ? '看见回执' : '不用提醒',
            time: scene === '停联' ? '现在或以后' : '已发生',
            action: stop ? '不再联系' : '其他',
          },
        }),
        parts: [
          stop
            ? {
                quote: text,
                voice: '本人要求',
                action: '停止',
                scope: [1],
                except: [],
                duration: '持续',
              }
            : { quote: text, voice: report ? '其他交代' : '陈述' },
        ],
      }
    if (d.提醒清单)
      return {
        items: d.提醒清单.map(({ id }: { id: number }) => ({
          id,
          effect: stop && id === 1 ? '停止' : '无变更',
        })),
      }
    if (d.晨报约定)
      return { effect: '无变更', quote: text, other: scene === '闲聊' ? null : '期末论文' }
    return {
      date: false,
      scope: 'current',
      follow: report ? { kind: 'report', status: 'submitted' } : { kind: 'none' },
    }
  })
}
const days = (Object.keys(messages) as Scene[]).flatMap((scene) =>
  [false, true].flatMap((miss) => {
    const progress = scene === '代交' || scene === '回执'
    const cases = ['未答']
    if (progress || (scene === '停联' && miss)) cases.push('次日')
    if (progress && !miss) cases.push('当场')
    return cases.map((when) => ({ scene, miss, when, progress }))
  }),
)

async function playback(ask: Ask) {
  const { db, restart } = await experiment()
  await db.seed(await prepare())
  const s = db.queuedStore
  let now = monday
  const clock = () => now
  const channel = db.delivery(clock)
  const received: string[] = []
  async function through(end: number) {
    for (let i = 0; i < 24; i++) {
      const next = workAt(await saved(s))
      if (next === null || next > end) {
        now = end
        return now
      }
      now = Math.max(now, next)
      const msg = await work(s, owner, now, ask)
      if (msg?.kind === 'contact')
        await transfer(
          {
            ...channel,
            async accept(packet, ...args) {
              const ok = await channel.accept(packet, ...args)
              if (ok) received.push(...packet.parts.map((p) => p.text))
              return ok
            },
          },
          msg,
          clock,
        )
    }
    throw Error('后台唤醒没有收敛')
  }

  return { db, s, through, received, clock, restart }
}

it.skipIf(!local).each(days)(
  '三天 · $scene · 漏读 $miss · $when',
  async ({ scene, miss, when, progress }) => {
    const text = messages[scene]
    const stop = !miss && scene === '停联'
    const report = !miss && progress
    const ask = readings(scene, miss)
    const { db, s, through, received } = await playback(ask)
    let now = await through(at(2, 10))
    await receiveByResponsibility(s, { owner, id: 'message', conversation: 'main', text }, now, ask)
    const first = (await saved(s)).receipts[0]!
    expect(first.turn.text).toBe(text)
    if (report) {
      expect(first.reply).toContain('还没记下「' + title + '」的进度')
      expect(first.progressQuestion?.options).toContain('已提交')
      expect(
        ask.mock.calls.map(([, input]) => JSON.parse(input)).find((d) => d.本人这次说)?.当前事项,
      ).toBe(title)
    }
    expect((await saved(s)).facts.progress ?? []).toEqual([])
    if (when === '当场') {
      await receiveByResponsibility(
        s,
        {
          owner,
          id: 'answer',
          conversation: 'main',
          replyToCheckIn: first.turn.id,
          text: '已提交',
        },
        now + 1,
        ask,
      )
    }
    now = await through(at(2, 11))
    await feed(s, { ...sample, ...other, checked: now, revision: 2, lock: at(2, 12) }, now)
    now = await through(at(3, 9))
    const review = await reviewSubmissions(s, owner, now)
    const inbox = await inboxStatus(s, owner, now)
    expect(review.betweenDeadlines.map((r) => r.matterId)).toEqual([matterId(other)])
    const status = inbox.reminders!.items.find((r) => r.matterId === paper)?.status
    if (when !== '当场')
      expect(status).toBe(
        stop ? '已停止' : scene === '回执' || scene === '停联' ? '待澄清' : '按约定',
      )
    if (when === '次日') {
      if (progress) {
        const shown = review.progress[0]!
        expect(shown).toMatchObject({ matterId: paper, text, at: at(2, 10), title })
        expect(await confirmSubmissionProgress(s, owner, shown, '已提交', 'answer', now)).toBe(true)
        expect(await confirmSubmissionProgress(s, owner, shown, '已提交', 'repeat', now)).toBe(
          false,
        )
      } else {
        expect(
          await changeReminders(
            s,
            owner,
            inbox.reminders!,
            [{ matterId: paper, decision: '停止' }],
            now,
          ),
        ).toBe(true)
      }
    }
    now = await through(at(4, 9))
    const page = await openContacts(db.contacts, owner, now)
    const b = await saved(s)
    expect(b.inbox).toEqual([])
    expect(b.receipts[0]).toEqual(first)
    expect(ask).toHaveBeenCalledTimes(stop ? 3 : 4)
    const confirmed = progress && when !== '未答'
    const end = await reviewSubmissions(s, owner, now)
    const row = end.rows.find((r) => r.matterId === paper)!
    expect(row.platform).toBe('未提交')
    expect(row.reported).toEqual(
      confirmed
        ? { status: 'submitted', at: when === '当场' ? at(2, 10, 1) : at(3, 9) }
        : undefined,
    )
    if (confirmed || stop || scene === '闲聊') expect(end.progress).toEqual([])
    // 依次核对接收端实际拿到的晨报、提前关门和独立催交。过期回看会改写文案，不能用它计误发。
    const later = scene === '闲聊' || (scene === '代交' && !confirmed)
    const mornings = [
      '12-15',
      ...(later || (scene === '代交' && when === '次日') ? ['12-16'] : []),
      ...(later ? ['12-17'] : []),
    ]
    expect(received.filter((x) => x.includes('早上好')).map((x) => x.slice(0, 5))).toEqual(mornings)
    expect(received[1]).toContain('计算方法 · 实验报告')
    expect(received[1]).toContain('12-15 12:00')
    expect(received.filter((x) => x.startsWith('「' + title + '」'))).toHaveLength(later ? 1 : 0)
    expect(received).toHaveLength(mornings.length + 1 + Number(later))
    expect(page.batches.flatMap((c) => c.parts)).toHaveLength(received.length)
    expect(received.join('')).not.toContain(text)
  },
)

async function missed() {
  const s = memory(await prepare())
  await receiveByResponsibility(
    s,
    { owner, id: 'message', text: messages.代交, focus: 'project' },
    monday,
    readings('代交', true),
  )
  const shown = (await reviewSubmissions(s, owner, monday)).progress[0]!
  expect(shown).toMatchObject({ matterId: paper, text: messages.代交 })
  return { s, shown }
}

it('跨话题漏读可以找回。错账号、串课、替换原话、旧消息号和并发重复均不能写入', async () => {
  const { s, shown } = await missed()
  const before = await saved(s)
  for (const wrong of [{ owner: '其他人' }, { matterId: matterId(other) }, { text: '已提交' }])
    expect(
      await confirmSubmissionProgress(s, owner, { ...shown, ...wrong }, '已提交', 'answer', monday),
    ).toBe(false)
  expect(await confirmSubmissionProgress(s, owner, shown, '已提交', 'message', monday)).toBe(false)
  expect(await saved(s)).toEqual(before)
  const results = await Promise.all(
    ['a', 'b'].map((id) =>
      confirmSubmissionProgress(s, owner, shown, '做完了，还没提交', id, monday + 1),
    ),
  )
  expect(results.filter(Boolean)).toHaveLength(1)
  expect((await saved(s)).facts.progress).toMatchObject([{ matterId: paper, status: 'finished' }])
  expect((await reviewSubmissions(s, owner, monday + 1)).progress).toEqual([])
})

it.each(['同名', '已交', '改期', '关门', '在途'])(
  '回看之后%s，重新核对选择是否仍然有效',
  async (mode) => {
    const { s, shown } = await missed()
    const now = mode === '关门' ? sample.due : monday + 1
    if (mode === '同名')
      await feed(s, { ...task, ...other, exam: undefined, course: '计算方法', revision: 2 }, now)
    if (mode === '已交' || mode === '改期')
      await feed(
        s,
        { ...sample, revision: 2, submitted: mode === '已交', checked: now, lock: at(3, 18) },
        now,
      )
    if (mode === '在途')
      await receiveByResponsibility(
        s,
        { owner, id: 'later', text: '等一下' },
        now,
        async () => null,
      )
    expect(await confirmSubmissionProgress(s, owner, shown, '已提交', 'answer', now)).toBe(false)
    const choices = (await reviewSubmissions(s, owner, now)).progress
    expect(choices).toHaveLength(mode === '改期' || mode === '在途' ? 1 : 0)
    expect((await saved(s)).facts.progress ?? []).toEqual([])
  },
)

it('同一分钟内，旧消息的已交判断晚于本人确认的写完，不能改成已交或重复追问', async () => {
  const s = memory(await prepare())
  const turn = { owner, id: 'first', conversation: 'main', text: title + '我已提交了。' }
  const ask = vi.fn(async () => {
    const choice = (await reviewSubmissions(s, owner, monday)).progress[0]!
    expect(choice).toMatchObject({ message: turn.id, pending: true })
    expect(choice.statement).toBeUndefined()
    expect(await confirmSubmissionProgress(s, owner, choice, '已提交', turn.id, monday)).toBe(false)
    expect(
      await confirmSubmissionProgress(s, owner, choice, '做完了，还没提交', 'answer', monday),
    ).toBe(true)
    return { date: false, scope: 'current', follow: { kind: 'report', status: 'submitted' } }
  })
  const reply = await receiveByResponsibility(s, turn, monday, ask)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(reply.reply).toContain('保留你后来确认的进度')
  const b = await saved(s)
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['first', 'answer'])
  expect(b.facts.progress).toMatchObject([{ turn: 'answer', status: 'finished' }])
  expect(b.facts.reminderQuestions ?? []).toEqual([])
  // 新交代排在确认之后，即使没有跨分钟也必须正常办理。
  await receiveByResponsibility(s, { ...turn, id: 'new' }, monday, readings('回执', false))
  expect((await saved(s)).facts.progress?.[0]).toMatchObject({ turn: 'new', status: 'submitted' })
})

const offline = Object.assign(
  async () => {
    throw new ModelUnavailable('flash', 1, at(3, 12))
  },
  { service: 'flash' },
)

it('先处理两份作业不能顺带结清停联或借用未办消息和提前回执的编号', async () => {
  const s = memory(await prepare())
  for (const [id, text] of [
    ['one', messages.停联],
    ['two', '实验报告写完了。'],
  ] as const)
    await receiveByResponsibility(s, { owner, id, text, conversation: 'main' }, monday, offline)
  const review = await reviewSubmissions(s, owner, monday)
  expect(review.progress.map((c) => c.statement)).toEqual([undefined, undefined])
  const p = review.progress.find((c) => c.matterId === paper)!
  const whole = '这句话只说这份作业的进度，其他约定不变'
  expect(await confirmSubmissionProgress(s, owner, p, '已提交', 'answer', monday, whole)).toBe(
    false,
  )
  expect(await confirmSubmissionProgress(s, owner, p, '已提交', 'two', monday)).toBe(false)
  expect(await confirmSubmissionProgress(s, owner, p, '已提交', 'answer', monday)).toBe(true)
  const next = (await reviewSubmissions(s, owner, monday)).progress[0]!
  expect(next).toMatchObject({ message: 'two', matterId: matterId(other) })
  expect(await confirmSubmissionProgress(s, owner, next, '已提交', 'answer', monday)).toBe(false)
  expect(await confirmSubmissionProgress(s, owner, next, '已提交', 'second', monday)).toBe(true)
  expect((await saved(s)).ahead?.map((r) => r.position)).toEqual([2, 3])
  await serviceReady(s, owner, 'flash', 1, monday + 1)
  await resume(s, owner, monday + 1, readings('停联', false))
  const b = await saved(s)
  expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: paper }])
  expect(b.inbox.map((e) => e.turn.id)).toEqual(['two'])
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['one'])
  expect(b.facts.progress?.map((p) => p.turn)).toEqual(['second', 'answer'])
})

it('整句确认只办当前这一条，下一条仍能挡住别的提醒，旧表单不能再次确认', async () => {
  const s = memory(await prepare())
  await receiveByResponsibility(s, { owner, id: 'first', text: messages.代交 }, monday, offline)
  const old = (await reviewSubmissions(s, owner, monday)).progress[0]!
  await receiveByResponsibility(s, { owner, id: 'next', text: '今天别打扰我。' }, monday, offline)
  expect(
    await confirmSubmissionProgress(s, owner, old, '已提交', 'answer', monday, old.statement),
  ).toBe(false)
  const choice = (await reviewSubmissions(s, owner, monday)).progress[0]!
  expect(choice.statement).toBeTruthy()
  expect(
    await confirmSubmissionProgress(s, owner, choice, '已提交', 'answer', monday, choice.statement),
  ).toBe(true)
  const b = await saved(s)
  expect(b.inbox.map((e) => e.turn.id)).toEqual(['next'])
  expect(b.receipts.map((r) => r.turn.id)).toEqual(['first'])
  expect(b.ahead?.map((r) => r.position)).toEqual([2])
  expect((await reviewSubmissions(s, owner, monday)).heldReminders.map((r) => r.matterId)).toEqual([
    matterId(other),
  ])
})

it
  .skipIf(!local)
  .each(['原样', '旧存档', '换约定', '分段损坏', '分类被改', '复核分歧', '静默漏读'])(
  '关门前一分钟恢复，只够一次判断 · %s',
  async (mode) => {
    const silent = mode === '静默漏读'
    const text = silent ? messages.代交.slice(0, -1) + '今天想安静一天。' : messages.闲聊
    const lock = at(2, 12)
    const last = lock - 1
    let ready = false
    const ask = Object.assign(
      vi.fn(async (_: string, input: string) => {
        const d = JSON.parse(input)
        if (d.约定)
          return {
            parts: [{ quote: text, voice: silent ? '其他交代' : '陈述' }],
            ...(silent && {
              role: {
                title: task.title,
                quote: text,
                speaker: '本人',
                actor: '他人',
                who: '组长',
                verb: '刚才帮我们这组交上去了今天想安静一天',
                time: '已发生',
                action: '其他',
              },
            }),
          }
        if (!ready) return offline()
        expect(Object.keys(d)).toEqual(['原话', '提醒清单'])
        return {
          items: [
            { id: 1, effect: '无变更' },
            { id: 2, effect: mode === '复核分歧' ? '停止' : '无变更' },
          ],
        }
      }),
      { service: 'flash' },
    )
    const { s, through, clock, received, restart } = await playback(ask)
    await through(at(2, 10))
    await receiveByResponsibility(s, { owner, id: 'one', text, conversation: 'main' }, clock(), ask)
    await through(at(2, 11))
    await feed(s, { ...sample, ...other, checked: clock(), revision: 2, lock }, clock())
    await through(last)
    expect(received.filter((x) => x.startsWith('「计算方法'))).toEqual([])
    const { book, revision } = await s.load(owner)
    const entry = book.inbox[0]!
    expect(entry.alerts).toBeUndefined()
    expect(entry.reminderDraft).toBeDefined()
    if (mode === '旧存档') delete entry.reminderDraft
    if (mode === '换约定') entry.targets![0]!.revision = 'new'
    if (mode === '分段损坏') entry.reminderDraft!.parts[0]!.quote = '别的原话'
    if (mode === '分类被改') entry.reminderDraft!.parts[0]!.voice = '询问'
    book.retryMinutes = Array(recoveriesPerMinute - 1).fill(last)
    expect(await s.save(owner, revision, book)).toBe(true)
    await restart(last, 'ready')
    ready = true
    await through(last)
    expect(ask).toHaveBeenCalledTimes(3)
    expect((await saved(s)).retryMinutes).toHaveLength(recoveriesPerMinute)
    expect(!!JSON.parse(ask.mock.calls[2]![1]).提醒清单).toBe(
      ['原样', '复核分歧', '静默漏读'].includes(mode),
    )
    expect(received.filter((x) => x.startsWith('「计算方法'))).toHaveLength(Number(mode === '原样'))
  },
)

const faults = (Object.keys(messages) as Scene[]).flatMap((scene) =>
  ['提醒复核', '对话或晨报'].flatMap((cut) => {
    const report = scene === '代交' || scene === '回执'
    return ['不接手', ...(report ? ['只报进度', '确认整句'] : []), '逐项确认'].map((mode) => ({
      scene,
      cut,
      mode,
      report,
    }))
  }),
)
it.skipIf(!local).each(faults)(
  '停服 · $scene · $cut · $mode',
  async ({ scene, cut, mode, report }) => {
    const decide = readings(scene, false)
    const start = at(2, 10)
    const lock = at(2, 12)
    const restore = at(2, 13)
    let online = false
    const ask = Object.assign(
      vi.fn(async (system: string, input: string) => {
        const d = JSON.parse(input)
        if (!online && (cut === '提醒复核' ? d.提醒清单 : d.本人这次说 || d.晨报约定))
          throw new ModelUnavailable('flash', 1, at(3, 12))
        return decide(system, input)
      }),
      { service: 'flash' },
    )
    const { s, through, received, clock, restart } = await playback(ask)
    await through(start)
    await receiveByResponsibility(
      s,
      { owner, id: 'down', conversation: 'main', text: messages[scene] },
      start,
      ask,
    )
    await through(at(2, 11))
    await feed(s, { ...sample, ...other, checked: clock(), revision: 2, lock }, clock())
    const view = await reviewSubmissions(s, owner, clock())
    const blocked = (await saved(s)).inbox[0]
    const confirmed = report && mode !== '不接手'
    const manual = mode === '逐项确认'
    const whole = mode === '确认整句'
    const initial = cut === '提醒复核' ? 2 : 3
    expect(ask).toHaveBeenCalledTimes(initial)
    const settled = scene === '停联' && cut === '对话或晨报'
    expect(blocked?.outage?.epoch).toBe(settled ? undefined : 1)
    expect(!!blocked?.reminderDraft).toBe(cut === '提醒复核')
    if (confirmed) {
      const choice = view.progress[0]!
      expect(choice).toMatchObject({
        matterId: paper,
        pending: true,
        message: 'down',
        text: messages[scene],
      })
      if (whole) expect(choice.statement).toContain('其他约定不变')
      expect(
        await confirmSubmissionProgress(
          s,
          owner,
          choice,
          '已提交',
          'answer',
          clock(),
          whole ? choice.statement : undefined,
        ),
      ).toBe(true)
      const state = await saved(s)
      expect(state.ahead?.[0]?.receipt.turn.id).toBe(whole ? undefined : 'answer')
      expect(state.inbox.length).toBe(whole ? 0 : 1)
      expect(state.facts.progress).toMatchObject([
        { matterId: paper, status: 'submitted', at: clock(), turn: 'answer' },
      ])
      expect((await reviewSubmissions(s, owner, clock())).progress).toEqual([])
    }
    const held = view.heldReminders.some((r) => r.matterId === matterId(other))
    expect(held).toBe(report || cut === '提醒复核')
    if (held) expect(view.text).toContain('消息待处理，提醒暂缓')
    if (manual && held) {
      const form = (await inboxStatus(s, owner, clock())).reminders!
      expect(
        await changeReminders(
          s,
          owner,
          form,
          [{ matterId: matterId(other), decision: '继续' }],
          clock(),
        ),
      ).toBe(true)
    }
    await through(lock - 1)
    const delivered = received.filter((x) => x.startsWith('「计算方法')).length
    await through(restore)
    expect(ask).toHaveBeenCalledTimes(initial)
    online = true
    if (manual && blocked) await restart(restore, 'ready')
    else await serviceReady(s, owner, 'flash', 1, restore)
    await through(at(4, 9))
    const b = await saved(s)
    expect(b.inbox).toEqual([])
    expect(b.ahead).toBeUndefined()
    expect(b.receipts.map((r) => r.turn.id)).toEqual(confirmed ? ['down', 'answer'] : ['down'])
    expect(b.receipts[0]?.turn.text).toBe(messages[scene])
    expect(b.receipts[0]?.reminderDraft).toBeUndefined()
    expect(ask).toHaveBeenCalledTimes(
      whole || settled
        ? initial
        : initial + (cut === '提醒复核' ? 1 : 0) + (scene === '停联' ? 1 : 2),
    )
    if (confirmed) {
      expect(b.receipts[0]?.progressQuestion).toBeUndefined()
      expect(b.receipts[0]?.reply).not.toContain('还没记下')
      expect(b.facts.progress).toMatchObject([
        { matterId: paper, turn: 'answer', at: at(2, 11), status: 'submitted' },
      ])
      expect(
        (await reviewSubmissions(s, owner, clock())).rows.find((r) => r.matterId === paper)
          ?.platform,
      ).toBe('未提交')
      if (whole) expect(b.facts.reminderQuestions ?? []).toEqual([])
    }
    if (scene === '停联') expect(b.facts.stoppedSubmissions).toMatchObject([{ matterId: paper }])
    // 只更新一项进度不等于排除了其他交代。关门前没交出的提醒，恢复后也不能补发。
    const count = Number(!held || manual || whole)
    expect(delivered).toBe(count)
    const reminders = received.filter((x) => x.startsWith('「计算方法'))
    expect(reminders).toHaveLength(count)
    if (count) expect(reminders[0]).toContain('12-15 12:00')
    const later = scene === '闲聊' || (scene === '代交' && !confirmed)
    expect(received.filter((x) => x.startsWith('「' + title + '」'))).toHaveLength(Number(later))
    expect(received.filter((x) => x.includes('早上好'))).toHaveLength(later ? 3 : 1)
    expect(received.join('')).not.toContain(messages[scene])
  },
)
