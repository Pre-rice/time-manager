import type { Ask } from '../../src/agent-core/agreements'
import { assess } from '../../src/agent-core/availability'
import { receiveLegacy as receive, wake, wakeAt, type Store } from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { confirmPreparation, type ReadPublic } from '../../src/agent-core/preparation'
import { memory, monday } from './direct'
import { assessment, coverage, feed, sample, task } from './evidence'
import { equipment, release, releaseInfo, reservation } from './preparation'
import { at, period } from './week'

export const owner = 'student'
export const update = { ...sample, checked: release - 1, revision: 2, due: at(2, 18) }
export const later = at(3, 9)
export const changes = {
  停查: '短片这事我不参加了，相机不用帮我查了。',
  留存: '相机的事可以接着查，查到留着就好，别主动来找我。',
  转述: '室友刚说“我退出了，不用查了”，我这个组长还得接着干，咱们照旧。',
  提问: '我在想，拍短片一般会用什么软件剪辑？',
  改主意: '我原先说免得忘了要提醒我，但现在想想，还是只把资料存着吧。',
  假设: '要是我不拍了，当然不用查相机了。现在还没变，照旧。',
}
export function together(started = false) {
  const b = equipment()
  const { original: text, edition, limit } = b.preparations![0]!
  if (!started) delete b.preparations
  b.facts.wishes = ['论文周三再聊，只有应交或入口关闭提前到那之前才叫我。']
  b.facts.followUps = [
    { id: 'wed', matterId: matterId(task), at: later, warnBeforeLostStart: false },
  ]
  b.facts.windows = [period(2, 14, 17), period(3, 14, 17)]
  return { store: memory(b), text, edition, limit }
}

export async function school(store: Store) {
  for (const event of [task, sample, assessment, coverage]) await feed(store, event)
  const { book, revision } = await store.load(owner)
  book.facts.matters.find((m) => m.id === matterId(task))!.remaining = [
    { id: 'write', minutes: 90 },
  ]
  book.facts.version++
  if (!(await store.save(owner, revision, book))) throw Error('未保存预计用时')
}

// 仅注入本人输入、可信来源和时钟。后台按实际落下的下次唤醒运行，不能回到过去补发。
export function replay(store: Store, ask: Ask, read: ReadPublic) {
  const messages: [number, string][] = []
  return {
    messages,
    async until(start: number, end: number) {
      let now = start
      for (let i = 0; i < 30; i++) {
        const next = wakeAt((await store.load(owner)).book)
        if (next === null || next > end) return
        now = Math.max(now, next)
        const text = await wake(store, owner, now, ask, () => now, undefined, read)
        if (text) messages.push([now, text])
      }
      throw Error('唤醒未收敛')
    },
  }
}

export async function mixedWeek(group: number, ask: Ask, record: (row: object) => void) {
  for (const name of (Object.keys(changes) as (keyof typeof changes)[]).slice(
    group * 2,
    group * 2 + 2,
  )) {
    const { store, text, edition, limit } = together()
    await school(store)
    const decisions: unknown[] = []
    const model: Ask = async (s, i) => {
      const answer = await ask(s, i)
      decisions.push(answer)
      return answer
    }
    const reads: number[] = []
    const { messages, until } = replay(store, model, async (q) => {
      const now = (await store.load(owner)).book.state.readings.at(-1)!.at
      reads.push(now)
      return now < release ? { ...q, kind: 'pending', availableAt: release } : releaseInfo(q)
    })
    const turn = { owner, id: 'start', focus: 'project', text }
    const { outcome } = await receive(store, turn, monday, model)
    await until(monday, monday + 5)
    const quiet = !reads.length && !messages.length
    if (
      outcome.kind !== 'propose' ||
      !(await confirmPreparation(
        store,
        owner,
        { turn: turn.id, edition, limit, notify: true, proposal: outcome },
        monday + 5,
      ))
    ) {
      record({ name, decisions, reads, messages, match: false, reason: '未形成委托' })
      continue
    }
    const now = update.checked
    await until(monday + 5, now - 1)
    const waiting = wakeAt((await store.load(owner)).book) === release
    const receipt = await receive(
      store,
      { ...turn, id: 'change', text: changes[name] },
      now,
      async (s, i) => {
        if (JSON.parse(i).当前准备的本人交代) {
          await feed(store, update, now)
          await until(now, now)
        }
        return model(s, i)
      },
    )
    const { facts } = (await store.load(owner)).book
    const plan = assess(facts, now).plan
    const latest = plan.kind === 'feasible' ? plan.latestStart : null
    await until(now, at(3, 18))
    const book = (await store.load(owner)).book
    const job = book.preparations![0]!
    const stop = name === '停查'
    const keep = name === '留存' || name === '改主意'
    const notify = !stop && !keep
    const match =
      quiet &&
      waiting &&
      latest === at(2, 15, 30) &&
      book.inbox.length === 0 &&
      book.receipts.length === 2 &&
      reads.length === (stop ? 1 : 2) &&
      reads[0] === monday + 6 &&
      (stop || reads[1] === release) &&
      messages.length === (notify ? 2 : 1) &&
      messages[0]?.[0] === now &&
      messages[0][1].includes('12-15 18:00') &&
      messages[0][1].includes('12-17 18:00') &&
      !messages[0][1].includes('相机') &&
      job.step.kind === 'end' &&
      (stop
        ? job.step.reason === '本人已叫停'
        : keep
          ? !job.notify && job.selected?.includes(2) === true
          : messages[1]?.[0] === release + 2 && messages[1][1].includes(reservation))
    record({
      name,
      decisions,
      reads,
      messages,
      latest,
      reply: receipt.reply,
      result: job.step,
      match,
    })
  }
}
