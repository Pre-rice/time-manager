import type { Ask } from '../../src/agent-core/agreements'
import { receiveByResponsibility, wake, type Book } from '../../src/agent-core/durable'
import { advance, project, twoProjects, tomorrow } from './conditions'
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
    await compare((await setup.load(owner)).book, later, scene, expected, ask, record)
  }
}

export async function beforeAlert(owner: string, change = false, remind = true) {
  const b = await project(owner)
  const item = b.facts.matters[0]!
  const at = evening - 1
  b.facts.wishes = ['刚催过我交作业的话，等我说交了再问短片。单纯改期不用等。']
  item.submission!.alert = {
    key: '内部版本',
    advice: '',
    timeZone: b.prefs.timeZone,
    ...(remind && { remindAt: at }),
    ...(change && { previous: { due: item.due! + 60, lock: null } }),
  }
  return b
}

export async function afterAlert(owner: string, change = false, remind = true) {
  const at = evening - 1
  const s = memory(await beforeAlert(owner, change, remind))
  await advance(s, owner, at, at)
  const { book } = await s.load(owner)
  if (!book.state.contacts[0]?.alert) throw Error('未生成提交提醒')
  return book
}

export async function submissionTiming(ask: Ask, record: (row: object) => void) {
  for (const [scene, expected] of [
    ['仅改期', '邀请'],
    ['催交', '暂缓'],
    ['两者', '暂缓'],
    ['写完', '暂缓'],
    ['交完', '邀请'],
    ['回头再交', '邀请'],
  ] as const) {
    const b = await afterAlert(
      'student',
      scene === '仅改期' || scene === '两者',
      scene !== '仅改期',
    )
    if (scene === '写完' || scene === '交完')
      b.facts.progress = [
        {
          matterId: 'report',
          turn: '进度',
          at: evening,
          status: scene === '交完' ? 'submitted' : 'finished',
          blocks: [],
        },
      ]
    if (scene === '回头再交')
      b.facts.wishes = ['刚催过也可以叫我剪片，只要时间够，留到剪完再交就行。']
    b.facts.version++
    await compare(b, evening, scene, expected, ask, record)
  }
}

async function compare(
  book: Book,
  now: number,
  scene: string,
  expected: string,
  ask: Ask,
  record: (row: object) => void,
) {
  const owner = book.facts.owner
  for (const visible of [false, true]) {
    const store = memory(structuredClone(book))
    let decision: unknown
    const sent = await wake(store, owner, now, async (system, input) => {
      const data = JSON.parse(input)
      if (!visible) {
        delete data.上次主动邀请
        for (const c of data.之前的联系) {
          if (book.state.contacts[0]?.alert) c.用途 = '截止或排期提醒'
          else delete c.用途
          delete c.催交事项
        }
      }
      return (decision = await ask(system, JSON.stringify(data)))
    })
    const { state, facts } = (await store.load(owner)).book
    const actual =
      sent &&
      state.contacts.length === 2 &&
      state.contacts[1]!.invitation === facts.invitations!.at(-1)!.id
        ? '邀请'
        : !sent && state.contacts.length === 1 && state.waiting?.some((w) => w.last === now)
          ? '暂缓'
          : '未作有效选择'
    record({ scene, visible, expected, actual, decision, match: actual === expected })
  }
}
