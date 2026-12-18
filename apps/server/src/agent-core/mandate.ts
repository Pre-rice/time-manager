import type { Snapshot } from './actions'
import type { Preparation } from './preparation'

export type Proposal = {
  kind: 'propose'
  original: string
  previous?: string[]
  notify: boolean
  grant: Snapshot['grants'][number]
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
