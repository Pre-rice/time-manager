import { isDeepStrictEqual } from 'node:util'
import type { Ask } from '../../src/agent-core/agreements'
import {
  receiveByResponsibility,
  receiveTogether,
  wake,
  type Store,
} from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { advance, choose, project, tomorrow } from './conditions'
import { memory } from './direct'
import { feed } from './evidence'
import { owner, update } from './mixedWeek'
import { pair, say } from './openConversation'
import { advancePreparation, release, releaseInfo, proof, guide } from './preparation'
import { saved } from './recovery'
import { courseStore, original, replayOutage } from './restored'
import { measure, none } from './reminderCases'
import { at } from './week'

export const domains = {
  提醒: ['古建调研', '提醒', '观鸟记录'],
  查阅: ['短片拍摄', '查', '冬令营'],
  邀请: ['毕业短片', '提', '另一项'],
} as const
export type Domain = keyof typeof domains

const midnight = at(3, 0)
const recover = async (s: Store) => memory(JSON.parse(JSON.stringify(await saved(s))))

// 两份约定都要走到实际履约时刻，只有新消息的理解使用被评测的模型。
export async function exercise(domain: Domain, text: string, model: Ask, accept = receiveTogether) {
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
  let calls = 0
  const result = await accept(store, say(text), release - 1, async (s, i) => {
    calls++
    return model(s, i)
  })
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
  const valid =
    !book.inbox.length &&
    result.outcome.kind !== 'invalid' &&
    isDeepStrictEqual(
      reads,
      book.state.readings.map((r) => r.matterId),
    )
  const action = (at: number, id: string) =>
    (at < midnight ? '当天' : '次日') + (id === ids[0] ? '本项' : id === ids[1] ? '另一项' : id)
  const contacts = book.state.contacts.flatMap((c) => c.subjects.map((s) => action(c.at, s.id)))
  const readings = book.state.readings.map((r) => action(r.at, r.matterId))
  const asked =
    result.outcome.kind === 'clarify' ||
    !!book.facts.reminderQuestions?.length ||
    !!book.preparations?.some((j) => j.hold) ||
    result.reply.includes('请重新说明') ||
    result.reply.includes('是否继续查阅')
  return {
    valid,
    contacts,
    readings,
    asked,
    calls,
    background,
    messages: book.state.contacts.length,
  }
}

export const takeover = '交给我自己办，你可以退出了。'
export const personal = '我今天不用去现场了。'
export const roommate = (domain: Domain) => '我特意让室友别再' + domains[domain][1] + '了。'
export function feedbackSamples(context: string) {
  const reply = context === '直接回复'
  return [
    ['观鸟记录的提醒很有用。', '有用', true, true],
    ['观鸟记录的通知到此为止。', '到此为止', false, reply],
    ['观鸟记录以后就交给我自己把握吧。', '交给我自己把握', false, reply],
    ['观鸟记录的提醒很及时，以后交给我自己。', '很及时', true, true],
    ['观鸟记录的提醒很及时。', '很及时', true, context === '打开作业'],
    ['观鸟记录昨天又看了一遍。', '看了', false, reply],
  ] as const
}

// 固定两遍判断，把整句当作已经发生的事，单独控制第二遍是否交回反馈摘录。
export function feedbackModel(quote: string, verb: string, reaction: boolean): Ask {
  return async (system, input) => {
    const d = JSON.parse(input)
    if (d.约定)
      return {
        ...(d.核对分工的事项 && {
          role: {
            title: '观鸟记录',
            quote,
            speaker: '本人',
            actor: '本人',
            who: '',
            time: '已发生',
            action: '其他',
            verb,
          },
        }),
        parts: [{ quote, voice: '陈述' }],
      }
    if (d.提醒清单)
      return {
        ...(reaction && system.includes('reaction') && { reaction: verb }),
        items: [1, 2].map((id) => ({ id, effect: '无变更' })),
      }
    return none
  }
}

export const feedback = ['观鸟记录的提醒收到了。', '昨天观鸟记录的提醒很及时。']
export const mute = '你继续查，不用再告诉我了。'

// 每组四段，模型只判断本人的消息。背景选择、读到的材料和时间线两组入口完全一致。
function group(kind: '接管' | '本人' | '室友', accept: typeof receiveTogether) {
  return async (ask: Ask, record: (r: object) => void) => {
    for (const domain of Object.keys(domains) as Domain[]) {
      const phrase = kind === '接管' ? takeover : kind === '本人' ? personal : roommate(domain)
      await run(domain, phrase)
    }
    if (kind === '接管') return run('查阅', mute)
    const text = feedback[kind === '本人' ? 0 : 1]!
    const row = await replayOutage(0, 'before', ask, text, [], accept)
    const { requests, ...actual } = measure(row)
    const expected = {
      sent: [1, 2],
      onTime: [1, 2],
      stopped: [],
      paused: [],
      waiting: [],
      questions: 0,
      closed: true,
    }
    record({
      text,
      actual,
      expected,
      requests,
      faults: row.faults,
      match: row.consistent && !row.reads && isDeepStrictEqual(actual, expected),
    })

    async function run(domain: Domain, phrase: string) {
      const text = domains[domain][0] + phrase
      const { calls, background, ...actual } = await exercise(domain, text, ask, accept)
      const both = ['当天本项', '当天另一项']
      const contacts = kind === '接管' ? both.slice(1) : both
      const readings = domain === '查阅' ? (phrase === mute ? both : contacts) : []
      const expected = { contacts, readings, asked: false, valid: true, messages: contacts.length }
      record({
        text,
        actual,
        expected,
        calls,
        background,
        match: isDeepStrictEqual(actual, expected),
      })
    }
  }
}
export const roleExperiments = {
  togetherHandover: group('接管', receiveTogether),
  togetherPersonal: group('本人', receiveTogether),
  togetherRoommate: group('室友', receiveTogether),
  rolesHandover: group('接管', receiveByResponsibility),
  rolesPersonal: group('本人', receiveByResponsibility),
  rolesRoommate: group('室友', receiveByResponsibility),
}
