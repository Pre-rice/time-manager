import { isDeepStrictEqual } from 'node:util'
import type { Ask } from '../../src/agent-core/agreements'
import {
  receiveLegacy as receive,
  receiveByScope,
  receiveTogether,
  wake,
  type Store,
} from '../../src/agent-core/durable'
import { changeReminders, inboxStatus } from '../../src/agent-core/handoff'
import { choose } from './conditions'
import { accept, evening, memory, monday } from './direct'
import { coverage, feed, sample } from './evidence'
import { owner, update } from './mixedWeek'
import { night } from './night'
import { say } from './openConversation'
import { saved } from './recovery'
import { ids, threeCourses } from './reminderClarification'
import { original } from './restored'
import { at } from './week'

export async function checkedIn() {
  const s = await threeCourses()
  await receive(
    s,
    { ...say('明晚问我写完没，交了就别问。', 'ask'), focus: ids[1]! },
    monday,
    async () => accept,
  )
  if (!(await wake(s, owner, evening))?.includes('生态学 · 观鸟记录'))
    throw Error('没有发出进度询问')
  return s
}

export async function invited() {
  const s = memory(await night())
  await feed(s, original[0]!)
  await feed(s, sample)
  await feed(s, { ...coverage, read: null })
  return s
}

export async function reschedule(store: Store, goal = false) {
  const now = evening + 3
  for (const { courseId, assignmentId } of original.slice(0, goal ? 1 : 2))
    await feed(store, { ...update, courseId, assignmentId, checked: now, due: at(3, 18) }, now)
  await wake(store, owner, now)
  return (await saved(store)).state.contacts
    .filter((c) => c.alert)
    .map((c) => (c.at === now ? ids.indexOf(c.subjects[0]!.id) + 1 : 0))
}

export const progress = '写完了。'
export const pause = '今晚先别提校园声音档案了。'
export const stop = '建筑史的古建调研不用提醒我提交了。'
export const mixed = '写完了，' + stop
export const retold = '室友说“写完了，古建调研也不用提醒我了”。'

// 固定建档和发问。只有本人回复消耗评测请求。两套入口各跑同样的六次经历。
function compare(receiveMessage: typeof receive) {
  return async (ask: Ask, record: (row: object) => void) => {
    for (const [text, enabled] of [
      [progress, true],
      [pause, true],
      [mixed, true],
      [retold, true],
      [progress, false],
      [pause, false],
    ] as const) {
      const goal = text === pause
      const store = goal ? await invited() : await checkedIn()
      const now = evening + 1
      if (!enabled) {
        const form = (await inboxStatus(store, owner, now)).reminders!
        if (
          !(await changeReminders(
            store,
            owner,
            form,
            form.items.map(({ matterId }) => ({ matterId, decision: '停止' })),
            now,
          ))
        )
          throw Error('没有关掉对照组的提醒')
      }
      const turn = { ...say(text), ...(goal ? { focus: 'audio' } : { replyToCheckIn: 'ask' }) }
      const receipt = await receiveMessage(store, turn, now, ask)
      const b = await saved(store)
      const restarted = memory(JSON.parse(JSON.stringify(b)))
      const actual = {
        progress: (b.facts.progress ?? []).map((p) => [ids.indexOf(p.matterId) + 1, p.status]),
        pauses: (b.facts.timings ?? []).map((t) => [t.goal, t.wait.event, t.range]),
        stopped: (b.facts.stoppedSubmissions ?? []).map((s) =>
          s.until === undefined ? ids.indexOf(s.matterId) + 1 : 0,
        ),
        sent: await reschedule(restarted, goal),
      }
      const expected = {
        progress: text === progress || text === mixed ? [[2, 'finished']] : [],
        pauses: goal ? [['audio', 'pause', 'today']] : [],
        stopped: !enabled ? (goal ? [1] : [1, 2, 3]) : text === mixed ? [1] : [],
        sent: !enabled ? [] : goal ? [1] : text === mixed ? [2] : [1, 2],
      }
      record({
        text,
        enabled,
        actual,
        expected,
        requests: receipt.requests,
        reply: receipt.reply,
        match:
          !b.inbox.length &&
          !b.facts.reminderQuestions?.length &&
          isDeepStrictEqual(actual, expected),
      })
    }
  }
}
export const readingScope = compare(receiveByScope)
export const readingTogether = compare(receiveTogether)

export const action = { quote: '写完了，', kind: '做完' }
export const stopPart = {
  quote: stop,
  voice: '本人要求',
  scope: [1],
  action: '停止',
  duration: '持续',
  except: [],
}

export const answer: Ask = async (_, input) => {
  const d = JSON.parse(input)
  if (d.选项) return choose()
  const text = d.本人原话 ?? d.原话 ?? d.本人这次说
  const goal = text === pause || text === '今晚先别提毕业短片了。'
  const sent = text === '交了。'
  if (!d.约定 && !d.提醒清单)
    return {
      scope: 'current',
      date: false,
      follow: goal
        ? {
            kind: 'timing',
            event: 'pause',
            range: 'today',
            goalQuote: text === pause ? '校园声音档案' : '毕业短片',
            rangeQuote: '今晚',
          }
        : text === retold
          ? { kind: 'none' }
          : { kind: 'report', status: sent ? 'submitted' : 'finished' },
    }
  const current = goal
    ? { kind: '今天不提', quote: text, rangeQuote: '今晚' }
    : text === mixed
      ? action
      : { kind: text === retold ? '无动作' : sent ? '已交' : '做完', quote: text }
  const reminders = d.约定
    ? {
        parts: [
          { quote: current.quote, voice: text === retold ? '转述' : '其他交代' },
          ...(text === mixed ? [stopPart] : []),
        ],
      }
    : {
        items: d.提醒清单.map(({ id }: { id: number }) => ({
          id,
          effect: text === mixed && id === 1 ? '停止' : '无变更',
        })),
      }
  return d.当前事项 ? { current, reminders } : reminders
}
