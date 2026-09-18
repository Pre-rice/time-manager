import { CONTRACT_SCHEMA_VERSION } from '../contracts/index.js'
import type { StorageAdapter } from './storage.js'

/**
 * 缓存读写 —— **只读缓存 + 兼容性校验**，三端共用这一份。
 *
 * 依据：
 *   - `ARCHITECTURE.md` 客户端节：本地**只读**缓存 + 乐观更新，**不做离线写入**
 *     （写操作一律打服务端；缓存只用来「打开即可见」）
 *   - `docs/drafts/客户端主干与鉴权设计.md` §2.3（缓存元数据）与 §十（兼容性校验）
 *
 * ## ⚠️ 这里最容易漏、也最要命的一条：缓存是**会过期**的
 *
 * 客户端发新版本后，用户的设备上还躺着上一版结构的缓存。若不做版本校验，
 * 旧数据会被当成新结构解析 —— 这是**静默错误**，比崩溃难查得多。
 * 所以每条缓存带 `schemaVersion`，**不符即丢弃**（不是尽力解析）。
 *
 * ## `cachedAt` 与 `storedAt` 是**两个不同的时刻**，不许混用
 *
 * | 字段 | 含义 | 来源 |
 * |---|---|---|
 * | `cachedAt` | **服务端生成这份数据的时刻** | 接口响应自带的 `cachedAt`，**原样存** |
 * | `storedAt` | 客户端把它写进本地存储的时刻 | 本模块自己取当前时间 |
 *
 * 界面上的「数据可能不是最新（上次成功更新：…）」显示的是 `cachedAt` ——
 * 那是**服务端数据的新鲜度**，不是「我们多久前写过一次本地文件」。
 * 两者混用会让这句话撒谎：本地的乐观写入会把 `cachedAt` 刷成「现在」，
 * 于是「上次更新：刚刚」而实际上一次网络同步可能在几小时前。
 *
 * （P1 合并前 web 侧就是把客户端时刻存进 `cachedAt` 的，已按本约定修正；
 *   移动端原本就是对的。）
 */

/** 缓存命名空间。改前缀 = 一次性丢弃所有旧缓存 */
export const CACHE_KEY_PREFIX = 'tm.cache.v1.'

/** 缓存键。`parts` 拼在命名空间后，用 `:` 分隔 */
export function cacheKey(...parts: (string | number)[]): string {
  return `${CACHE_KEY_PREFIX}${parts.join(':')}`
}

/**
 * 一个缓存条目。
 *
 * `schemaVersion` 与 `cachedAt` 与接口响应里的同名字段是**同一件事**：
 * 服务端在响应里带着它们（见 `contracts` 的 `listEventsResponseSchema` 等），
 * 客户端原样存下来，**不自己编一个时间戳**。
 */
export interface CacheEnvelope<T> {
  /** 契约版本 —— 与当前代码里的 `CONTRACT_SCHEMA_VERSION` 不符即丢弃 */
  schemaVersion: number
  /** **服务端**生成这份数据的时刻（UTC ISO）。**不是**客户端写入的时刻 */
  cachedAt: string
  /** **客户端**写入本地存储的时刻（UTC ISO）—— 用于区分「刚从服务端拿的」与「从缓存读的」 */
  storedAt: string
  data: T
}

/** 写缓存时载荷必须自带的东西 —— 即接口响应本身的那两个字段 */
export interface CacheablePayload {
  schemaVersion: number
  cachedAt: string
}

export interface CacheReadResult<T> {
  data: T
  cachedAt: string
  storedAt: string
}

/** 读不到的原因 —— **必须区分**，调用方据此决定提示什么（不返回半成品） */
export type CacheMissReason = 'absent' | 'malformed' | 'version_mismatch'

export type CacheReadOutcome<T> =
  | { kind: 'hit'; value: CacheReadResult<T> }
  | { kind: 'miss'; reason: CacheMissReason; detail?: string }

/** 命中或未命中（带原因）的联合，供调用方一次处理 */
export type CacheRead<T> =
  | { kind: 'hit'; data: T; cachedAt: string; storedAt: string }
  /** 缓存被丢弃。`reason` 一定非空 —— 丢弃**必须**能说清为什么 */
  | { kind: 'discarded'; reason: string }
  /** 压根没有缓存。**不是异常**，调用方不该为此记一条 anomaly */
  | { kind: 'absent' }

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
 * `payload` 必须**自带** `schemaVersion` 与 `cachedAt`（即接口响应本身）。
 * 本函数**不接受**调用方另传一个 `cachedAt` —— 那会出现「响应的新鲜度」与
 * 「写进缓存的新鲜度」两个来源，两者漂移时缓存校验与界面提示就同时失去意义。
 *
 * 写失败**不抛**：本地存储满了不该让一次成功的数据展示变成错误。
 * 但也不吞 —— 返回值告诉你成没成，调用方据此记一条可见的异常。
 *
 * @returns 是否写入成功
 */
export async function writeCache<T extends CacheablePayload>(
  storage: StorageAdapter,
  key: string,
  payload: T,
  now: Date = new Date(),
): Promise<boolean> {
  const envelope: CacheEnvelope<T> = {
    schemaVersion: payload.schemaVersion,
    // ⚠️ 服务端时刻，**原样**存。不要写 `new Date().toISOString()`
    cachedAt: payload.cachedAt,
    storedAt: now.toISOString(),
    data: payload,
  }
  try {
    await storage.set(key, JSON.stringify(envelope))
    return true
  } catch {
    return false
  }
}

