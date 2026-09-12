import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  useState,
  type ReactNode,
} from 'react'
import { createQueryClient, type AppSnapshot, type QueryClient } from '../data/queryClient.js'
import { createDataSource, resolveDataSourceKind, type DataSourceKind } from '../data/source.js'
import { createStorage, type StorageResolution } from '../data/storage.js'
import { createClock, type Clock } from '../domain/time.js'

/**
 * 应用的运行时依赖容器 —— 通过 React context 往下传，**不用模块级单例**。
 *
 * 为什么不用单例：测试里要能塞假时钟、假存储；而单例在 HMR 与多次挂载下
 * 会留下脏状态（「刷新一下就好了」的 bug 多半出自这里）。
 */

export interface AppRuntime {
  clock: Clock
  client: QueryClient
  sourceKind: DataSourceKind
  /** 假数据源的局限（真接口时为空） */
  limitations: readonly string[]
  storage: StorageResolution
}

const RuntimeContext = createContext<AppRuntime | null>(null)

export function useRuntime(): AppRuntime {
  const runtime = useContext(RuntimeContext)
  if (runtime === null) {
    throw new Error('useRuntime 必须在 <RuntimeProvider> 内使用')
  }
  return runtime
}

/** 订阅整份快照。`useSyncExternalStore` 保证并发渲染下不撕裂 */
export function useAppSnapshot(): AppSnapshot {
  const { client } = useRuntime()
  return useSyncExternalStore(
    (listener) => client.subscribe(listener),
    () => client.getSnapshot(),
  )
}

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [runtime, setRuntime] = useState<AppRuntime | null>(null)
  const [bootError, setBootError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        // 时区从**服务端**拿（`GET /health` 的 `timezone`）还是先用缺省？
        // P1-C 的假数据源不提供 health，所以先用环境缺省；
        // B 线就绪后这里改成「先健康检查、用返回的 timezone 建时钟」。
        const clock = createClock(DEFAULT_TZID)
        const storage = await createStorage()
        const { kind, client: dataSource, limitations } = createDataSource(resolveDataSourceKind(), clock)
        const client = createQueryClient({ source: dataSource, storage: storage.storage, clock })
        if (cancelled) return
        setRuntime({
          clock,
          client,
          sourceKind: kind,
          limitations,
          storage,
        })
      } catch (cause) {
        if (!cancelled) {
          setBootError(cause instanceof Error ? cause.message : String(cause))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (bootError !== null) {
    return (
      <div className="boot-error card">
        <h2>应用启动失败</h2>
        <p>{bootError}</p>
        <p className="muted">
          这是配置或代码问题，不是网络问题。请把上面这段原文交给开发者 —— 不要重试，重试也不会好。
        </p>
      </div>
    )
  }

  if (runtime === null) {
    return <div className="boot-loading muted">正在启动…</div>
  }

  return <RuntimeContext.Provider value={runtime}>{children}</RuntimeContext.Provider>
}

/**
 * 缺省业务时区。
 *
 * ⚠️ 这是一个**刻意的临时值**：权威来源是服务端 `GET /health` 的 `timezone`。
 * P1-C 期间假数据源不提供 health，且界面还没接登录，所以先用项目已定案的
 * `APP_TIMEZONE` 缺省值。**等 B 线的 health 接上后，这里要改成从 health 取**
 * —— 客户端不自己猜时区（见 `docs/数据一致性与任务可靠性设计.md` §4.1）。
 */
const DEFAULT_TZID = 'Asia/Shanghai'

/** 首次启动：等 runtime 就绪后调一次 `client.start()` */
export function useStartup(): { ready: boolean } {
  const { client } = useRuntime()
  const started = useRef(false)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    void client.start().finally(() => setReady(true))
  }, [client])

  return { ready }
}

/** 稳定的 id 生成（仅用于乐观创建的临时键；正式 id 一律来自服务端） */
export function useTransientId(prefix: string): () => string {
  const counter = useRef(0)
  return useMemo(
    () => () => {
      counter.current += 1
      return `${prefix}-${String(counter.current)}-${String(Date.now())}`
    },
    [prefix],
  )
}
