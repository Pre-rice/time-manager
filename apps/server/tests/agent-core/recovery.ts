import type { Ask } from '../../src/agent-core/agreements'
import {
  receiveLegacy as receive,
  resume,
  resumeContacts,
  wake,
  type Store,
} from '../../src/agent-core/durable'
import { matterId } from '../../src/agent-core/evidence'
import { lab } from './campus'
import { memory, monday } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { owner, school, update } from './mixedWeek'
import { pair, say } from './openConversation'

export async function twoCourses() {
  const store = memory(pair())
  await school(store)
  const { courseId, assignmentId } = lab
  await feed(store, lab)
  await feed(store, { ...sample, courseId, assignmentId })
  await feed(store, { ...coverage, courseId, read: null })
  return store
}

export const earlier = '论文照旧，实验报告照旧，相机的事不用帮我查了。'
export const later = '论文不用再提醒我提交了，实验报告照常提醒。'
export const correction = {
  alerts: [
    { id: 1, decision: '停止', name: '论文', quote: '论文不用再提醒我提交了' },
    { id: 2, decision: '照旧', name: '实验报告', quote: '实验报告照常提醒' },
  ],
}
export const initial = {
  alerts: [
    { id: 1, decision: '照旧', quote: '论文照旧', name: '论文' },
    { id: 2, decision: '照旧', quote: '实验报告照旧', name: '实验报告' },
  ],
}
export const mistake = {
  alerts: [{ ...initial.alerts[0], quote: '论文正常提醒' }, initial.alerts[1]],
}
export const saved = async (s: Store) => (await s.load(owner)).book

// 注入中断时保留已落库的判断。只在恢复和后到交代时使用实际评测模型。
export function recovery(name: '无结果' | '错引' | '进度' | '更正') {
  return async (ask: Ask, record: (row: object) => void) => {
    let store = await twoCourses()
    const correcting = name === '更正'
    const progress = name === '进度' || correcting
    const first = say(progress ? '论文照旧，计算机网络 · 实验报告我刚提交了。' : earlier)
    const next = say(
      correcting
        ? '我刚说错了，计算机网络 · 实验报告还没提交。论文照旧。'
        : progress
          ? '论文照常提醒，冬令营的资料不用查了。'
          : later,
      'next',
    )
    const decisions: unknown[] = []
    const model: Ask = async (s, i) => {
      const result = await ask(s, i)
      decisions.push(result)
      return result
    }
    const start = performance.now()
    await receive(store, first, monday, async (_, i) => {
      if (!JSON.parse(i).提交提醒 || name === '无结果') return null
      if (!progress) return mistake
      return { alerts: [initial.alerts[0], { id: 2, decision: '等待', quote: first.text }] }
    })
    const queued = await receive(store, next, monday + 1, model)
    store = memory(JSON.parse(JSON.stringify(await saved(store))))
    if (name === '无结果' || !queued.alerts) await resumeContacts(store, owner, monday + 2, model)
    const at = monday + 3
    await feed(store, { ...update, checked: at }, at)
    if (!progress)
      await feed(
        store,
        { ...update, checked: at, courseId: lab.courseId, assignmentId: lab.assignmentId },
        at,
      )
    const early = await wake(store, owner, at)
    const interrupted = await saved(store)
    const elapsed = () => Math.round(performance.now() - start)
    const msUntilWake = elapsed()
    const outcomes = []
    for (let i = 0; i < 2; i++) {
      const r = await resume(store, owner, at + 1, model)
      outcomes.push(r?.outcome.kind)
      if (r?.outcome.kind === 'invalid') break
      await wake(store, owner, at + 1)
    }
    const b = await saved(store)
    const replies = b.receipts.map((r) => r.reply)
    const jobs = b.preparations!.map((p) => p.step.kind)
    const reports = b.facts.progress ?? []
    const muted = b.facts.stoppedSubmissions ?? []
    const messages = b.state.contacts.map((c) => c.text)
    const match =
      queued.outcome.kind === 'queued' &&
      interrupted.inbox.length === 2 &&
      !!early?.includes(progress ? '期末论文' : '实验报告') &&
      !early.includes(progress ? '实验报告' : '期末论文') &&
      messages.length === 1 &&
      !b.state.readings.length &&
      !b.inbox.length &&
      replies.length === 2 &&
      !b.receipts.some((r) => r.outcome.kind === 'clarify' || r.reply.includes('？')) &&
      !b.preparations!.some((p) => p.hold) &&
      (correcting
        ? jobs.join() === 'read,read' &&
          !muted.length &&
          !reports.length &&
          outcomes.join() === 'report,retract'
        : progress
          ? jobs.join() === 'read,end' &&
            !muted.length &&
            reports.length === 1 &&
            reports[0]?.matterId === matterId(lab) &&
            reports[0].status === 'submitted'
          : jobs.join() === 'end,read' &&
            !reports.length &&
            muted.length === 1 &&
            muted[0]?.matterId === matterId(task) &&
            muted[0].turn === next.id)
    record({
      alerts: interrupted.inbox.map((e) => e.alerts),
      name,
      decisions,
      msUntilWake,
      ms: elapsed(),
      early,
      messages,
      jobs,
      replies,
      outcomes,
      pending: b.inbox.length,
      reports,
      muted,
      match,
    })
  }
}
