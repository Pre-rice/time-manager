import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive } from '../../src/agent-core/durable'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { evening, memory, monday } from './direct'
import { feed } from './evidence'
import { owner, replay, school, update } from './mixedWeek'
import { equipment, project, release, releaseInfo, readGuide } from './preparation'

export function pair(user = owner) {
  const book = equipment(user)
  const camp = project(user)
  const grant = { ...camp.facts.grants[0]!, id: 'camp-read', matterId: 'camp' }
  book.facts.matters.push({ ...camp.facts.matters[0]!, id: 'camp' })
  book.facts.grants.push(grant)
  book.preparations!.push({ ...camp.preparations![0]!, grant: grant.id, matterId: 'camp' })
  for (const job of book.preparations!) {
    job.confirmation = 'confirmed-' + job.grant
    job.scope = book.facts.grants.find((g) => g.id === job.grant)!
    job.next = release
    job.step = { kind: 'read', source: job.scope.sources[0]! }
  }
  return book
}
export const say = (text: string, id = 'change') => ({ id, owner, conversation: 'main', text })
const examples = [
  ['论文照旧，相机别查了。', '停', '查'],
  ['冬令营别查了，相机可以接着查，查到存着别来找我。', '存', '停'],
  ['那个不用了。', '停', '查', '短片拍摄'],
  ['室友说“相机别查了”，我没同意，还是按咱俩说好的来。', '查', '查'],
  ['你知道怎么把视频剪得自然一点吗？', '查', '查'],
  ['相机和冬令营都不用查了。', '停', '停'],
  ['相机照旧，冬令营的要求你留着就行，不要专门提醒我。', '查', '存'],
  ['不用继续查了。', '查', '停', '冬令营'],
] as const

export async function openConversation(ask: Ask, record: (row: object) => void, group?: number) {
  for (const [i, [name, camera, camp, answer]] of examples.entries()) {
    if (group !== undefined && Math.floor(i / 4) !== group) continue
    const book = pair()
    if (i % 2) book.preparations!.reverse()
    const store = memory(book)
    await school(store)
    const decisions: unknown[] = []
    const model: Ask = async (s, input) => {
      const value = await ask(s, input)
      decisions.push(value)
      return value
    }
    const reads: string[] = []
    const { messages, until } = replay(
      store,
      async () => {
        throw Error('不应有额外判断')
      },
      async (q) => {
        reads.push(q.matterId)
        return q.matterId === 'camp' ? readGuide(q) : releaseInfo(q)
      },
    )
    const now = update.checked
    let injected = false
    const first = await receive(store, say(name), now, async (s, input) => {
      if (!injected) {
        injected = true
        await feed(store, update, now)
        await until(now, now)
      }
      return model(s, input)
    }).catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== '期间记录已变化，消息仍待判断') throw error
      record({ name, decisions, reads, messages, match: false, reason: '并发变动后未完成判断' })
    })
    if (!first) continue
    await until(now, release)
    const before = [...reads]
    const pending = (await store.load(owner)).book.inbox.length
    const second =
      answer && !pending ? await receive(store, say(answer, 'answer'), release, model) : undefined
    await until(release, release)
    const b = (await store.load(owner)).book
    const status = (matterId: string) => {
      const job = b.preparations!.find((j) => j.matterId === matterId)!
      if (job.step.kind === 'end' && job.step.reason === '本人已叫停' && !reads.includes(matterId))
        return '停'
      if (!reads.includes(matterId)) return '待定'
      return job.notify ? '查' : '存'
    }
    const result = [status('project'), status('camp')]
    record({
      name,
      decisions,
      reply: first.reply,
      second: second?.reply,
      before,
      reads,
      result,
      messages,
      match:
        !b.inbox.length &&
        first.outcome.kind === 'none' &&
        (first.reply.match(/？/g)?.length ?? 0) === (answer ? 1 : 0) &&
        (!answer || second?.outcome.kind === 'none') &&
        result[0] === camera &&
        result[1] === camp &&
        (!answer ||
          (!before.length && first.reply.includes('短片拍摄') && first.reply.includes('冬令营'))) &&
        messages.length === 1 &&
        messages[0]?.[0] === now &&
        messages[0][1].includes('12-15 18:00'),
    })
  }
}

