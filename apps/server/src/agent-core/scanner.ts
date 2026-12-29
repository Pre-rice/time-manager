import type { Ask } from './agreements'
import { transfer, type Address, type Delivery } from './delivery'
import { dueBatch, wakeBatch, type Store } from './durable'
import type { Lookup } from './inquiry'
import type { ReadPublic } from './preparation'
import { work, workAt } from './worker'

type Result = NonNullable<Awaited<ReturnType<typeof work>>>
export type Runtime = {
  clock(): number
  next(): Promise<boolean>
  ready?(): void
  stopped?(): boolean
  scanFailed?(scope: 'wake' | 'work' | 'delivery', error: unknown): void
  delivery?: Delivery
  services(owner: string): { ask: Ask; lookup?: Lookup; readPublic?: ReadPublic }
  result(value: Result): unknown
  failed(owner: string, error: unknown, batch?: string): void
  concurrency: number
  // 新交接与积压各自的上限。可与模型服务分开配置，默认沿用原上限。
  deliveryConcurrency?: number
}

// 各类任务独立限流，慢判断不能占用到点约定的执行机会。只保留尚未轮到的账号顺序，
// 每轮重查索引，绝不沿用上轮的事项、授权或判断。退出时等待已开始的任务。
export async function runWorker(store: Store, runtime: Runtime) {
  const { concurrency, delivery, deliveryConcurrency = concurrency } = runtime
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error('并发数无效')
  if (!Number.isSafeInteger(deliveryConcurrency) || deliveryConcurrency < 1)
    throw Error('交接并发数无效')
  const clock = () => runtime.clock()
  let closing = false
  // 交接只排账号与批次，不排正文。新联系和积压各有一组位置，慢接收端不能占用履约位置。
  // 同进程同批次每分钟最多尝试一次。跨进程依赖接收端逐项去重。
  const attempts = new Map<string, number>()
  function transfers() {
    // 每个账号最多占一席。处理完一批再排到队尾，积压多的人不能堵住其他账号。
    const queue = new Map<string, Set<string>>()
    const ready = new Set<string>()
    const active = new Map<string, Promise<void>>()
    function fill() {
      for (const owner of ready) {
        if (active.size >= deliveryConcurrency || runtime.stopped?.()) break
        ready.delete(owner)
        const batches = queue.get(owner)!
        const batch = batches.values().next().value!
        batches.delete(batch)
        if (!batches.size) queue.delete(owner)
        const id = JSON.stringify([owner, batch])
        // 另一队可能已经交接这一批。
        if (attempts.has(id)) {
          if (batches.size) ready.add(owner)
          continue
        }
        const now = clock()
        attempts.set(id, Infinity)
        const task = transfer(delivery!, { owner, batch }, clock)
          .catch((error) => runtime.failed(owner, error, batch))
          .finally(() => {
            attempts.set(id, now)
            active.delete(owner)
            if (queue.has(owner)) ready.add(owner)
            fill()
          })
        active.set(owner, task)
      }
    }
    function add(jobs: Address[]) {
      for (const { owner, batch } of jobs) {
        if (attempts.has(JSON.stringify([owner, batch]))) continue
        const batches = queue.get(owner) ?? new Set<string>()
        batches.add(batch)
        queue.set(owner, batches)
        if (!active.has(owner)) ready.add(owner)
      }
      fill()
    }
    return { add, active }
  }
  const fresh = transfers()
  const backlog = transfers()
  function lane(
    run: (owner: string, store: Store) => Promise<Result | undefined>,
    mode: 'rescan' | 'deliver' = 'rescan',
  ) {
    const active = new Map<string, Promise<void>>()
    const waiting = new Set<string>()
    function dispatch(due: Set<string>) {
      const remaining = new Set(due)
      for (const owner of waiting) if (!due.has(owner)) waiting.delete(owner)
      for (const owner of due) if (!active.has(owner)) waiting.add(owner)
      fill(remaining)
      return remaining
    }
    // 同批账号轮流占用空位。即使前一人没有到期约定、不需要写入，下一人也无需等下一轮。
    function fill(remaining?: Set<string>) {
      if (closing || runtime.stopped?.()) return
      for (const owner of waiting) {
        if (active.size >= concurrency) break
        waiting.delete(owner)
        remaining?.delete(owner)
        // 登记请求也会保存。等本次任务释放位置，再用最后一次成功写入决定是否接续。
        let next: number | null | undefined
        const local: Store =
          runtime.ready || delivery
            ? {
                load: (...args) => store.load(...args),
                due: (...args) => store.due(...args),
                pending: () => store.pending(),
                outages: () => store.outages(),
                async save(id, revision, book, batch) {
                  const saved =
                    delivery && batch
                      ? await delivery.enqueue(id, revision, book, batch)
                      : await store.save(id, revision, book)
                  if (saved) next = workAt(book)
                  return saved
                },
              }
            : store
        let batch: string | undefined
        const task = run(owner, local)
          .then(async (result) => {
            if (!result) return
            if (result.kind === 'contact') {
              batch = result.batch
              // 同一批只有一个出口。登记过的批次不得再送给不支持去重的旧回调。
              if (delivery) return fresh.add([{ owner, batch }])
            }
            await runtime.result(result)
          })
          .catch((error) =>
            batch ? runtime.failed(owner, error, batch) : runtime.failed(owner, error),
          )
          .finally(() => {
            active.delete(owner)
            // 只有独立履约可以逐个核对。常规任务要重查索引，避免为刚履约的人启动服务。
            if (mode === 'deliver') fill()
            if (
              next !== undefined &&
              ((mode === 'rescan' && waiting.size) || (next !== null && next <= clock()))
            )
              runtime.ready?.()
          })
        active.set(owner, task)
      }
    }
    return { dispatch, active }
  }
  const reminders = lane(async (owner, store) => {
    const { ask, lookup, readPublic } = runtime.services(owner)
    return wakeBatch(store, owner, clock(), ask, clock, lookup, readPublic)
  })
  // 只记本分钟已核过且没有联系的版本。索引不提供版本时照常重读。
  const checked = new Map<string, number>()
  let minute: number | undefined
  let versions = new Map<string, number>()
  const immediate = lane(async (owner, store) => {
    const at = minute
    const version = versions.get(owner)
    const result = await dueBatch(store, owner, clock)
    if (!result && version !== undefined && minute === at) checked.set(owner, version)
    return result
  }, 'deliver')
  const recovery = lane(async (owner, store) =>
    work(store, owner, clock(), runtime.services(owner).ask, clock, 'recovery'),
  )
  async function scan(now: number, scope: 'wake' | 'work') {
    try {
      return new Set(await store.due(now, scope, scope === 'wake' ? versions : undefined))
    } catch (error) {
      if (!runtime.scanFailed) throw error
      runtime.scanFailed(scope, error)
      return undefined
    }
  }
  let recovering: Promise<void> | undefined
  let polled: number | undefined
  let failure: { error: unknown } | undefined
  async function recover(channel: Delivery) {
    try {
      backlog.add(await channel.pending())
    } catch (error) {
      if (runtime.scanFailed) runtime.scanFailed('delivery', error)
      else failure = { error }
    }
  }
  try {
    do {
      const now = clock()
      if (now !== minute) {
        checked.clear()
        for (const [key, at] of attempts) if (at < now) attempts.delete(key)
      }
      if (delivery && !recovering && polled !== now) {
        polled = now
        recovering = recover(delivery).finally(() => {
          recovering = undefined
        })
      }
      minute = now
      versions = new Map()
      const due = await scan(now, 'wake')
      if (runtime.stopped?.()) break
      if (!due) continue
      // 账号的上轮回顾还没返回，或其余账号占满了并发数，仍可独立履约。
      const remaining = reminders.dispatch(due)
      for (const id of remaining)
        if (checked.has(id) && checked.get(id) === versions.get(id)) remaining.delete(id)
      immediate.dispatch(remaining)
      const pending = await scan(now, 'work')
      if (runtime.stopped?.()) break
      if (!pending) continue
      for (const owner of due) pending.delete(owner)
      recovery.dispatch(pending)
    } while (!failure && (await runtime.next()))
  } finally {
    closing = true
    await Promise.all([
      ...reminders.active.values(),
      ...immediate.active.values(),
      ...recovery.active.values(),
      recovering,
    ])
    while (fresh.active.size || backlog.active.size)
      await Promise.all([...fresh.active.values(), ...backlog.active.values()])
  }
  if (failure) throw failure.error
}
