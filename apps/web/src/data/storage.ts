import {
  MemoryStorageAdapter,
  type StorageAdapter,
  type StorageResolution,
} from '@tm/shared/data'

/**
 * Web / Tauri 的**存储载体实现** —— 接口与策略在 `@tm/shared/data`，这里只有载体。
 *
 * 依据 `docs/客户端主干与鉴权设计.md` §2.2：载体确实不同（Web = IndexedDB、
 * Windows = Tauri Store、Android = AsyncStorage），但**接口统一**。
 *
 * 本文件只放 **Web 端实现**。Web 与 Tauri 桌面端**共用同一份**
 * （桌面端复用 web 的构建产物，不另做一套）。
 *
 * ⚠️ 为什么用 IndexedDB 而不是 localStorage：localStorage 有 5 MB 上限
 * 且**同步阻塞主线程**，日积月累的日程缓存不适合放它。
 */

export type { StorageAdapter, StorageResolution }
export { MemoryStorageAdapter }

/**
 * IndexedDB 实现（Web 与 Tauri WebView）。
 *
 * ⚠️ **`get` 必须把 `undefined` 归一成 `null`**：共享层的接口约定是
 * 「键不存在 → `null`」（见 `@tm/shared/data` 的 `StorageAdapter`），
 * 而 `idb-keyval` 的 `get()` 天然返回 `undefined`。
 * 两种写法在 `JSON.parse` 面前是同一种崩溃，但共享层只认一种 ——
 * 归一是**这一层**的责任，不该让每个调用方各自防一遍。
 */
export class IndexedDbStorageAdapter implements StorageAdapter {
  async get(key: string): Promise<string | null> {
    const { get } = await import('idb-keyval')
    const value = await get<string>(key)
    return typeof value === 'string' ? value : null
  }

  async set(key: string, value: string): Promise<void> {
    const { set } = await import('idb-keyval')
    await set(key, value)
  }

  async remove(key: string): Promise<void> {
    const { del } = await import('idb-keyval')
    await del(key)
  }

  async keys(): Promise<string[]> {
    const { keys } = await import('idb-keyval')
    const all = await keys()
    return all.filter((k): k is string => typeof k === 'string')
  }
}

/**
 * 选一个可用的存储。
 *
 * 探测方式是**真的写一次读一次**，而不是只看 `typeof indexedDB !== 'undefined'`：
 * 隐私模式下 `indexedDB` 存在但第一次写入就抛错，只检查存在性会误判成可用。
 *
 * 降级不是静默兜底 —— 返回值里的 `degraded` 与 `degradedReason` 必须被界面显示出来
 * （设置页的「数据与同步」区）。
 */
export async function createStorage(): Promise<StorageResolution> {
  const memory = new MemoryStorageAdapter()

  if (typeof indexedDB === 'undefined') {
    return {
      storage: memory,
      degraded: true,
      degradedReason: '这个浏览器环境没有 IndexedDB，本地缓存只在本次会话内有效。',
    }
  }

  const idb = new IndexedDbStorageAdapter()
  const probeKey = '__tm_storage_probe__'
  try {
    await idb.set(probeKey, 'ok')
    const readBack = await idb.get(probeKey)
    await idb.remove(probeKey)
    if (readBack !== 'ok') {
      return {
        storage: memory,
        degraded: true,
        degradedReason: '本地数据库写入后读回的内容不一致，已退回内存缓存。',
      }
    }
    return { storage: idb, degraded: false, degradedReason: null }
  } catch (cause) {
    return {
      storage: memory,
      degraded: true,
      degradedReason: `本地数据库不可用（${
        cause instanceof Error ? cause.message : String(cause)
      }），已退回内存缓存。`,
    }
  }
}