/**
 * 读一个缓存条目。
 *
 * **不抛错、也不返回半成品**：读不到就明确返回「为什么读不到」。
 * 调用方据 `reason` 决定要不要提示（如 `version_mismatch` 说明契约变过），
 * 但**绝不能**把 `miss` 当成「没有数据」渲染成「暂无日程」——
 * 那是旧项目 4 个页面 `catch (_) => []` 的原样重演。
 *
 * @param storage 本地存储
 * @param key 缓存键
 * @param expectedSchemaVersion 当前代码期望的契约版本，默认取 `CONTRACT_SCHEMA_VERSION`
 */
export async function readCache<T>(
  storage: StorageAdapter,
  key: string,
  expectedSchemaVersion: number = CONTRACT_SCHEMA_VERSION,
): Promise<CacheReadOutcome<T>> {
  let raw: string | null | undefined
  try {
    raw = await storage.get(key)
  } catch (cause) {
    return {
      kind: 'miss',
      reason: 'malformed',
      detail: `读取本地存储失败：${cause instanceof Error ? cause.message : String(cause)}`,
    }
  }

  // `undefined` 是**适配器违反了接口约定**（见 storage.ts 的返回约定）。
  // 显式挡在这里，而不是让 `JSON.parse(undefined)` 抛一个看不懂的错。
  if (raw === undefined) {
    return {
      kind: 'miss',
      reason: 'malformed',
      detail: `存储适配器对键 ${key} 返回了 undefined（约定是 null），已按无缓存处理`,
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
      // 这里的断言是**刻意的**：`data` 的形状由写入方保证（接口响应 + zod 校验）。
      // 读缓存**不重复校验** —— 真正需要校验的是「服务端响应」，那一步在解码层做。
      // 若某端想连缓存内容也严格校验，用下面的 `readCachedRowArray`。
      data: parsed.data as T,
      cachedAt: parsed.cachedAt,
      storedAt: parsed.storedAt,
    },
  }
}

/**
 * 把 `readCache` 的结果折叠成「命中 / 丢弃 / 没有」，供直接写进「异常记录」
 * 列表的调用方使用（web 的 store 与「丢弃要留痕」的要求）。
 *
 * 与 `readCache` 的唯一区别是**分了 `absent` 这一类**：
 * 「没有缓存」是正常状态，不该被记成一条异常；
 * 而「格式坏」「版本不符」「适配器违约」必须留痕。
 */
export async function readCacheOrDiscard<T>(
  storage: StorageAdapter,
  key: string,
  expectedSchemaVersion: number = CONTRACT_SCHEMA_VERSION,
): Promise<CacheRead<T>> {
  const outcome = await readCache<T>(storage, key, expectedSchemaVersion)
  if (outcome.kind === 'hit') {
    return {
      kind: 'hit',
      data: outcome.value.data,
      cachedAt: outcome.value.cachedAt,
      storedAt: outcome.value.storedAt,
    }
  }
  if (outcome.reason === 'absent') return { kind: 'absent' }
  return { kind: 'discarded', reason: outcome.detail ?? outcome.reason }
}

/**
 * 读一份**列表类**缓存，并逐行校验其中的数组。
 *
 * ## 为什么需要 `extractRows`：缓存里存的是**整个响应体**，不是数组
 *
 * 契约里的列表响应是 `{ instances: [...], tzid, cachedAt, schemaVersion }`
 * （或 `tasks` / `goals` / `markers`）。缓存原样存整个响应体，所以数组在它内部。
 * 调用方给出「怎么把数组取出来」，本函数负责校验每一个元素。
 *
 * ## 为什么逐行校验、且**只要有一行不合格就整份丢弃**
 *
 * 「部分可用」在这里是陷阱：悄悄丢掉一行，用户会以为那条日程被删了。
 * 要么整份可信，要么重新拉。
 *
 * 不逐行校验的端可以用 `readCacheOrDiscard`（移动端原本就是这样，
 * 它信任自己写进去的东西）。**两条路都在这里，由调用方选**，
 * 而不是让两端各自实现一遍 envelope 与版本校验。
 *
 * @param extractRows 从响应体里取出数组。取不到（不是数组）即整份丢弃
 * @param parseRow 单行校验器。返回 `null` 表示这行不符合契约
 */
export async function readCachedRowArray<TResponse, T>(
  storage: StorageAdapter,
  key: string,
  extractRows: (payload: TResponse) => unknown,
  parseRow: (raw: unknown) => T | null,
  expectedSchemaVersion: number = CONTRACT_SCHEMA_VERSION,
): Promise<CacheRead<{ payload: TResponse; rows: T[] }>> {
  const read = await readCacheOrDiscard<TResponse>(storage, key, expectedSchemaVersion)
  if (read.kind !== 'hit') return read

  const raw = extractRows(read.data)
  if (!Array.isArray(raw)) {
    return { kind: 'discarded', reason: `缓存 ${key} 的内容里没有数组` }
  }

  const rows: T[] = []
  for (const item of raw) {
    const parsed = parseRow(item)
    if (parsed === null) {
      return { kind: 'discarded', reason: `缓存 ${key} 的内容不符合契约` }
    }
    rows.push(parsed)
  }
  return {
    kind: 'hit',
    data: { payload: read.data, rows },
    cachedAt: read.cachedAt,
    storedAt: read.storedAt,
  }
}

/** 清掉本命名空间下的全部缓存（设置页「清除本地缓存」用）。返回清掉的条数 */
export async function clearCache(
  storage: StorageAdapter,
  prefix: string = CACHE_KEY_PREFIX,
): Promise<number> {
  const all = await storage.keys()
  const mine = all.filter((k) => k.startsWith(prefix))
  await Promise.all(mine.map((k) => storage.remove(k)))
  return mine.length
}
