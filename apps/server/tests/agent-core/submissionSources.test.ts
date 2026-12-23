import { expect, it } from 'vitest'
import { wake, receiveByScope, resume } from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { matterId } from '../../src/agent-core/submission'
import { at } from './week'
import { monday, memory } from './direct'
import { feed, coverage, sample } from './evidence'
import { setup, group, writing, literature, owner, risk, judgment } from './attribution'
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
