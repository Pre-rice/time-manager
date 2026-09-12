import type { StorageAdapter } from './storage.js'

/**
 * 缓存读写 —— 只读缓存 + 兼容性校验。
 *
 * 依据：
 *   - `ARCHITECTURE.md` 客户端节：**本地只读缓存 + 乐观更新，不做离线写入**
 *     （写操作一律打服务端；缓存只用来「打开即可见」）
 *   - `docs/客户端主干与鉴权设计.md` §2.3（缓存元数据）与 §十（兼容性校验）
 *
 * ⚠️ **最容易漏掉、也最要命的一条**：缓存是**会过期的**。
 * 客户端发布新版本后，手机上还躺着上一版结构的缓存。若不做版本校验，
 * 旧数据会被当成新结构解析 —— 这是「静默错误」，比崩溃难查得多。
 * 所以每条缓存都带 `schemaVersion`，**不符即丢弃**（不是尽力解析）。
 */

/** 缓存命名空间。改前缀 = 一次性丢弃所有旧缓存 */
const KEY_PREFIX = 'tm.cache.v1.'

/**
 * 一个缓存条目。
 *
 * `schemaVersion` 与 `cachedAt` 与接口响应里的同名字段是**同一件事**：
 * 服务端在响应里带着它们（见 `contracts` 的 `listEventsResponseSchema` 等），
 * 客户端原样存下来，不自己编一个时间戳。
 */
interface CacheEnvelope<T> {
  /** 契约版本 —— 与当前代码里的 `CONTRACT_SCHEMA_VERSION` 不符即丢弃 */
  schemaVersion: number
  /** 服务端生成这份数据的时刻（UTC ISO）。**不是**客户端写入的时刻 */
  cachedAt: string
  /** 客户端真正写入的时刻（UTC ISO）—— 用于「刚才是从服务端拿的，还是从缓存读的」 */
  storedAt: string
  data: T
}

export interface CacheReadResult<T> {
  data: T
  cachedAt: string
  storedAt: string
}

/** 缓存键。`parts` 拼在命名空间后，用 `:` 分隔 */
export function cacheKey(...parts: (string | number)[]): string {
  return `${KEY_PREFIX}${parts.join(':')}`
}

function isEnvelope(value: unknown): value is CacheEnvelope<unknown> {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v['schemaVersion'] === 'number' &&
    typeof v['cachedAt'] === 'string' &&
    typeof v['storedAt'] === 'string' &&
    'data' in v
  )
}

/**
 * 写入一个缓存条目。
 *
 * `payload` 必须**自带** `schemaVersion` 与 `cachedAt`（即接口响应本身），
 * 本函数不接受「调用方另传一个」—— 那会出现「响应的版本」与「写进缓存的版本」
 * 两个来源，两者漂移时缓存校验就失去意义。
 */
export async function writeCache<T extends { schemaVersion: number; cachedAt: string }>(
  storage: StorageAdapter,
  key: string,
  payload: T,
): Promise<void> {
  const envelope: CacheEnvelope<T> = {
    schemaVersion: payload.schemaVersion,
    cachedAt: payload.cachedAt,
    storedAt: new Date().toISOString(),
    data: payload,
  }
  await storage.set(key, JSON.stringify(envelope))
}

/** 版本不符时的处理结果 —— 调用方据此决定是否要提示，而不是静默当没数据 */
export type CacheMissReason = 'absent' | 'malformed' | 'version_mismatch'

export type CacheReadOutcome<T> =
  | { kind: 'hit'; value: CacheReadResult<T> }
  | { kind: 'miss'; reason: CacheMissReason; detail?: string }

/**
 * 读一个缓存条目。
 *
 * **不抛错、也不返回半成品**：读不到就明确返回「为什么读不到」。
 * 调用方（数据层）据 `reason` 决定要不要提示「缓存已失效，正在重新拉取」——
 * 但**绝不能**把 `miss` 当成「没有数据」渲染成「暂无日程」，
 * 那是旧项目 4 个页面 `catch (_) => []` 的原样重演。
 */
export async function readCache<T>(
  storage: StorageAdapter,
  key: string,
  expectedSchemaVersion: number,
): Promise<CacheReadOutcome<T>> {
  let raw: string | null
  try {
    raw = await storage.get(key)
  } catch (cause) {
    return {
      kind: 'miss',
      reason: 'malformed',
      detail: `读取本地存储失败：${cause instanceof Error ? cause.message : String(cause)}`,
    }
  }

  if (raw === null) return { kind: 'miss', reason: 'absent' }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    return {
      kind: 'miss',
      reason: 'malformed',
      detail: `缓存不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`,
    }
  }

  if (!isEnvelope(parsed)) {
    return { kind: 'miss', reason: 'malformed', detail: '缓存结构不符合约定（缺少元信息）' }
  }

  if (parsed.schemaVersion !== expectedSchemaVersion) {
    return {
      kind: 'miss',
      reason: 'version_mismatch',
      detail: `缓存版本 ${parsed.schemaVersion}，当前契约版本 ${expectedSchemaVersion}`,
    }
  }

  return {
    kind: 'hit',
    value: {
      // 断言的理由：`data` 的形状由写入方（接口响应 + zod 校验）保证；
      // 这里不做第二遍校验，因为**读缓存不该重复校验** ——
      // 真正需要校验的是「服务端响应」，那一步在数据层用 zod 做。
      data: parsed.data as T,
      cachedAt: parsed.cachedAt,
      storedAt: parsed.storedAt,
    },
  }
}

/** 清掉本命名空间下的全部缓存（设置页「清除本地缓存」用） */
export async function clearCache(storage: StorageAdapter): Promise<number> {
  const all = await storage.keys()
  const mine = all.filter((k) => k.startsWith(KEY_PREFIX))
  await Promise.all(mine.map((k) => storage.remove(k)))
  return mine.length
}
