import type { Store } from './durable'
import { runWorker, type Runtime } from './scanner'

type Services = ReturnType<Runtime['services']>
type Cancellable<F> = F extends (...args: infer A) => infer R
  ? (...args: [...A, AbortSignal]) => R
  : never

type Options = Pick<Runtime, 'concurrency' | 'result' | 'failed'> & {
  scanFailed: NonNullable<Runtime['scanFailed']>
  services(owner: string): { [K in keyof Services]: Cancellable<Services[K]> }
  timeoutMs: number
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

// 通知只要求重新查索引，不携带账号、事项或可执行动作。即使在扫描期间到达也保留一次。
// 每个整分钟和最长十秒的兜底，分别覆盖自然到点和其他进程的写入通知丢失。
export function startWorker(store: Store, options: Options) {
  const timeout = options.timeoutMs
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)
    throw Error('后台服务超时时间无效')
  let pending = false
  let cooling = false
  let stopped = false
  let resume: (() => void) | undefined
  function notify() {
    if (stopped || cooling) return
    pending = true
    resume?.()
  }
  const done = runWorker(store, {
    ...options,
    clock: () => Math.floor(Date.now() / 60000),
    services(owner) {
      const api = options.services(owner)
      return {
        ask: bounded(api.ask, timeout),
        ...(api.lookup && { lookup: bounded(api.lookup, timeout) }),
        ...(api.readPublic && { readPublic: bounded(api.readPublic, timeout) }),
      }
    },
    ready: notify,
    scanFailed(scope, error) {
      // 本轮查询失败后只按时钟再查。并发写入和重复通知不能压垮尚未恢复的存储。
      cooling = true
      pending = false
      options.scanFailed(scope, error)
    },
    stopped: () => stopped,
    next() {
      if (stopped) return Promise.resolve(false)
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
  })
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
