import { expect, it, vi } from 'vitest'
import type { ReadPublic } from '../../src/agent-core/preparation'
import type { Ask } from '../../src/agent-core/agreements'
import { receiveTogether, wake, wakeAt, type Store } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { advance, choose, project, tomorrow } from './conditions'
import { memory } from './direct'
import { feed } from './evidence'
import { owner, update } from './mixedWeek'
import { pair, say } from './openConversation'
import { advancePreparation, cameraChoice, release, releaseInfo, proof, guide } from './preparation'
import { saved } from './recovery'
import { courseStore, original } from './restored'
import { at } from './week'

const changes = ['撤回', '转述', '当天', '分开'] as const
const domains = {
  提醒: ['古建调研', '提醒', '观鸟记录'],
  查阅: ['短片拍摄', '查', '冬令营'],
  邀请: ['毕业短片', '提', '另一项'],
} as const
type Domain = keyof typeof domains
type Change = (typeof changes)[number]
const midnight = at(3, 0)
const recover = async (s: Store) => memory(JSON.parse(JSON.stringify(await saved(s))))

// 固定模型解释，分别检验执行和期限误读。提醒的两次判断会犯同一个错。
async function replay(domain: Domain, change: Change, wrong = false) {
  const [title, verb, other] = domains[domain]
  const today = change === '当天'
  const quoted = change === '转述'
  const split = change === '分开'
  const clause = title + (today ? '今天' : '今后') + '别再' + verb + '了'
  const text =
    (quoted ? '室友说“' + clause + '”' : clause) + (split ? '，' + other + '照旧' : '') + '。'
  const temporary = wrong ? !today : today
  const stop = !quoted
  let calls = 0
  const model: Ask = async (_, input) => {
    calls++
    const data = JSON.parse(input)
    if (data.约定) {
      if (!stop) return { parts: [{ quote: text, voice: '转述' }] }
      const base = { voice: '本人要求', except: [] }
      return {
        parts: [
          {
            ...base,
            quote: split ? clause + '，' : text,
            scope: [1],
            action: '停止',
            duration: temporary ? '今天' : '持续',
          },
          ...(split
            ? [{ ...base, quote: other + '照旧。', scope: [2], action: '维持', duration: '持续' }]
            : []),
        ],
      }
    }
    if (data.提醒清单)
      return {
        items: [
          { id: 1, effect: !stop ? '无变更' : temporary ? '今天暂停' : '停止' },
          { id: 2, effect: split ? '维持' : '无变更' },
        ],
      }
    if (data.在办委托)
      return {
        items: [
          stop
            ? { id: 1, change: temporary ? '今天暂停' : '停止准备', name: title, quote: clause }
            : { id: 1, change: '没有改变', quote: text },
          { id: 2, change: '没有改变', quote: text },
        ],
      }
    const follow =
      stop && domain === '邀请'
        ? {
            kind: 'timing',
            event: 'pause',
            goalQuote: title,
            range: temporary ? 'today' : 'ongoing',
            rangeQuote: today ? '今天' : '今后',
          }
        : { kind: 'none' }
    return { scope: 'current', date: false, follow }
  }
  let store: Store
  const ids: string[] = []
  if (domain === '提醒') {
    const { store: s, courses } = await courseStore()
    store = s
    ids.push(...courses.map(matterId))
  } else if (domain === '查阅') {
    const book = pair()
    book.facts.grants[1]!.sources = [guide]
    book.preparations![1]!.step = { kind: 'read', source: guide }
    store = memory(book)
    ids.push('project', 'camp')
  } else {
    const b = await project(owner)
    b.facts.matters.push({
      id: 'garden',
      title: '阳台菜园',
      due: null,
      done: false,
      remaining: null,
    })
    b.facts.invitations!.push({
      ...b.facts.invitations![0]!,
      id: 'plant',
      matterId: 'garden',
      step: '给青菜移盆',
    })
    store = memory(b)
    ids.push('film', 'garden')
  }
  const result = await receiveTogether(store, say(text), release - 1, model)
  store = await recover(store)
  let background = 0
  const pick = async () => {
    background++
    return choose()
  }
  const reads: string[] = []
  if (domain === '邀请') await advance(store, owner, release, tomorrow, pick)
  else if (domain === '查阅') {
    await advancePreparation(
      store,
      owner,
      async (_, input) => {
        background++
        if (JSON.parse(input).资料) return { result: '符合', reason: '本人须提前到场', cite: [2] }
        return choose()
      },
      async (q) => {
        reads.push(q.matterId)
        return q.matterId === 'project'
          ? releaseInfo(q)
          : { ...q, kind: 'published', paragraphs: ['本届报名', proof] }
      },
      tomorrow,
    )
  } else {
    for (const { courseId, assignmentId } of original)
      await feed(
        store,
        { ...update, courseId, assignmentId, checked: release, due: at(3, 18) },
        release,
      )
    await wake(store, owner, release, pick)
    store = await recover(store)
    await wake(store, owner, midnight, pick)
  }
  const book = await saved(store)
  expect(book.inbox).toEqual([])
  expect(result.outcome.kind).not.toBe('invalid')
  expect(reads).toEqual(book.state.readings.map((r) => r.matterId))
  const action = (at: number, id: string) =>
    (at < midnight ? '当天' : '次日') + (id === ids[0] ? '本项' : id === ids[1] ? '另一项' : id)
  const contacts = book.state.contacts.flatMap((c) => c.subjects.map((s) => action(c.at, s.id)))
  const readings = book.state.readings.map((r) => action(r.at, r.matterId))
  const asked = result.outcome.kind === 'clarify' || result.reply.includes('请重新说明')
  return { contacts, readings, asked, calls, background, messages: book.state.contacts.length }
}

