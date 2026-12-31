import type { assess, Job } from './availability'
import type { Snapshot } from './actions'
import { describeSubmission } from './submission'

type Capacity = ReturnType<typeof assess>

// 只记已经解释过的工作段。换截止或重新估时需要重新看，单纯过了几分钟不催第二遍。
export function riskKeys(jobs: Job[]) {
  return jobs.map((j) => JSON.stringify([j.matterId, j.id, j.stage, j.minutes, j.due])).sort()
}

export type Conflict = {
  kind: 'conflict'
  matters: string[]
  keys: string[]
  text: string
}

export function conflicts(
  facts: Snapshot,
  capacity: Capacity,
  time: (t: number) => string,
  separate?: ReadonlySet<string>,
) {
  const { plan, jobs, free, unplaceable } = capacity
  const result: Conflict[] = []
  const item = (id: string) => facts.matters.find((m) => m.id === id)!
  function add(group: Job[], text: string) {
    const matters = [...new Set(group.map((j) => j.matterId))]
    const evidence = matters
      .filter((id) => !separate?.has(id))
      .map((id) => describeSubmission(item(id), time))
      .filter(Boolean)
    result.push({
      kind: 'conflict',
      matters,
      keys: riskKeys(group),
      text: [text, ...evidence].join('\n'),
    })
  }
  for (const id of new Set(unplaceable.map((j) => j.matterId))) {
    const group = unplaceable.filter((j) => j.matterId === id)
    const { due, minutes, stage } = group.reduce((a, b) => (a.minutes >= b.minutes ? a : b))
    const longest = free.reduce((max, p) => Math.max(max, Math.min(p.end, due) - p.start), 0)
    const slot = longest ? `最长的空档只有 ${longest} 分钟` : '没找到可用空档'
    const step = stage === 'submission' ? '提交' : '工作'
    add(
      group,
      `「${item(id).title}」有一段${step}需要连续 ${minutes} 分钟，按目前的安排，${time(due)} 前${slot}。要一起看看能腾出哪段时间吗？`,
    )
  }
  if (plan.kind === 'infeasible') {
    const group = plan.conflict.map((id) => jobs.find((j) => j.id === id)!)
    const title = (j: Job) => `「${item(j.matterId).title}」`
    const needs = group.map((j) => title(j) + '（' + j.minutes + ' 分钟）').join('、')
    const distinct = new Set(group.map(title)).size === group.length
    const choices =
      distinct && group.length <= 3
        ? plan.alternatives.map(({ without, latestStart }) => {
            const other = group.filter((j) => j.id !== without)
            return other.length === 1
              ? `如果把这段时间留给${title(other[0]!)}，最晚 ${time(latestStart)} 开始。`
              : `若能另找时间做${title(group.find((j) => j.id === without)!)}，另外两段最晚 ${time(latestStart)} 开始。`
          })
        : []
    add(
      group,
      needs +
        '各自有空档，但按目前的安排没法全排下。' +
        (choices.length ? '\n' + choices.join('\n') + '\n' : '') +
        '你想先保住哪段时间？',
    )
  }
  return result
}
