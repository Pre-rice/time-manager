import { expect, it, vi } from 'vitest'
import { openContacts } from '../../src/agent-core/contactInbox'
import { transfer } from '../../src/agent-core/delivery'
import { receiveByResponsibility } from '../../src/agent-core/durable'
import {
  changeReminders,
  confirmSubmissionProgress,
  inboxStatus,
  reviewSubmissions,
} from '../../src/agent-core/handoff'
import { setMorning } from '../../src/agent-core/morning'
import { matterId } from '../../src/agent-core/submission'
import { work, workAt } from '../../src/agent-core/worker'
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

it.skipIf(!local).each(days)(
  '三天 · $scene · 漏读 $miss · $when',
  async ({ scene, miss, when, progress }) => {
    const { db } = await experiment()
    await db.seed(await prepare())
    const s = db.queuedStore
    let now = monday
    const clock = () => now
    const channel = db.delivery(clock)
    const received: string[] = []
    const text = messages[scene]
    const stop = !miss && scene === '停联'
    const report = !miss && progress
    const ask = readings(scene, miss)
    async function through(end: number) {
      for (let i = 0; i < 24; i++) {
        const next = workAt(await saved(s))
        if (next === null || next > end) {
          now = end
          return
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
    await through(at(2, 10))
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
    await through(at(2, 11))
    await feed(s, { ...sample, ...other, checked: now, revision: 2, lock: at(2, 12) }, now)
    await through(at(3, 9))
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
    await through(at(4, 9))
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
    expect(choices).toHaveLength(mode === '改期' ? 1 : 0)
    expect((await saved(s)).facts.progress ?? []).toEqual([])
  },
)
