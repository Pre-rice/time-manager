import {
  initial,
  margin,
  review,
  settle,
  type Decide,
  type Snapshot,
} from '../../src/agent-core/review'

export function at(day: number, hour: number, minute = 0) {
  // 2026 年 12 月 14 日为周一，day = 1。
  return Date.UTC(2026, 11, 13 + day, hour - 8, minute) / 60000
}

export function period(day: number, start = 19, end = 21) {
  return { start: at(day, start), end: at(day, end) }
}

export function week(): Snapshot {
  return {
    owner: 'student',
    version: 1,
    cadence: 24 * 60,
    lead: 60,
    wishes: ['如果再等就排不开了，至少提前一小时告诉我。'],
    followUps: [],
    grants: [],
    windows: [1, 2, 3, 4].map((day) => period(day)),
    bookings: [period(2), period(3)],
    matters: [
      {
        id: 'report',
        title: '报告',
        due: at(5, 9),
        done: false,
        remaining: [{ id: 'r', minutes: 90 }],
      },
      {
        id: 'talk',
        title: '演示',
        due: at(5, 9),
        done: false,
        remaining: [{ id: 't', minutes: 90 }],
      },
    ],
  }
}

// 仅用于回放的固定策略。只针对样例中明确的提前量，不模拟自然语言理解。
const calendarOnly = ({ capacity, facts, contacts, now }: Parameters<Decide>[0]) => {
  const plan = capacity.plan
  if (plan.kind === 'empty' && (capacity.unknown.length || capacity.unverified.length))
    return { kind: 'quiet', reason: '缺少剩余工作量或进展证据' }
  if (plan.kind !== 'feasible' || plan.latestStart > now + facts.lead + margin)
    return { kind: 'quiet', reason: '没有临近的可行起点需要提示' }
  const ids = [...new Set(plan.example.map((p) => p.matterId))]
  if (contacts.some((c) => c.subjects.some((s) => ids.includes(s.id))))
    return { kind: 'quiet', reason: '已提过本组事项' }
  const names = facts.matters
    .filter((m) => ids.includes(m.id))
    .map((m) => m.title)
    .join('、')
  return {
    kind: 'contact',
    matters: ids,
    text: `按你估计的用时和现有安排，${names}再往后就排不开了。要一起看看怎么安排吗？`,
  }
}

export const baseline: Decide = async (context) => {
  const result = calendarOnly(context)
  if (context.offers.length && result.kind === 'quiet') return { kind: 'offer', index: 0 }
  return result
}

export async function replay(
  facts: Snapshot,
  until: number,
  decide: Decide = baseline,
  sources: ReadonlyMap<string, string> = new Map(),
) {
  let state = initial(facts.owner, at(0, 10))
  const trace = []
  while (state.next <= until) {
    const now = state.next
    const cycle = await review(state, facts, now, decide)
    if (!cycle) throw new Error('时钟已到，但没有触发回顾')
    const outcome = settle(cycle.state, facts, now, sources)
    state = outcome.state
    trace.push({ ...cycle, outcome: outcome.result })
    if (
      state.next <= now &&
      state.readings.length === cycle.state.readings.length &&
      state.contacts.length === cycle.state.contacts.length
    )
      throw new Error('回放时钟未前进，且未取得新的读取记录')
  }
  return { state, trace }
}

export function application(): Snapshot {
  return {
    ...week(),
    windows: [],
    bookings: [],
    wishes: ['我还没决定是否要申请这个项目。可以先查公开要求，有需要提前办的事情再告诉我。'],
    matters: [{ id: 'project', title: '考虑申请项目', due: null, done: false, remaining: null }],
    grants: [
      { id: 'g', matterId: 'project', sources: ['official', 'faq'], until: at(4, 9), reads: 1 },
    ],
  }
}

export function examples() {
  const free = week()
  free.bookings = [period(2)]
  const fragments = week()
  fragments.windows.push(period(3, 15, 16))
  fragments.bookings = [period(2), period(3, 20, 21)]
  const reserved = week()
  reserved.bookings.push({ ...period(1), blockId: 'r' }, { ...period(4), blockId: 't' })
  const rest = week()
  rest.quietUntil = at(2, 8)
  const unknown = week()
  unknown.matters[1]!.remaining = null
  const single = week()
  single.matters.pop()
  return {
    两件事争用周四: week(),
    周三多两小时: free,
    周三多两段一小时: fragments,
    两件事都已安排: reserved,
    暂时不打扰: rest,
    用时未知: unknown,
    只有一件事: single,
  }
}
