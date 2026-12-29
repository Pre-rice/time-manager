import type { Store } from './durable'
import type { Delivery } from './delivery'
import { runWorker, type Runtime } from './scanner'
import { serviceReady, type RecoveryStatus } from './worker'

type Services = ReturnType<Runtime['services']>
type Cancellable<F> = F extends (...args: infer A) => infer R
  ? ((...args: [...A, AbortSignal]) => R) & Pick<F, keyof F>
  : never

type Options = Pick<Runtime, 'concurrency' | 'deliveryConcurrency' | 'failed'> & {
  result: Cancellable<Runtime['result']>
  scanFailed(scope: 'wake' | 'work' | 'outages' | 'delivery', error: unknown): void
  delivery?: { [K in keyof Delivery]: K extends 'enqueue' ? Delivery[K] : Cancellable<Delivery[K]> }
  services(owner: string): { [K in keyof Services]: Cancellable<Services[K]> }
  // 只读可信监测状态，不调用模型、不发送收件内容。没有监测端时沿用原来的恢复通知。
  status?(owner: string, service: string, signal: AbortSignal): Promise<RecoveryStatus | null>
  timeoutMs: number
}

function checkTimeout(timeout: number) {
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)
    throw Error('后台服务超时时间无效')
}

// 适配器应响应取消。即使它不配合，迟到的响应也不会回到执行层。
function bounded<A extends unknown[], T>(
  call: (...args: [...A, AbortSignal]) => Promise<T>,
  timeout: number,
) {
  return async (...args: A) => {
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = Error('后台服务响应超时')
        reject(error)
        controller.abort(error)
      }, timeout)
    })
    try {
      return await Promise.race([deadline, call(...args, controller.signal)])
    } finally {
      clearTimeout(timer)
    }
  }
}

// 可以单独运行。恢复状态来自可信监测端，保留原核验时间，不能把旧快照当成刚恢复。
export async function pollOutages(
  store: Store,
  options: Pick<Options, 'concurrency' | 'timeoutMs' | 'failed'> & {
    status: NonNullable<Options['status']>
    clock: Runtime['clock']
    notify?(): void
    stopped?(): boolean
  },
) {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1)
    throw Error('并发数无效')
  checkTimeout(options.timeoutMs)
  const readStatus = bounded(options.status, options.timeoutMs)
  const outages = await store.outages()
  const queue = outages.values()
  async function take() {
    for (const { owner, service } of queue) {
      if (options.stopped?.()) return
      try {
        const item = await readStatus(owner, service)
        if (item === null) continue
        if (item.owner !== owner || item.service !== service || !Number.isSafeInteger(item.at))
          throw Error('恢复状态与查询不符')
        if (await serviceReady(store, owner, service, item.epoch, options.clock(), item.at))
          options.notify?.()
      } catch (error) {
        options.failed(owner, error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.concurrency, outages.length) }, take))
}

// 通知只要求重新查索引，不携带账号、事项或可执行动作。即使在扫描期间到达也保留一次。
// 每个整分钟和最长十秒的兜底，分别覆盖自然到点和其他进程的写入通知丢失。
export function startWorker(store: Store, options: Options) {
  const timeout = options.timeoutMs
  checkTimeout(timeout)
  let pending = false
  let cooling = false
  let stopped = false
  let resume: (() => void) | undefined
  function notify() {
    if (stopped || cooling) return
    pending = true
    resume?.()
  }
  const clock = () => Math.floor(Date.now() / 60000)
  const stoppedNow = () => stopped
  let checkedAt: number | undefined
  let checking: Promise<void> | undefined
  const { delivery, ...base } = options
  const done = runWorker(store, {
    ...base,
    ...(delivery && {
      delivery: {
        enqueue: delivery.enqueue,
        pending: bounded(delivery.pending, timeout),
        load: bounded(delivery.load, timeout),
        accept: bounded(delivery.accept, timeout),
        finish: bounded(delivery.finish, timeout),
      },
    }),
    clock,
    // 交接失败也可能已经送出。给观察端批次号用于核对，不能借超时自动重发。
    result: bounded(
      async (value: Parameters<Runtime['result']>[0], signal: AbortSignal) =>
        options.result(value, signal),
      timeout,
    ),
    services(owner) {
      const api = options.services(owner)
      return {
        ask: Object.assign(
          bounded(api.ask, timeout),
          api.ask.service && { service: api.ask.service },
        ),
        ...(api.lookup && { lookup: bounded(api.lookup, timeout) }),
        ...(api.readPublic && { readPublic: bounded(api.readPublic, timeout) }),
      }
    },
    ready: notify,
    scanFailed(scope, error) {
      // 本轮查询失败后只按时钟再查。并发写入和重复通知不能压垮尚未恢复的存储。
      if (scope !== 'delivery') {
        cooling = true
        pending = false
      }
      options.scanFailed(scope, error)
    },
    stopped: stoppedNow,
    next() {
      if (stopped) return Promise.resolve(false)
      // 监测慢或失败都不能挡住到点扫描。整批未结束时不叠加，通知也不增加查询频率。
      if (options.status && !checking && checkedAt !== clock()) {
        checkedAt = clock()
        checking = pollOutages(store, {
          ...options,
          status: options.status,
          clock,
          notify,
          stopped: stoppedNow,
        })
          .catch((error) => options.scanFailed('outages', error))
          .finally(() => {
            checking = undefined
          })
      }
      return new Promise<boolean>((resolve) => {
        const delay = Math.min(10000, 60000 - (Date.now() % 60000))
        const timer = setTimeout(finish, pending ? 0 : delay)
        function finish() {
          clearTimeout(timer)
          resume = undefined
          cooling = false
          pending = false
          resolve(!stopped)
        }
        resume = finish
      })
    },
  }).finally(() => checking)
  return {
    notify,
    done,
    stop() {
      stopped = true
      resume?.()
      return done
    },
  }
}
