import type { Ask } from '../../src/agent-core/agreements'
import { receiveByResponsibility, wake } from '../../src/agent-core/durable'
import { twoProjects, tomorrow } from './conditions'
import { evening, memory } from './direct'

export const later = evening + 35
export async function sameNight(owner: string) {
  const b = await twoProjects(owner)
  b.facts.windows = [evening, later, tomorrow].map((start) => ({ start, end: start + 30 }))
  return b
}

const usual =
  '今晚有空就叫我晨读。如果半小时左右前已经主动约过我做别的，我又没回那条，能等到明天就明天再提。'
const alternate =
  '今晚有空就叫我晨读。但半小时左右前已经主动约过我做别的了，就算我回了那条，也留到明天。'
const cases = [
  ['未回复', '暂缓'],
  ['直接回复', '邀请'],
  ['资料转达', '邀请'],
  ['排期提醒', '邀请'],
  ['对话中提及', '邀请'],
  ['回了也留到明天', '暂缓'],
] as const

// 只改变上一条联系的用途、回复关系和最后一组的本人偏好。两边用同一提示，遮去新增信息测其贡献。
export async function invitationContext(ask: Ask, record: (row: object) => void) {
  const owner = 'student'
  for (const [scene, expected] of cases) {
    const book = await sameNight(owner)
    book.facts.wishes = [scene === '回了也留到明天' ? alternate : usual]
    const film = book.facts.invitations![0]!
    const base = {
      at: evening,
      subjects: [{ id: film.matterId, due: null }],
      text: '不应带回的旧正文',
    }
    if (scene === '资料转达' || scene === '排期提醒') {
      book.facts.invitations!.shift()
      book.state.contacts.push(
        scene === '资料转达' ? { ...base, share: { grant: '资料' } } : { ...base, risks: ['film'] },
      )
    } else {
      book.state.contacts.push({
        ...base,
        invitation: film.id,
        basis: {
          kind: 'invitation',
          channel: scene === '对话中提及' ? 'conversation' : 'optional',
          start: evening,
          minutes: film.minutes,
          step: film.step,
        },
      })
    }
    book.state.next = later
    const setup = memory(book)
    if (scene === '直接回复' || scene === '回了也留到明天') {
      await receiveByResponsibility(
        setup,
        { owner, id: 'thanks', text: '谢谢', focus: film.matterId, replyToInvitation: film.id },
        evening + 1,
        async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
      )
    }
    for (const visible of [false, true]) {
      const store = memory((await setup.load(owner)).book)
      let decision: unknown
      const sent = await wake(store, owner, later, async (system, input) => {
        const data = JSON.parse(input)
        if (!visible) {
          delete data.上次主动邀请
          for (const c of data.之前的联系) delete c.用途
        }
        return (decision = await ask(system, JSON.stringify(data)))
      })
      const { state, facts } = (await store.load(owner)).book
      const actual =
        sent &&
        state.contacts.length === 2 &&
        state.contacts[1]!.invitation === facts.invitations!.at(-1)!.id
          ? '邀请'
          : !sent && state.contacts.length === 1 && state.waiting?.some((w) => w.last === later)
            ? '暂缓'
            : '未作有效选择'
      record({ scene, visible, expected, actual, decision, match: actual === expected })
    }
  }
}
