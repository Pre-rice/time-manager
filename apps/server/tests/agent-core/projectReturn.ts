import { receiveLegacy as receive, type Store } from '../../src/agent-core/durable'
import { confirmPreparation, type ReadPublic } from '../../src/agent-core/preparation'
import { answerProjectStep, offerProjectStep } from '../../src/agent-core/projectDiscussion'
import { memory, monday } from './direct'
import { advancePreparation, choose, project, readGuide } from './preparation'
import { at } from './week'

export const tonight = at(15, 19)
export const nextNight = at(16, 19)
export const step = '列出申请资格证明要带的材料'
export const note = '我的学生证还在补办，能用在读证明吗？'
export const goal = 'project'

export async function offerStep(store: Store, owner: string, now: number, action = step) {
  const terms = {
    matterId: goal,
    minutes: 20,
    step: action,
    when: 'free' as const,
    timeZone: 'Asia/Shanghai',
    until: at(18, 0),
  }
  const offer = await offerProjectStep(store, owner, terms, now)
  if (!offer) throw Error('没有可接受的提议')
  const reply = { owner, id: 'agree-' + now, text: '好', replyTo: offer.discussion.terms.id }
  return { offer, reply, terms }
}

export async function agree(
  store: Store,
  owner: string,
  now: number,
  action = step,
  selection: Parameters<typeof answerProjectStep>[4] = null,
) {
  const { offer, reply, terms } = await offerStep(store, owner, now, action)
  const result = await answerProjectStep(
    store,
    offer,
    reply,
    terms,
    selection,
    now + 1,
    async () => ({ answer: 'accept' }),
  )
  if (result !== 'accept') throw Error('没有保存下一步')
}

export async function commissioned(owner: string, notify = true) {
  const b = project(owner)
  delete b.preparations
  b.facts.wishes = []
  b.facts.grants[0]!.until = at(19, 0)
  const store = memory(b)
  const turn = 'first'
  const { outcome } = await receive(
    store,
    {
      id: turn,
      owner,
      focus: goal,
      text: notify
        ? '想报冬令营。帮忙查查看，要提前办手续才告诉我。'
        : '想报冬令营。先看看公开要求，留给我自己看，不要主动找我。',
    },
    monday,
    async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'propose', notify },
    }),
  )
  if (
    outcome.kind !== 'propose' ||
    !(await confirmPreparation(
      store,
      owner,
      { turn, edition: '2027年', limit: 4, notify, proposal: outcome },
      monday,
    ))
  )
    throw Error('没有确认委托')
  return store
}

export async function researched(owner = 'student', read: ReadPublic = readGuide, notify = true) {
  const store = await commissioned(owner, notify)
  await advancePreparation(store, owner, choose, read, monday + 6)
  const { book, revision } = await store.load(owner)
  book.facts.windows = [tonight, nextNight].map((start) => ({ start, end: start + 30 }))
  book.facts.version++
  await store.save(owner, revision, book)
  return store
}

export async function prepared(owner = 'student', read: ReadPublic = readGuide, notify = true) {
  const store = await researched(owner, read, notify)
  await agree(store, owner, monday + 7)
  return store
}

export async function left(owner = 'student', text = note, read: ReadPublic = readGuide) {
  const store = await researched(owner, read)
  await agree(store, owner, monday + 7, step, { note: text, position: 1 })
  return (await store.load(owner)).book
}
