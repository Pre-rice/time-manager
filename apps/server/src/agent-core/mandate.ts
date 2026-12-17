import { z } from 'zod'
import type { Snapshot } from './actions'
import type { Preparation } from './preparation'

const part = z.string().trim().min(1).max(100).nullish()
const axes = ['时间', '方式', '动作'] as const
export const terms = z
  .strictObject({ 时间: part, 方式: part, 动作: part })
  .transform((input) => axes.flatMap((维度) => (input[维度] ? [{ 维度, 原话: input[维度] }] : [])))
export type Term = z.infer<typeof terms>[number]
export type Clause = { original: string; terms: Term[] }

export function quotedTerms({ original, terms: parts }: Clause) {
  return (
    new Set(parts.map((p) => p.维度)).size === parts.length &&
    parts.every((p) => axes.includes(p.维度) && p.原话?.trim() && original.includes(p.原话))
  )
}

export function conditions(job: { original: string; mandate?: Clause[] }) {
  const clauses = job.mandate
  if (
    !clauses?.length ||
    clauses[0]!.original !== job.original ||
    !clauses.every((c) => Array.isArray(c.terms) && c.terms.length && quotedTerms(c))
  )
    return
  return clauses.flatMap((c) => c.terms)
}

type Grant = Snapshot['grants'][number]
export type Proposal = { kind: 'propose'; terms: Term[]; grant: Grant }

// 仅支持在原授权内再加限制。更换目标或放宽条件需要另行确认。
export function narrow(job: Preparation, clause: Clause, now: number) {
  if (!job.notify) return '当前只保留资料，不会主动联系。'
  const current = conditions(job)
  if (
    !current ||
    !clause.terms.length ||
    current.length + clause.terms.length > 6 ||
    !quotedTerms(clause)
  ) {
    delete job.checks
    job.step = { kind: 'paused' }
    return '没能核对新条件，已暂停这项准备。'
  }
  job.mandate!.push(clause)
  delete job.checks
  if (job.step.kind === 'share' || job.step.kind === 'verify') {
    job.step = { kind: 'verify' }
    job.next = now
  }
  if (job.step.kind === 'running' || job.decisions >= job.limit) {
    job.step = { kind: 'end', reason: '已收紧条件，无法继续核对' }
    return '旧提醒已取消。这次没能按新条件核实，不会主动联系。'
  }
  return (
    '保留原条件，还得同时满足「' + clause.terms.map((t) => t.原话).join('」「') + '」才联系你。'
  )
}
