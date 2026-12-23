import { expect, it } from 'vitest'
import { wake, receiveByScope, resume } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { matterId } from '../../src/agent-core/submission'
import { at } from './week'
import { monday, memory } from './direct'
import { feed, coverage, sample } from './evidence'
import {
  listening,
  prepare,
  setup,
  group,
  writing,
  literature,
  owner,
  risk,
  judgment,
} from './attribution'
import { say } from './openConversation'
import { saved } from './recovery'

const first = matterId(writing)
const second = matterId(literature)
const change = { matterId: first, decision: '停止' } as const

async function incident(course: string | null, exam = false) {
  const text = (course ?? '') + (exam ? '期末论文（课程考核）' : group.text)
  const store = await setup(text, exam)
  for (const t of [writing, literature])
    await feed(store, { ...coverage, courseId: t.courseId, read: null })
  const ask = async () => judgment({ ...risk, course, quote: text, time: exam ? null : risk.time })
  return { store, ask }
}
it.each([
  ['学术写作', false],
  ['学术写作', true],
  [null, false],
  ['近代文学', false],
] as const)(
  '停掉一份作业后，消息明确指向另一门仍提醒，不靠排除猜课程 %s 教务 %s',
  async (course, exam) => {
    const { store, ask } = await incident(course, exam)
    const form = (await inboxStatus(store, owner, monday)).reminders!
    expect(await changeReminders(store, owner, form, [change], monday)).toBe(true)
    await wake(store, owner, monday, ask)
    const next = memory(JSON.parse(JSON.stringify(await saved(store))))
    await wake(next, owner, at(1, 20), ask)
    const b = await saved(next)
    expect(b.facts.signals?.[0]?.finding?.kind).toBe('risk')
    expect(b.state.readings).toHaveLength(0)
    expect(b.state.contacts.map((c) => c.subjects.map((s) => s.id))).toEqual(
      course === '近代文学' ? [[second], [second]] : [],
    )
    if (!course) {
      const form = (await inboxStatus(next, owner, at(1, 20))).reminders!
      await changeReminders(next, owner, form, [{ matterId: first, decision: '继续' }], at(1, 20))
      expect(await wake(next, owner, at(1, 20), ask)).toContain('「学术写作」还是「近代文学」')
    }
  },
)
it('只有群消息约定也能提前停掉一项，不必等第一条材料到达', async () => {
  const s = memory(listening())
  await prepare(s)
  const text = '学术写作 · 期末论文的提交提醒以后都关掉。'
  const result = await receiveByScope(s, say(text), monday, async (_, i) =>
    JSON.parse(i).约定
      ? {
          parts: [
            {
              quote: text,
              voice: '本人要求',
              scope: [1],
              except: [],
              action: '停止',
              duration: '持续',
            },
          ],
        }
      : {
          items: [
            { id: 1, effect: '停止' },
            { id: 2, effect: '无变更' },
          ],
        },
  )
  expect(result.reply).toContain('已停止')
  const state = await inboxStatus(s, owner, monday)
  expect(state.reminders?.items.map((t) => t.status)).toEqual(['已停止', '按约定'])
  const quote = '学术写作' + group.text
  await feed(s, { ...group, text: quote })
  const ask = async () => judgment({ ...risk, course: '学术写作', quote })
  expect(await wake(s, owner, monday, ask)).toBeUndefined()
  expect((await saved(s)).facts.signals?.[0]?.finding?.kind).toBe('risk')
  const form = (await inboxStatus(s, owner, monday + 1)).reminders!
  const restart = memory(JSON.parse(JSON.stringify(await saved(s))))
  expect(
    await changeReminders(
      restart,
      owner,
      state.reminders!,
      [{ matterId: first, decision: '继续' }],
      monday + 1,
    ),
  ).toBe(false)
  expect(
    await changeReminders(s, owner, form, [{ matterId: first, decision: '继续' }], monday + 1),
  ).toBe(true)
  expect(await wake(s, owner, monday + 1, ask)).toContain('学术写作')
})

