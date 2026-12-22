import type { Ask } from './agreements'
import { deliverDue, wake, type Store } from './durable'
import type { Lookup } from './inquiry'
import type { ReadPublic } from './preparation'
import { work } from './worker'

type Result = NonNullable<Awaited<ReturnType<typeof work>>>
type Runtime = {
  clock(): number
  next(): Promise<boolean>
  services(owner: string): { ask: Ask; lookup?: Lookup; readPublic?: ReadPublic }
  result(value: Result): void
  failed(owner: string, error: unknown): void
  concurrency: number
}

// 各类任务独立限流，慢判断不能占用到点约定的执行机会。只保留尚未轮到的账号顺序，
// 每轮重查索引，绝不沿用上轮的事项、授权或判断。退出时等待已开始的任务。
export async function runWorker(store: Store, runtime: Runtime) {
  const { concurrency } = runtime
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error('并发数无效')
  const clock = () => runtime.clock()
  function lane(run: (owner: string) => Promise<Result | undefined>) {
    const active = new Map<string, Promise<void>>()
    const waiting = new Set<string>()
    function dispatch(due: Set<string>) {
      const remaining = new Set(due)
      for (const owner of waiting) if (!due.has(owner)) waiting.delete(owner)
      for (const owner of due) if (!active.has(owner)) waiting.add(owner)
      for (const owner of waiting) {
        if (active.size >= concurrency) break
        waiting.delete(owner)
        remaining.delete(owner)
        const task = run(owner)
          .then((result) => {
            if (result) runtime.result(result)
          })
          .catch((error) => runtime.failed(owner, error))
          .finally(() => active.delete(owner))
        active.set(owner, task)
      }
      return remaining
    }
    return { dispatch, active }
  }
  const reminders = lane(async (owner) => {
    const { ask, lookup, readPublic } = runtime.services(owner)
    const text = await wake(store, owner, clock(), ask, clock, lookup, readPublic)
    return text ? { kind: 'contact', owner, text } : undefined
  })
  const immediate = lane(async (owner) => {
    const text = await deliverDue(store, owner, clock)
    return text ? { kind: 'contact', owner, text } : undefined
  })
  const recovery = lane(async (owner) =>
    work(store, owner, clock(), runtime.services(owner).ask, clock, 'recovery'),
  )
  try {
    do {
      const now = clock()
      const due = new Set(await store.due(now, 'wake'))
      // 账号的上轮回顾还没返回，或其余账号占满了并发数，仍可独立履约。
      immediate.dispatch(reminders.dispatch(due))
      const pending = new Set(await store.due(now, 'work'))
      for (const owner of due) pending.delete(owner)
      recovery.dispatch(pending)
    } while (await runtime.next())
  } finally {
    await Promise.all([
      ...reminders.active.values(),
      ...immediate.active.values(),
      ...recovery.active.values(),
    ])
  }
}
