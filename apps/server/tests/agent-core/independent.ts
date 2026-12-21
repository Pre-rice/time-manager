import { receive, type Store } from '../../src/agent-core/durable'
import { work, workAt, recoveryPlan } from '../../src/agent-core/worker'
import { type Ask } from '../../src/agent-core/agreements'
import { memory, monday, evening, accept } from './direct'
import { guide, project, release, readGuide } from './preparation'

export function scene(owner = 'student') {
  const b = project(owner)
  const job = b.preparations![0]!
  job.scope = b.facts.grants[0]!
  job.confirmation = 'confirmed'
  job.next = release
  job.step = { kind: 'read', source: guide }
  b.facts.matters.push(
    { id: 'art', title: '社团海报', due: null, done: false, remaining: null },
    { id: 'tape', title: '婚礼录像', due: null, done: false, remaining: null },
  )
  return b
}
export const request = { ...accept, follow: { ...accept.follow, stop: 'none' } }
export const poster = {
  id: 'art',
  owner: 'student',
  focus: 'art',
  text: '明晚问我一次海报做完了吗。',
}
export const stop = {
  id: 'stop',
  owner: 'student',
  conversation: 'main',
  text: '冬令营不用再查了。',
}
export const tape = {
  id: 'tape',
  owner: 'student',
  focus: 'tape',
  text: '明晚问我一次录像剪完了吗。',
}
export const stopped = {
  items: [{ id: 1, change: '停止准备', quote: '冬令营不用再查了', name: '冬令营' }],
}
export async function stalled(store: Store, text = stop.text, owner = stop.owner) {
  await receive(store, { ...poster, owner }, monday, async () => request)
  await receive(store, { ...stop, owner, text }, monday + 1, async () => null)
}

// 第一项撤回无结果，后到的独立询问使用待测判断。只沿存储的时间推进，不人工恢复。
export async function trial(ask: Ask, text = stop.text, input = tape, initial = scene()) {
  let store = memory(initial)
  await stalled(store, text)
  let calls = 0,
    failures = 1,
    reads = 0
  const model: Ask = async (s, i) => {
    if (JSON.parse(i).本人这次说 === text) {
      failures++
      return null
    }
    calls++
    return ask(s, i)
  }
  const r = await receive(store, input, monday + 2, model)
  const load = async () => (await store.load(stop.owner)).book
  store = memory(JSON.parse(JSON.stringify(await load())))
  let now = monday + 2
  for (let i = 0; i < 24; i++) {
    const next = workAt(await load())
    if (next === null || next > evening + 120) break
    now = Math.max(next, now)
    await work(
      store,
      stop.owner,
      now,
      model,
      () => now,
      undefined,
      async (q) => {
        reads++
        return readGuide(q)
      },
    )
    if (i === 23) throw Error('后台工作未收敛')
  }
  const b = await load()
  return {
    outcome: r.outcome.kind,
    reply: r.reply,
    calls,
    failures,
    reads,
    pending: b.inbox.map((e) => e.turn.id),
    blocked: recoveryPlan(b)?.kind,
    contacts: b.state.contacts.map((c) => [c.at - evening, c.checkIn]),
  }
}
