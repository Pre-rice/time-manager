import type { Ask } from '../../src/agent-core/agreements'
import { receiveTogether, wake, type Store, type Turn } from '../../src/agent-core/durable'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import type { PublicQuery } from '../../src/agent-core/preparation'
import { serviceReady, work, workAt } from '../../src/agent-core/worker'
import { late, choose } from './conditions'
import { evening, memory } from './direct'
import { owner } from './mixedWeek'
import { pair, say } from './openConversation'
import { guide, proof, releaseInfo } from './preparation'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { move, setup } from './sharedDays'
import { answer } from './sharedReading'

export const now = evening + 1
export const checkIn = (text: string, id = 'reply') => ({ ...say(text, id), replyToCheckIn: 'ask' })
export const stopCamp = '冬令营别查了。'
export const restart = async (s: Store) => memory(JSON.parse(JSON.stringify(await saved(s))))

// 先按原约定问生态学。19:01 本人回答，随后三门课改期，19:02 两份资料发布，21:15 有空剪片。
export async function beforeQuestion(cameraAt = now + 1) {
  const b = await saved(await setup())
  const jobs = pair()
  jobs.facts.grants[1]!.sources = [guide]
  jobs.preparations![1]!.step = { kind: 'read', source: guide }
  b.facts.matters.push(...jobs.facts.matters)
  b.facts.grants.push(...jobs.facts.grants)
  b.preparations = jobs.preparations!
  for (const p of b.preparations) p.next = p.matterId === 'project' ? cameraAt : now + 1
  b.facts.version++
  return memory(b)
}

export async function startDay() {
  const store = await beforeQuestion()
  if (!(await wake(store, owner, evening))?.includes('生态学')) throw Error('没有按约定发问')
  return store
}

export type Service = '正常' | '漏读' | '不可用'
export const until = late + 30
export function model(service: Service) {
  const calls: string[] = []
  const ask: Ask = async (system, input) => {
    const data = JSON.parse(input)
    const text = data.本人这次说 as string | undefined
    calls.push(
      data.在办委托 || data.当前准备的本人交代
        ? '委托'
        : data.约定
          ? '分段'
          : data.提醒清单
            ? '逐项'
            : data.选项
              ? '邀请'
              : data.资料
                ? '资料'
                : '对话',
    )
    if (service === '不可用') throw new ModelUnavailable('flash', 1, until)
    if (service === '漏读') {
      if (data.约定) return { parts: [{ quote: data.本人原话, voice: '其他交代' }] }
      if (data.提醒清单) return { items: [1, 2, 3].map((id) => ({ id, effect: '无变更' })) }
    }
    if (data.选项) return choose()
    if (data.资料) return { result: '符合', reason: '本人须提前到场', cite: [2] }
    if (data.当前准备的本人交代)
      return {
        quote: text,
        change: service === '正常' && text?.includes(stopCamp) ? '停止准备' : '没有改变',
      }
    if (data.在办委托)
      return {
        items: [1, 2].map((id) =>
          id === 2 && service === '正常' && text?.includes(stopCamp)
            ? { id, quote: stopCamp, name: '冬令营', change: '停止准备' }
            : { id, quote: text, change: '没有改变' },
        ),
      }
    return answer(system, input)
  }
  return { calls, ask: Object.assign(ask, { service: 'flash' }) }
}

export const published = (q: PublicQuery) =>
  q.matterId === 'project'
    ? releaseInfo(q)
    : { ...q, kind: 'published' as const, paragraphs: ['本届报名', proof] }

export async function finishDay(store: Store, ask: Ask, restore?: { at: number; ask: Ask }) {
  await move(store, now, [0, 1, 2])
  let s = await restart(store)
  let minute = now
  const end = late + 1
  const reads: string[] = []
  const sent: string[] = []
  for (let i = 0; i < 48; i++) {
    const next = workAt(await saved(s))
    if (restore && (next === null || next >= restore.at)) {
      minute = restore.at
      s = await restart(s)
      if (!(await serviceReady(s, owner, 'flash', 1, minute))) throw Error('没有登记恢复')
      ask = restore.ask
      restore = undefined
      continue
    }
    if (next === null || next > end) {
      const b = await saved(s)
      const contacts = b.state.contacts.slice(1)
      if (contacts.map((c) => c.text).join('\n\n') !== sent.join('\n\n'))
        throw Error('站内联系与记录不符')
      return {
        reads,
        recorded: b.state.readings.map((r) => r.matterId),
        readAt: b.state.readings.map((r) => r.at - now),
        decisions: b.preparations?.map((p) => p.decisions),
        jobs: b.preparations?.map((p) => p.step.kind),
        sent: contacts.flatMap((c) =>
          c.subjects.map((o) => [ids.includes(o.id) ? ids.indexOf(o.id) + 1 : o.id, c.at - now]),
        ),
        pending: b.inbox.map((e) => e.turn.id),
        asks: b.receipts
          .filter((r) => r.outcome.kind === 'clarify' || r.reply.includes('？'))
          .map((r) => r.turn.id),
        held: b.preparations?.filter((p) => p.hold).map((p) => p.matterId),
        progress: b.facts.progress?.map((p) => [ids.indexOf(p.matterId) + 1, p.status]) ?? [],
        stopped: b.facts.stoppedSubmissions?.map((t) => ids.indexOf(t.matterId) + 1) ?? [],
      }
    }
    minute = Math.max(minute, next)
    const event = await work(s, owner, minute, ask, undefined, {
      readPublic: async (q) => {
        reads.push(q.matterId)
        return published(q)
      },
    })
    if (event?.kind === 'contact') sent.push(event.text)
  }
  throw Error('后台未能推进到晚间空档')
}

export async function day(turn: Turn, service: Service, send = receiveTogether) {
  const s = await startDay()
  const { calls, ask } = model(service)
  const receipt = await send(s, turn, now, ask)
  const result = await finishDay(s, ask)
  return { calls, reply: receipt.reply, ...result }
}
