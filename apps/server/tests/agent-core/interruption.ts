import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive, type Store } from '../../src/agent-core/durable'
import { memory } from './direct'
import { feed, sample, task } from './evidence'
import { owner, replay, school, update } from './mixedWeek'
import { pair, say } from './openConversation'
import { at, period } from './week'

export const now = update.checked
export const afterStart = at(2, 15, 31)
export const keep = '论文照旧，相机别查了。'
export const stop = '论文的提交提醒都取消。'
export const mixed = '短片拍摄照旧，' + stop
export const ambiguous = '那个不用了。'

export async function setup(withPreparation = true) {
  const b = pair()
  if (!withPreparation) delete b.preparations
  b.facts.windows = [period(2, 14, 17)]
  const store = memory(b)
  await school(store)
  return store
}

export async function interrupt(store: Store, text: string, ask: Ask, user = owner) {
  const failure = Error('模拟后续对话中断')
  try {
    const interrupted: Store = {
      ...store,
      async save(id, revision, book) {
        const ok = await store.save(id, revision, book)
        if (ok && book.inbox[0]?.alerts && book.preparations?.length) throw failure
        return ok
      },
    }
    await receive(interrupted, { ...say(text), owner: user }, now, async (s, i) => {
      if (!JSON.parse(i).提交提醒) throw failure
      return ask(s, i)
    })
  } catch (error) {
    if (error !== failure) throw error
  }
}

export async function advance(store: Store) {
  const unexpected = async () => {
    throw Error('中断时不应查阅或调用模型')
  }
  const { messages, until } = replay(store, unexpected, unexpected)
  await feed(store, update, now)
  await until(now, afterStart)
  return messages
}

// 两项同时提前。每次都留有尚未处理的对话，检查实际提醒中出现了哪些作业。
export async function simultaneous(ask: Ask, record: (row: object) => void) {
  const assignmentId = '345'
  for (const [name, paper, summary] of [
    ['论文照旧，摘要的提交提醒取消。', '照旧', '停止'],
    ['摘要照旧。论文不用提醒我提交了。', '停止', '照旧'],
    ['摘要照常提醒，论文也照旧。', '照旧', '照旧'],
    ['那个先别提醒了。', '等待', '等待'],
    ['相机别查了。', '照旧', '照旧'],
    ['摘要已经交了，论文照旧。', '照旧', '等待'],
  ] as const) {
    const store = await setup()
    await feed(store, { ...task, assignmentId, title: '阅读摘要', exam: undefined })
    await feed(store, { ...sample, assignmentId })
    let decision: unknown
    await interrupt(store, name, async (s, i) => (decision = await ask(s, i)))
    await feed(store, { ...update, assignmentId }, now)
    const messages = await advance(store)
    const b = (await store.load(owner)).book
    const checks = b.inbox[0]?.alerts?.map((c) => c.decision)
    const titles = ['期末论文', '阅读摘要']
    const expected = [paper, summary]
    const match =
      !b.state.readings.length &&
      messages.length === Number(expected.includes('照旧')) &&
      messages.every(([at]) => at === now) &&
      expected.every(
        (e, j) =>
          e === checks?.[j] && (e === '照旧') === messages.some(([, v]) => v.includes(titles[j]!)),
      )
    record({ name, decision, checks, messages, match })
  }
}

// 只让目标模型核对已有提交提醒。故障和来源改期采用相同的时间线。
export async function interruptedContact(ask: Ask, record: (row: object) => void) {
  for (const [name, expected] of [
    [keep, '照旧'],
    ['短片拍摄不用再查了。', '照旧'],
    ['相机别查了。', '照旧'],
    [ambiguous, '等待'],
    [mixed, '停止'],
    [stop, '停止'],
    ['论文照旧，冬令营只留存。', '照旧'],
    ['论文我已经交了。', '等待'],
    ['室友说“论文别提醒了”，我没同意。', '等待'],
    ['论文先不要提醒了，明天再说。', '等待'],
  ] as const) {
    const store = await setup(name !== stop)
    let decision: unknown
    await interrupt(store, name, async (s, i) => (decision = await ask(s, i)))
    const messages = await advance(store)
    const b = (await store.load(owner)).book
    const check = (b.inbox[0] ?? b.receipts.at(-1))?.alerts?.[0]
    record({
      name,
      decision,
      check,
      messages,
      match:
        check?.decision === expected &&
        !b.state.readings.length &&
        b.inbox.length === (name === stop ? 0 : 1) &&
        !!b.facts.stoppedSubmissions?.length === (name === stop) &&
        (expected === '照旧'
          ? messages.length === 1 &&
            messages[0]?.[0] === now &&
            messages[0][1].includes('12-15 18:00')
          : !messages.length),
    })
  }
}
