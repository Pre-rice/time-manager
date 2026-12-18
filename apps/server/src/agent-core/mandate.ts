import type { Snapshot } from './actions'
import type { Preparation } from './preparation'

export type Proposal = {
  kind: 'propose'
  original: string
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

// 只追加限制。更换目标或放宽条件需要另行确认。
export function narrow(job: Preparation, original: string, now: number) {
  if (!job.notify) return '当前只保留资料，不会主动联系。'
  const current = conditions(job)
  delete job.reading
  if (!current || !original.trim()) {
    job.step = { kind: 'paused' }
    return '没能核对新条件，已暂停这项准备。'
  }
  current.push(original)
  if (job.step.kind === 'share' || job.step.kind === 'verify') {
    job.step = { kind: 'verify' }
    job.next = now
  }
  if (job.step.kind === 'running' || job.decisions >= job.limit) {
    job.step = { kind: 'end', reason: '已收紧条件，无法继续核对' }
    return '旧提醒已取消。这次没能按新条件核实，不会主动联系。'
  }
  return '保留之前的条件，还要同时满足你刚加的限制才联系你。'
}
