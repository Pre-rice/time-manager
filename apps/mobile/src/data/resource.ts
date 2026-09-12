import { useCallback, useEffect, useRef, useState } from 'react'
import { CONTRACT_SCHEMA_VERSION } from '@tm/shared/contracts'
import { readCache, writeCache } from './cache.js'
import type { StorageAdapter } from './storage.js'
import { describeApiError } from './api-client.js'

/**
 * 资源读取的通用状态机 —— 数据层的骨架。
 *
 * ## 它要回答的问题
 *
 * `docs/视图与交互设计.md` §二 定的打开顺序是：
 *   ① **立刻**显示本地缓存（不等网络）→ ② 后台取新数据 → ③ 无声替换（但不动正在编辑的那条）
 * 以及一条硬要求：**加载失败不显示空白** —— 有缓存就显示缓存 + 一行「更新失败」；
 * 没缓存就显示明确错误 + 重试按钮。**禁止把失败渲染成「暂无数据」**
 * （旧项目 4 个页面的 `catch (_) => []` 就是这么错的）。
 *
 * 所以状态里有**两个独立维度**：
 *   - `data`：现在有什么（可能来自缓存，也可能来自网络）
 *   - `source`：这份数据是哪来的（`cache` / `network` / 假数据）—— 决定顶部显示什么
 *   - `refreshError`：**与 `data` 并存**。刷新失败时数据还在，只是「可能不是最新」
 */

/** 当前展示的数据来源。**界面必须如实显示这个**，不然「缓存」会被误当成「最新」 */
export type DataSource = 'cache' | 'network'

export interface ResourceState<T> {
  data: T | null
  /** 数据来自哪里 */
  source: DataSource | null
  /** 服务端生成这份数据的时刻（UTC ISO）。`null` = 还没有数据 */
  cachedAt: string | null
  /** 首次加载中（还没有任何数据可显示） */
  loading: boolean
  /** 正在后台刷新（**已有数据**，顶部只需一行小字） */
  refreshing: boolean
  /**
   * 刷新失败的原因。**与 `data` 并存** ——
   * 有值不代表没数据，只代表「你看到的可能不是最新」。
   */
  refreshError: string | null
  /** 首次加载失败（没有任何数据可显示） */
  loadError: string | null
  /** 缓存因版本不符被丢弃时的说明。要显示出来，不能静默 */
  cacheNotice: string | null
}

const initialState: ResourceState<never> = {
  data: null,
  source: null,
  cachedAt: null,
  loading: true,
  refreshing: false,
  refreshError: null,
  loadError: null,
  cacheNotice: null,
}

export interface UseResourceOptions<TResponse extends { cachedAt: string; schemaVersion: number }, TData> {
  /** 缓存键；`null` = 这个资源不缓存 */
  cacheKey: string | null
  /** 本地存储适配器 */
  storage: StorageAdapter
  /**
   * 真正打服务端的调用。
   *
   * ⚠️ **假数据也从这里返回**（见 `src/data/hooks.ts` 的 `USE_FIXTURES` 分支），
   * 而不是给 `useResource` 开一个「假数据分支」。理由：
   * 假数据必须走**完全相同**的路径（缓存写入、版本校验、zod 校验、`select`），
   * 否则「假数据下界面正常」不能证明真数据下也正常 —— 那正是最危险的假通过。
   */
  fetchFromNetwork: () => Promise<TResponse>
  /** 从响应里取出界面要用的那部分（通常是 `.instances` / `.tasks` …） */
  select: (response: TResponse) => TData
}

export interface ResourceHandle<T> extends ResourceState<T> {
  refresh: () => Promise<void>
}

/**
 * 读取一个资源：先缓存、后网络。
 *
 * @returns 状态 + `refresh()`
 */
export function useResource<TResponse extends { cachedAt: string; schemaVersion: number }, TData>(
  options: UseResourceOptions<TResponse, TData>,
): ResourceHandle<TData> {
  const [state, setState] = useState<ResourceState<TData>>(initialState)

  // 用 ref 持有最新入参，避免把它们放进 useCallback 依赖导致每次渲染都重建 refresh
  const optionsRef = useRef(options)
  optionsRef.current = options

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    const { cacheKey, storage, fetchFromNetwork, select } = optionsRef.current

    setState((prev) => ({
      ...prev,
      refreshing: prev.data !== null,
      loading: prev.data === null,
      // 上一次的错误在本次刷新开始时先清掉，避免一直挂着旧错误
      refreshError: null,
      loadError: null,
    }))

    let response: TResponse
    try {
      response = await fetchFromNetwork()
    } catch (cause) {
      if (!mountedRef.current) return
      const message = describeApiError(cause)
      setState((prev) => ({
        ...prev,
        loading: false,
        refreshing: false,
        // 有缓存 → 只说「更新失败，这是缓存」；没缓存 → 才是真正的加载失败
        refreshError: prev.data !== null ? message : null,
        loadError: prev.data === null ? message : null,
      }))
      return
    }

    if (!mountedRef.current) return

    setState({
      data: select(response),
      source: 'network',
      cachedAt: response.cachedAt,
      loading: false,
      refreshing: false,
      refreshError: null,
      loadError: null,
      cacheNotice: null,
    })

    if (cacheKey !== null) {
      try {
        await writeCache(storage, cacheKey, response)
      } catch {
        // 缓存写失败**不影响本次数据展示** —— 数据是真的，只是下次打开要重新拉。
        // 不把它升级成错误：那会让「本地存储满了」看起来像「服务端挂了」。
      }
    }
  }, [])

  /** 只读缓存，不打网络。打开应用的第一步走这里 */
  const loadFromCache = useCallback(async () => {
    const { cacheKey, storage, select } = optionsRef.current
    if (cacheKey === null) return

    const outcome = await readCache<TResponse>(storage, cacheKey, CONTRACT_SCHEMA_VERSION)
    if (!mountedRef.current) return

    if (outcome.kind === 'miss') {
      // 版本不符要**说出来**（这正是「缓存过期」最容易被静默吃掉的地方）
      if (outcome.reason === 'version_mismatch') {
        setState((prev) => ({
          ...prev,
          cacheNotice:
            '本地缓存来自旧版本，已丢弃并重新拉取（这是正常的，说明契约有过变更）',
        }))
      }
      return
    }

    setState((prev) => {
      // 已经拿到网络数据就不要被缓存覆盖
      if (prev.source === 'network') return prev
      return {
        ...prev,
        data: select(outcome.value.data),
        source: 'cache',
        cachedAt: outcome.value.cachedAt,
        loading: false,
      }
    })
  }, [])

  const initialisedRef = useRef(false)
  useEffect(() => {
    if (initialisedRef.current) return
    initialisedRef.current = true
    void (async () => {
      await loadFromCache()
      await refresh()
    })()
  }, [loadFromCache, refresh])

  return { ...state, refresh }
}