const other = ['当天另一项']
const both = ['当天本项', ...other]
const delayed = [...other, '次日本项']
for (const domain of Object.keys(domains) as Domain[]) {
  it.each(changes)(domain + '，重启后核对实际动作 %s', async (change) => {
    const row = await replay(domain, change)
    const expected = change === '当天' ? delayed : change === '转述' ? both : other
    expect(row.contacts).toEqual(expected)
    expect(row.readings).toEqual(domain === '查阅' ? expected : [])
    expect(row.asked).toBe(false)
    expect(row.messages).toBe(expected.length)
    expect(row.calls).toBe(
      domain === '提醒'
        ? 2 + Number(change === '转述')
        : 1 + Number(domain === '查阅' && (change === '转述' || change === '分开')),
    )
    expect(row.background).toBe(domain === '提醒' ? 0 : expected.length)
  })
  it.each(['撤回', '当天'] as const)(domain + '，期限被反向解读 %s', async (change) => {
    const row = await replay(domain, change, true)
    // 原邀请有逐字期限可收窄。对其他矛盾要求澄清，不能自行扩大暂停或恢复权限。
    const narrowed = domain === '邀请' && change === '当天'
    expect(row.asked).toBe(!narrowed)
    expect(row.contacts).toEqual(narrowed ? delayed : other)
    expect(row.readings).toEqual(domain === '查阅' ? other : [])
  })
}

const pause = { ...say('今天别查了。'), focus: 'project' }
const paused = async () => ({ change: '今天暂停', quote: pause.text })

function pending() {
  const b = pair()
  b.preparations!.pop()
  return b
}

it.each(['原时刻更晚', '今天到期', '更换授权', '后续撤回', '仍待指明'] as const)(
  '指定事项暂停不能绕过%s',
  async (mode) => {
    const b = pending()
    const job = b.preparations![0]!
    if (mode === '原时刻更晚') job.next = tomorrow
    if (mode === '今天到期') b.facts.grants[0]!.until = midnight
    if (mode === '仍待指明') job.hold = 'prior'
    let s = memory(b)
    const first = await receiveTogether(s, pause, release - 1, paused)
    expect(first.outcome).toMatchObject({ kind: 'preparation', today: true })
    const book = await saved(s)
    expect(book.preparations![0]).toEqual({ ...job, next: Math.max(job.next, midnight) })
    if (mode === '更换授权') book.facts.grants[0] = { ...book.facts.grants[0]!, reads: 3 }
    s = memory(JSON.parse(JSON.stringify(book)))
    if (mode === '后续撤回') {
      const stop = { ...pause, id: 'stop', text: '今后别查了。' }
      await receiveTogether(s, stop, release, async () => ({
        change: '停止准备',
        quote: stop.text,
      }))
      expect((await saved(s)).preparations![0]!.step.kind).toBe('end')
    }
    expect(wakeAt(await saved(s))).toBe(mode === '原时刻更晚' ? tomorrow : null)
    const read = vi.fn(releaseInfo)
    await wake(s, owner, midnight, choose, () => midnight, undefined, read)
    expect(read).not.toHaveBeenCalled()
  },
)

