import { createHttpApiClient } from './http/httpApiClient.js'
import { createMockApiClient, MOCK_LIMITATIONS } from './mock/mockApiClient.js'
import type { Clock } from '../domain/time.js'
import type { DataSource } from './types.js'

/**
 * 数据源切换点 —— **全项目唯一**决定「用假数据还是真接口」的地方。
 *
 * 组件里**不允许**出现 `if (mock)` 这种东西。它们只认 `DataSource` 接口
 * （见 `data/types.ts`）。这样接真接口时只改这一处，界面代码一行不动。
 *
 * ## 两种选择方式
 *
 * 1. **构建期**：`VITE_DATA_SOURCE=mock|http` —— 用于 CI 与「想固定用某一种」的场景。
 * 2. **运行期**：URL 上带 `?source=http` 可临时切回真接口（会记在 localStorage）
 *    —— 用于「假数据看腻了，想试真接口」而不用重启 dev server。
 *
 * ## 缺省为什么是假数据
 *
 * 因为 P1-C 与 P1-B（服务端）并行开发：服务端业务路由此刻还不存在，
 * 缺省走真接口的话打开就是一片 404。**等 B 线就绪后把 `DEFAULT_SOURCE`
 * 改成 `'http'`**（改这一行即可），假数据目录随之删除。
 */

const SOURCE_STORAGE_KEY = 'tm.dataSource'
const DEFAULT_SOURCE: DataSourceKind = 'mock'

export type DataSourceKind = 'mock' | 'http'

function readRuntimeOverride(): DataSourceKind | null {
  if (typeof window === 'undefined') return null
  const fromUrl = new URLSearchParams(window.location.search).get('source')
  if (fromUrl === 'mock' || fromUrl === 'http') {
    window.localStorage.setItem(SOURCE_STORAGE_KEY, fromUrl)
    return fromUrl
  }
  const stored = window.localStorage.getItem(SOURCE_STORAGE_KEY)
  return stored === 'mock' || stored === 'http' ? stored : null
}

export function resolveDataSourceKind(): DataSourceKind {
  const fromEnv = import.meta.env.VITE_DATA_SOURCE
  if (fromEnv === 'mock' || fromEnv === 'http') return fromEnv
  return readRuntimeOverride() ?? DEFAULT_SOURCE
}

export interface ResolvedDataSource {
  kind: DataSourceKind
  client: DataSource
  /**
   * 假数据源的已知局限（真接口时为空数组）。
   * **必须显示在界面上** —— 让人以为看到的是完整行为，就是「假装成功」。
   */
  limitations: readonly string[]
}

export function createDataSource(kind: DataSourceKind, clock: Clock): ResolvedDataSource {
  if (kind === 'http') {
    return { kind, client: createHttpApiClient(), limitations: [] }
  }
  return { kind, client: createMockApiClient(clock), limitations: MOCK_LIMITATIONS }
}
