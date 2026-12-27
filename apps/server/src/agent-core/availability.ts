import type { Submission } from './submission'

// 实验时钟统一使用自 Unix 纪元起的整数分钟，输入已按用户时区展开。
export type Period = { start: number; end: number }
export type Block = { id: string; minutes: number; stage?: 'work' | 'submission' }
export type Matter = {
  id: string
  title: string
  due: number | null
  done: boolean
  remaining: Block[] | null
  submission?: Submission
}
export type Calendar = {
  windows: Period[]
  bookings: (Period & { blockId?: string })[]
  matters: Matter[]
  progress?: {
    matterId: string
    turn: string
    at: number
    status: 'finished' | 'submitted'
    firstSubmissionTurn?: string
    blocks: Block[]
  }[]
}

// 本人进度只覆盖当时那版工作段，不改来源或日历。新增工作和重新估时都要重新试排。
export function remainingWork(calendar: Calendar, item: Matter) {
  const report = calendar.progress?.find((p) => p.matterId === item.id)
  if (!report || !item.remaining) return item.remaining
  return item.remaining.filter(
    (b) =>
      !report.blocks.some(
        (old) => old.id === b.id && old.minutes === b.minutes && old.stage === b.stage,
      ),
  )
}

function merge(periods: Period[]) {
  const merged: Period[] = []
  for (const p of periods.toSorted((a, b) => a.start - b.start)) {
    if (!Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) || p.start >= p.end)
      throw new Error('时间区间无效')
    const last = merged.at(-1)
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end)
    else merged.push({ start: p.start, end: p.end })
  }
  return merged
}

export function freeTime(calendar: Calendar, now: number) {
  const busy = merge(calendar.bookings)
  const free: Period[] = []
  for (const window of merge(calendar.windows)) {
    let start = Math.max(now, window.start)
    for (const b of busy) {
      if (b.start >= window.end) break
      if (b.start > start) free.push({ start, end: b.start })
      start = Math.max(start, b.end)
    }
    if (start < window.end) free.push({ start, end: window.end })
  }
  return free
}

export type Job = Block & { due: number; matterId: string }
type Placement = Period & { blockId: string; matterId: string }
type Plan =
  | { kind: 'empty' | 'limited' }
  | {
      kind: 'infeasible'
      conflict: string[]
      alternatives: { without: string; latestStart: number }[]
    }
  | {
      kind: 'feasible'
      latestStart: number
      example: Placement[]
      firstOptions: string[]
      binding: string[]
    }

// 反向枚举工作顺序。固定顺序下把每段尽量向后放，留给前序的选择最多。
// 同一组已放置的工作只保留起点最晚的方案。超过上限不对可行性作判断。
function schedule(jobs: Job[], free: Period[]): Plan {
  if (!jobs.length) return { kind: 'empty' }
  if (jobs.length > 12) return { kind: 'limited' }
  const plans: (Placement[] | undefined)[] = [[]]
  const first = new Map<string, number>()
  const all = (1 << jobs.length) - 1
  for (let mask = 0; mask < all; mask++) {
    const suffix = plans[mask]
    if (!suffix) continue
    const before = suffix[0]?.start ?? Infinity
    jobs.forEach((job, i) => {
      const bit = 1 << i
      if (mask & bit) return
      const next = mask | bit
      for (let j = free.length - 1; j >= 0; j--) {
        const period = free[j]!
        const end = Math.min(before, period.end, job.due)
        const start = end - job.minutes
        if (start < period.start) continue
        if (next === all) first.set(job.id, start)
        if (start > (plans[next]?.[0]?.start ?? -Infinity))
          plans[next] = [{ blockId: job.id, matterId: job.matterId, start, end }, ...suffix]
        break
      }
    })
  }
  const example = plans[all]
  if (!example) {
    // 每次剔除一段后如果仍然排不下，冲突就不必归因于它。可能有多组冲突。
    let conflict = all
    const order = jobs.map((_, i) => i).sort((a, b) => (jobs[a]!.id < jobs[b]!.id ? -1 : 1))
    for (const i of order) {
      const without = conflict & ~(1 << i)
      if (!plans[without]) conflict = without
    }
    // 极小冲突组拿掉任一段，组内剩余的工作都已有试排结果。不能据此保证组外也排得下。
    const group = order.filter((i) => conflict & (1 << i))
    return {
      kind: 'infeasible',
      conflict: group.map((i) => jobs[i]!.id),
      alternatives: group.map((i) => ({
        without: jobs[i]!.id,
        latestStart: plans[conflict ^ (1 << i)]![0]!.start,
      })),
    }
  }
  const latestStart = example[0]!.start
  // 在最晚起点仍可先做哪些工作？一个试排示例只展示其中一种顺序。
  const firstOptions = jobs.filter((job) => first.get(job.id) === latestStart).map((job) => job.id)
  // 逐个去掉不影响起点的工作，留下足以解释这个时限的一组约束。
  let mask = all
  for (let i = 0; i < jobs.length; i++) {
    const without = mask & ~(1 << i)
    if (plans[without]?.[0]?.start === latestStart) mask = without
  }
  const binding = jobs.filter((_, i) => mask & (1 << i)).map((job) => job.id)
  return { kind: 'feasible', latestStart, example, firstOptions, binding }
}

export function assess(calendar: Calendar, now: number) {
  const free = freeTime(calendar, now)
  const jobs: Job[] = []
  const unknown: string[] = []
  const unverified: string[] = []
  const reserved: string[] = []
  const seen = new Set<string>()
  for (const item of calendar.matters) {
    // 长期目标仍进入回顾，但没有截止的事项不参与硬期限试排。
    const due = item.due
    if (item.done || due === null || due <= now) continue
    const remaining = remainingWork(calendar, item)
    if (!remaining) unknown.push(item.id)
    for (const block of remaining ?? []) {
      if (seen.has(block.id) || !Number.isSafeInteger(block.minutes) || block.minutes <= 0)
        throw new Error('工作段重复或时长无效')
      seen.add(block.id)
      const bookings = calendar.bookings.filter((b) => b.blockId === block.id)
      const valid = bookings.some(
        (b) =>
          b.start >= now &&
          b.end <= due &&
          b.end - b.start >= block.minutes &&
          !calendar.bookings.some(
            (other) => other !== b && other.start < b.end && other.end > b.start,
          ),
      )
      if (valid) reserved.push(block.id)
      else if (bookings.some((b) => b.start < now)) unverified.push(block.id)
      else jobs.push({ ...block, due, matterId: item.id })
    }
  }
  // 单独也放不下的工作段保留为独立风险，不能遮住其余工作尚有的选择。
  // 若只是合在一起排不下，则不替用户选择牺牲哪一项。
  const unplaceable: Job[] = []
  const candidates = jobs.filter((job) => {
    if (free.some((slot) => Math.min(slot.end, job.due) - slot.start >= job.minutes)) return true
    unplaceable.push(job)
    return false
  })
  return {
    free,
    unknown,
    unverified,
    reserved,
    unplaceable,
    jobs,
    plan: schedule(candidates, free),
  }
}