it.each(['群消息', '教务'] as const)(
  '本人明确继续后，%s提供的已核实时限不再等尚未办完的原话',
  async (source) => {
    const { store, ask } = await incident('学术写作', source === '教务')
    expect(await wake(store, owner, monday, ask)).toContain('学术写作')
    await receiveByScope(store, say('学术写作不要再提醒我了。'), monday + 1, async () => null)
    const now = at(1, 20)
    expect(await wake(store, owner, now)).toBeUndefined()
    const form = (await inboxStatus(store, owner, now)).reminders!
    expect(
      await changeReminders(store, owner, form, [{ matterId: first, decision: '继续' }], now),
    ).toBe(true)
    const fresh = memory(JSON.parse(JSON.stringify(await saved(store))))
    const replies = await Promise.all([1, 2].map(() => wake(fresh, owner, now)))
    expect(replies.filter(Boolean)).toEqual([expect.stringContaining('学术写作')])
    const b = await saved(fresh)
    expect(b.inbox).toHaveLength(1)
    expect(b.state.contacts.map((c) => c.subjects.map((s) => s.id))).toEqual([[first], [first]])
    expect(b.state.readings).toEqual([])
  },
)

it('群消息约定换版，旧追问失效且不能借旧选项改提醒', async () => {
  const store = await setup()
  const text = '期末论文提醒先停一下。'
  await receiveByScope(store, say(text), monday, async (_, i) =>
    JSON.parse(i).约定
      ? {
          parts: [
            {
              quote: text,
              voice: '不明',
              scope: [1, 2],
              except: [],
              action: '停止',
              duration: '不明',
            },
          ],
        }
      : {
          items: [
            { id: 1, effect: '澄清' },
            { id: 2, effect: '澄清' },
          ],
        },
  )
  const before = await saved(store)
  expect(before.facts.reminderQuestions).toHaveLength(2)
  before.facts.signalRule!.lead = 30
  const other = memory(before)
  await feed(other, { ...group, revision: 2 })
  expect((await saved(other)).facts.reminderQuestions).toEqual([])
  const seen: string[] = []
  await receiveByScope(other, say('1', 'reply'), monday + 1, async (_, i) => {
    seen.push(i)
    return null
  })
  expect(seen).toHaveLength(1)
  expect(JSON.parse(seen[0]!)).not.toHaveProperty('上次追问')
})

it.each(['今天暂停', '停止', '澄清', '中断'])(
  '群消息已提示一次，后续临近提醒也要核对本人改口 %s',
  async (mode) => {
    const { store, ask } = await incident('学术写作')
    expect(await wake(store, owner, monday, ask)).toContain('学术写作')
    const text = '学术写作 · 期末论文的提交提醒先停一下。'
    const decide = async (_: string, i: string) =>
      JSON.parse(i).约定
        ? {
            parts: [
              {
                quote: text,
                voice: '本人要求',
                scope: [1],
                except: [],
                action: '停止',
                duration: mode === '今天暂停' ? '今天' : mode === '澄清' ? '不明' : '持续',
              },
            ],
          }
        : {
            items: [
              { id: 1, effect: mode === '中断' ? '停止' : mode },
              { id: 2, effect: '无变更' },
            ],
          }
    await receiveByScope(store, say(text), monday + 1, mode === '中断' ? async () => null : decide)
    expect(await wake(store, owner, at(1, 20), ask)).toBeUndefined()
    if (mode === '中断') await resume(store, owner, at(1, 20), decide)
    for (const { courseId } of [writing, literature])
      await feed(
        store,
        { ...sample, courseId, checked: at(1, 20), due: at(2, 16), revision: 2 },
        at(1, 20),
      )
    await wake(store, owner, at(1, 20), ask)
    const b = await saved(store)
    expect(b.state.contacts.map((c) => c.subjects.map((s) => s.id))).toEqual([[first], [second]])
    expect(b.state.contacts.at(-1)?.text).not.toContain('学术写作')
    expect(b.facts.matters.map((m) => m.due)).toEqual([at(2, 16), at(2, 16)])
  },
)