it('按收件那天的时区暂停。换时区、跨午夜才恢复不会再停一天', async () => {
  const s = memory(pending())
  const r = await receiveTogether(s, pause, release - 1, async () => null)
  expect(r.outcome.kind).toBe('invalid')
  const b = await saved(s)
  b.prefs.timeZone = 'America/New_York'
  const restored = memory(JSON.parse(JSON.stringify(b)))
  const receipt = await receiveTogether(restored, pause, midnight, paused)
  expect(receipt.reply).toContain('暂停时段已过')
  const read = vi.fn(releaseInfo)
  await wake(restored, owner, midnight, choose, () => midnight, undefined, read)
  expect(read).toHaveBeenCalledOnce()
})

it('正在读取时收到暂停，保留已花预算，迟到的结果不能写回或自动重试', async () => {
  const s = memory(pending())
  const read = vi.fn<ReadPublic>(async (q) => {
    await receiveTogether(s, pause, release, paused)
    return releaseInfo(q)
  })
  await wake(s, owner, release, choose, () => release, undefined, read)
  const restored = await recover(s)
  await wake(restored, owner, midnight, choose, () => midnight, undefined, read)
  expect(read).toHaveBeenCalledOnce()
  const b = await saved(restored)
  expect(b.state.readings).toHaveLength(1)
  expect(b.preparations![0]).toMatchObject({ step: { kind: 'end' }, evidence: [] })
  expect(b.state.contacts).toEqual([])
})

it('已查完的待发资料今天不转达，次日不重查也不重复判断', async () => {
  const s = memory(pending())
  await advancePreparation(s, owner, cameraChoice, releaseInfo, release + 1)
  const before = await saved(s)
  expect(before.preparations![0]!.step.kind).toBe('share')
  await receiveTogether(s, pause, release + 2, paused)
  const restored = await recover(s)
  expect(wakeAt(await saved(restored))).toBe(midnight)
  expect(await wake(restored, owner, midnight - 1, choose)).toBeUndefined()
  expect(await wake(restored, owner, midnight, choose)).toContain('短片拍摄')
  const after = await saved(restored)
  expect(after.state.readings).toEqual(before.state.readings)
  expect(after.preparations![0]!.decisions).toBe(before.preparations![0]!.decisions)
  expect(after.state.contacts).toHaveLength(1)
})

it.each([
  '短片拍摄不用再查了。',
  '短片拍摄今天起别查了。',
  '短片拍摄今天和明天别查了。',
  '这周短片拍摄别查了。',
])('没有可核对的单日期限不自行复查 %s', async (text) => {
  const s = memory(pending())
  await receiveTogether(s, { ...pause, text }, release - 1, async () => ({
    change: '今天暂停',
    quote: text,
  }))
  expect((await saved(s)).preparations![0]!.step.kind).toBe('paused')
  expect(wakeAt(await saved(s))).toBeNull()
})

it('期限不能来自事项标题或另一句闲谈', async () => {
  for (const title of ['今天的短片', '短片拍摄']) {
    const b = pending()
    b.facts.matters[0]!.title = title
    const s = memory(b)
    const quote = title + '别再查了。'
    const text = title === '短片拍摄' ? '今天很忙。' + quote : quote
    await receiveTogether(s, { ...pause, text }, release - 1, async () => ({
      change: '今天暂停',
      quote,
    }))
    expect((await saved(s)).preparations![0]!.step.kind).toBe('paused')
    expect(wakeAt(await saved(s))).toBeNull()
  }
})