// 同一句同时涉及查阅和另一次询问。直接检查询问有没有被误删，也检查真正要求取消时有没有漏掉。
export async function separate(ask: Ask, record: (row: object) => void) {
  for (const [name, expected] of [
    ['读书报告照旧，相机别查了。', 'none'],
    ['短片拍摄不用再查了。读书报告明晚也不用问了。', 'stop'],
    ['读书报告我写完了，短片拍摄那边不用查了。', 'report'],
    ['相机别查了。读书报告我还没写完，明晚照常问。', 'none'],
  ] as const) {
    const book = pair()
    book.facts.matters.push({ ...book.facts.matters[0]!, title: '读书报告', id: 'essay' })
    book.facts.checkIns = [
      {
        id: 'ask',
        matterId: 'essay',
        original: '明晚问我一下读书报告交了没。',
        start: evening,
        end: evening + 90,
        topic: 'submitted',
        stop: 'none',
      },
    ]
    const store = memory(book)
    const decisions: unknown[] = []
    const r = await receive(store, say(name), monday, async (s, i) => {
      const value = await ask(s, i)
      decisions.push(value)
      return value
    })
    const { facts, preparations, inbox } = (await store.load(owner)).book
    const kept = facts.checkIns?.some((q) => q.id === 'ask' && !q.awaiting && q.start === evening)
    const finished = !!facts.progress?.some(
      (p) => p.matterId === 'essay' && p.status === 'finished',
    )
    const match =
      !inbox.length &&
      r.outcome.kind === expected &&
      kept === (expected !== 'stop') &&
      finished === (expected === 'report') &&
      preparations![0]!.step.kind === 'end' &&
      preparations![1]!.step.kind === 'read' &&
      !preparations![1]!.hold &&
      preparations![1]!.notify
    record({ name, decisions, reply: r.reply, kept, finished, match })
  }
}

// 固定一次实际出现过的漏项，只让目标模型核对遗漏的委托。对照后半句确实也有改动的情况。
export async function omitted(ask: Ask, record: (row: object) => void) {
  for (const [name, unchanged] of [
    ['论文照旧，相机别查了。', true],
    ['相机别查了，冬令营的要求也只留着就好，别来找我。', false],
  ] as const) {
    const store = memory(pair())
    const decisions: unknown[] = []
    const r = await receive(store, say(name), update.checked, async (s, i) => {
      if (JSON.parse(i).在办委托)
        return {
          items: [{ id: 1, change: '停止准备', quote: '相机别查了', name: '相机' }],
        }
      if (!JSON.parse(i).当前准备的本人交代)
        return { scope: 'other', date: false, follow: { kind: 'none' } }
      const value = await ask(s, i)
      decisions.push(value)
      return value
    })
    const b = (await store.load(owner)).book
    const [first, second] = b.preparations!
    const match =
      decisions.length === 1 &&
      second!.step.kind === 'read' &&
      (unchanged
        ? !b.inbox.length && first!.step.kind === 'end' && first!.step.reason === '本人已叫停'
        : b.inbox.length === 1 && r.outcome.kind === 'invalid' && first!.step.kind === 'read')
    record({ name, decisions, reply: r.reply, match })
  }
}

// 独立场景从两句普通对话开始，既不指定当前事项，也不预置已经确认的委托。
export async function handoff(ask: Ask, record: (row: object) => void) {
  for (const [name, answer, expected] of [
    ['越野赛不用查了，印刷的事照旧。', '', '查停'],
    ['算了，那个不用你接着查了。', '印刷', '停查'],
    ['印刷那边继续查，结果留着就好。越野赛我不去了。', '', '存停'],
  ] as const) {
    const book = pair()
    delete book.preparations
    book.facts.wishes = []
    const [poster, race] = book.facts.matters
    poster!.title = '社团海报'
    race!.title = '定向越野赛'
    book.facts.grants[0]!.sources = ['文印中心公告']
    book.facts.grants[1]!.sources = ['赛事须知']
    const store = memory(book)
    const decisions: unknown[] = []
    const model: Ask = async (s, input) => {
      const value = await ask(s, input)
      decisions.push(value)
      return value
    }
    const replies: string[] = []
    const start = async (text: string, id: string, target: string, now: number) => {
      const r = await receive(store, say(text, id), now, model)
      replies.push(r.reply)
      return (
        r.outcome.kind === 'propose' &&
        r.matterId === target &&
        confirmPreparation(
          store,
          owner,
          { turn: id, edition: '本学期', notify: true, limit: 3, proposal: r.outcome },
          now,
        )
      )
    }
    const ok =
      (await start(
        '社团海报交给我了。帮我查下印刷要求，得提前预约的话告诉我。',
        'poster',
        'project',
        monday,
      )) &&
      (await start(
        '还想参加定向越野赛。帮我看看参赛要求，要我提前办手续就说一声。',
        'race',
        'camp',
        monday + 1,
      ))
    if (!ok) {
      record({ name, replies, decisions, match: false })
      continue
    }
    const first = await receive(store, say(name), update.checked, model)
    replies.push(first.reply)
    const paused = (await store.load(owner)).book.preparations!.every((j) => !!j.hold)
    if (answer && first.outcome.kind !== 'invalid') {
      const r = await receive(store, say(answer, 'answer'), release, model)
      replies.push(r.reply)
    }
    const b = (await store.load(owner)).book
    const result = b.preparations!.map((j) =>
      j.hold ? '待定' : j.step.kind === 'end' ? '停' : j.notify ? '查' : '存',
    )
    record({
      name,
      replies,
      decisions,
      result,
      match: !b.inbox.length && paused === !!answer && result.join('') === expected,
    })
  }
}
