import { z } from 'zod'
import type { Ask } from './agreements'
import type { Snapshot } from './actions'
import type { Preparation } from './preparation'
import { matchesPause } from './duration'

export type Proposal = {
  kind: 'propose'
  original: string
  previous?: string[]
  notify: boolean
  grant: Snapshot['grants'][number]
}

const revision = z.strictObject({
  change: z.enum(['停止准备', '今天暂停', '只查不说', '追加限制', '重新确认', '没有改变']),
  quote: z.string().trim().min(1),
  date: z.boolean().optional(),
})

// 对已生效的委托单独判断。通用对话中的“无跟进”不能隐式续用查阅和联系许可。
export async function revisionOf(
  ask: Ask,
  title: string,
  originals: string[] | undefined,
  notify: boolean,
  text: string,
) {
  const raw = await ask(
    `你正在按本人的委托准备资料。只判断这次发言对你接下来查阅、主动联系本人的许可有什么影响。以本人现在的决定为准，分清别人的话、假设和本人的意愿。
只输出 JSON {"change":"决定","quote":"本次发言中支持判断的连续原话"}。
停止准备：本人放弃了此事或不再让你查。今天暂停：本人明确只在今天暂停查阅，原话保留期限。其他临时限制用重新确认。
只查不说：本人取消主动联系，或只让保留资料。
追加限制：本人仍要主动联系，只增加了必须同时满足的条件。
重新确认：本人想替换、放宽条件或改动含义不清。
没有改变：明确照旧，或说的是别的事、单纯提问、假设或转述。
若本人同时询问这件事已有的应交日期，可加 "date":true。`,
    JSON.stringify({
      当前事项: title,
      当前准备的本人交代: originals,
      允许有条件主动联系: notify,
      本人这次说: text,
    }),
  )
  const result = revision.safeParse(raw).data
  if (!result || !text.includes(result.quote)) return
  if (
    !validPause(result.change, text, title) ||
    (result.change === '今天暂停' && !validPause(result.change, result.quote, title))
  )
    return { ...result, change: '重新确认' as const }
  return result
}

export function validPause(change: string, statement: string, title: string) {
  return (
    (change !== '今天暂停' && change !== '停止准备') ||
    matchesPause(statement, [title], change === '今天暂停')
  )
}

// 只接受按顺序保存的完整交代。旧版拆分记录不能被误当成已复核的新委托。
export function conditions(job: Preparation) {
  const lines = job.mandate
  if (
    Array.isArray(lines) &&
    lines[0] === job.original &&
    lines.every((s) => typeof s === 'string' && s.trim())
  )
    return lines
  return undefined
}

export function retained() {
  return { kind: 'end', reason: '保留资料，不主动联系', retained: true } as const
}

// 停查、仅取消联系、暂停等完整重述，均不能让旧的待发结论继续生效。
export function restrict(
  job: Preparation,
  change: '停止准备' | '只查不说' | '修订条件' | { until: number; now: number },
) {
  if (typeof change === 'object') {
    if (change.now >= change.until) return '暂停时段已过，未改变后续安排。'
    if (job.step.kind === 'running') {
      job.step = { kind: 'end', reason: '暂停时尝试已开始' }
      return '这次准备已中断，不再采用返回的结果，也不会自动重试。'
    }
    job.next = Math.max(job.next, change.until)
    if (job.hold || job.step.kind === 'paused') return '仍在等你确认，不会自动恢复。'
    return '今天暂停查阅和转达。明天起仍按原委托和授权范围办理。'
  }
  // 不再转达只收回联系许可，不能替本人回答“是否继续查阅”。
  if (change === '只查不说' && job.hold) {
    job.notify = false
    return '不再主动转达。是否继续查阅仍在等你确认。'
  }
  delete job.hold
  if (change === '修订条件') {
    delete job.reading
    job.step = { kind: 'paused' }
    return '准备已暂停。请重新说明想查什么、什么时候联系你。'
  }
  job.notify = false
  if (change === '停止准备') {
    job.step = { kind: 'end', reason: '本人已叫停' }
    return '已停止查阅，不再主动转达。'
  }
  if (job.step.kind === 'share' || job.step.kind === 'verify') job.step = retained()
  return job.step.kind === 'paused' ? '准备仍暂停，已取消主动转达。' : '保留准备，不再主动转达。'
}

// 模型可能把撤回当成收紧。先撤销待发结论，修订只有在本人确认后才能生效。
export function suspendForRevision(job: Preparation, proposal: Proposal) {
  if (!job.notify) return '当前只保留资料，不会主动联系。'
  delete job.reading
  if (job.step.kind === 'running' || job.decisions >= job.limit) {
    job.step = { kind: 'end', reason: '修订时无法继续核对' }
    return '旧提醒已取消。这次没能按新条件核实，不会主动联系。'
  }
  const read = job.step.kind === 'read' ? job.step : undefined
  job.step = { kind: 'paused', ...(read && { read }) }
  if (!proposal.previous) return '准备已暂停，请重新说明委托。'
  return (
    '旧提醒已暂停。你刚说「' +
    proposal.original +
    '」。如果还要我在新旧条件都满足时主动联系，请确认这次更改。'
  )
}
