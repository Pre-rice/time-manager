import { describe, expect, it } from 'vitest'
import {
  cacheKey,
  clearCache,
  readCache,
  readCachedRowArray,
  readCacheOrDiscard,
  writeCache,
} from './cache.js'
import { MemoryStorageAdapter, type StorageAdapter } from './storage.js'

/**
 * 缓存层单测 —— **合并前这是移动端独有的那份，现在三端共用**。
 *
 * 为什么必须有：缓存是**唯一一处会把旧数据当成新数据用**的地方。
 * 出错的表现是「界面上显示了一条早已改掉的日程」，而不是报错 ——
 * 这类静默错误正是旧项目栽的地方（它的 `SharedPreferences` 缓存没有版本号，
 * 改结构后旧数据被当成新数据解析）。
 */

/** 一个会抛错的存储：模拟「本地存储坏了」 */
const brokenStorage: StorageAdapter = {
  get: () => Promise.reject(new Error('存储读取失败')),
  set: () => Promise.reject(new Error('存储写入失败')),
  remove: () => Promise.resolve(),
  keys: () => Promise.resolve([]),
}

/**
 * 一个**返回 `undefined` 的**存储 —— 违反接口约定（约定是 `null`）。
 *
 * 留着它是为了证明「适配器违约不会静默通过」。
 */
const undefinedStorage: StorageAdapter = {
  get: () => Promise.resolve(undefined as unknown as string | null),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  keys: () => Promise.resolve([]),
}

const payload = { cachedAt: '2026-03-04T03:10:00.000Z', schemaVersion: 1, items: [1, 2, 3] }

describe('cacheKey', () => {
  it('拼出带命名空间的键，且不会与业务数据混淆', () => {
    expect(cacheKey('events', '2026-03-04', '2026-03-05')).toBe(
      'tm.cache.v1.events:2026-03-04:2026-03-05',
    )
  })

  it('数字参数也能拼（年份）', () => {
    expect(cacheKey('markers', 2026)).toBe('tm.cache.v1.markers:2026')
  })
})

describe('写后读', () => {
  it('版本一致时读回原数据，并带回 cachedAt 与 storedAt', async () => {
    const storage = new MemoryStorageAdapter()
    const key = cacheKey('tasks')
    expect(await writeCache(storage, key, payload)).toBe(true)

    const result = await readCache<typeof payload>(storage, key, 1)
    expect(result.kind).toBe('hit')
    if (result.kind !== 'hit') return
    expect(result.value.data).toEqual(payload)
    expect(result.value.cachedAt).toBe('2026-03-04T03:10:00.000Z')
    // storedAt 是**客户端写入时刻**，与 cachedAt（服务端生成时刻）不是一回事
    expect(result.value.storedAt).not.toBe('')
  })

  it('缓存里存的是端点响应本身，不是被 select 之后的数据', async () => {
    const storage = new MemoryStorageAdapter()
    const key = cacheKey('events', 'a', 'b')
    await writeCache(storage, key, payload)
    const raw = await storage.get(key)
    // 断言元信息确实写进去了 —— 少了它版本校验就无从谈起
    expect(raw).toContain('"schemaVersion":1')
    expect(raw).toContain('"cachedAt"')
    expect(raw).toContain('"storedAt"')
  })
})

describe('规则：cachedAt 是**服务端**时刻，不是客户端写入时刻', () => {
  /**
   * 这条是**回归测试**，钉的是一个真实存在过的 bug。
   *
   * 合并前 web 侧把 `cachedAt` 写成 `new Date().toISOString()`（客户端当前时刻），
   * 而界面用 `cachedAt` 显示「数据可能不是最新（**上次成功更新**：…）」。
   * 于是每次本地乐观写入都会把这行字刷成「刚刚」——
   * **而实际上一次网络同步可能在几小时前**。那行提示在撒谎。
   *
   * 移动端原本就是对的（把服务端响应的 `cachedAt` 原样存）。
   * 现在两端的这一层是同一份代码，所以这条断言同时钉住两端。
   */
  it('写入时把载荷里的 cachedAt 原样存下，不替换成当前时刻', async () => {
    const storage = new MemoryStorageAdapter()
    const key = cacheKey('tasks')
    const serverTime = '2020-01-01T00:00:00.000Z'
    // 传一个"很久以前"的服务端时刻
    await writeCache(storage, key, { ...payload, cachedAt: serverTime })

    const result = await readCache<typeof payload>(storage, key, 1)
    expect(result.kind).toBe('hit')
    if (result.kind !== 'hit') return
    // 必须还是 2020 那个值 —— 不能被"现在"顶替
    expect(result.value.cachedAt).toBe(serverTime)
    // 而 storedAt 才是"现在"（客户端刚写的）
    expect(result.value.storedAt).not.toBe(serverTime)
    expect(new Date(result.value.storedAt).getTime()).toBeGreaterThan(
      new Date(serverTime).getTime(),
    )
  })

  it('可以注入 now —— storedAt 用注入值，cachedAt 仍用载荷值', async () => {
    const storage = new MemoryStorageAdapter()
    const key = cacheKey('goals')
    const injected = new Date('2026-06-01T12:00:00.000Z')
    await writeCache(storage, key, payload, injected)

    const result = await readCache<typeof payload>(storage, key, 1)
    expect(result.kind).toBe('hit')
    if (result.kind !== 'hit') return
    expect(result.value.storedAt).toBe(injected.toISOString())
    expect(result.value.cachedAt).toBe(payload.cachedAt)
  })
})

describe('缓存失效的三种情形都返回明确的 reason，不返回半成品', () => {
  it('没有缓存 → absent', async () => {
    const result = await readCache(new MemoryStorageAdapter(), cacheKey('goals'), 1)
    expect(result).toEqual({ kind: 'miss', reason: 'absent' })
  })

  it('版本不符 → version_mismatch，且带上两边的版本号', async () => {
    const storage = new MemoryStorageAdapter()
    const key = cacheKey('goals')
    await writeCache(storage, key, payload)

    const result = await readCache(storage, key, 2)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('version_mismatch')
    // 这一条很重要：版本不符时必须**说出来**，不能静默当没数据
    expect(result.detail).toContain('1')
    expect(result.detail).toContain('2')
  })

  it('内容不是合法 JSON → malformed，且带上原因', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set(cacheKey('tasks'), '{ 这不是 json')
    const result = await readCache(storage, cacheKey('tasks'), 1)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('malformed')
    expect(result.detail).toContain('不是合法 JSON')
  })

  it('是合法 JSON 但缺少元信息 → malformed（不能当成有效缓存用）', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set(cacheKey('tasks'), JSON.stringify({ tasks: [] }))
    const result = await readCache(storage, cacheKey('tasks'), 1)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('malformed')
    expect(result.detail).toContain('元信息')
  })

  it('本地存储本身抛错 → malformed，且不把异常抛给调用方（界面不该因为缓存坏了白屏）', async () => {
    const result = await readCache(brokenStorage, cacheKey('tasks'), 1)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('malformed')
    expect(result.detail).toContain('存储读取失败')
  })

  it('适配器返回 undefined（违约）→ malformed 并**指明是适配器违约**，不是抛 JSON 解析错', async () => {
    const result = await readCache(undefinedStorage, cacheKey('tasks'), 1)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('malformed')
    expect(result.detail).toContain('undefined')
  })
})

describe('writeCache 写失败不抛错，但也不假装成功', () => {
  it('存储写入抛错 → 返回 false（调用方据此记一条可见异常）', async () => {
    expect(await writeCache(brokenStorage, cacheKey('tasks'), payload)).toBe(false)
  })
})

describe('readCacheOrDiscard：区分「没有缓存」与「缓存被丢弃」', () => {
  it('没有缓存 → absent（不是异常，调用方不该记 anomaly）', async () => {
    const result = await readCacheOrDiscard(new MemoryStorageAdapter(), cacheKey('tasks'), 1)
    expect(result.kind).toBe('absent')
  })

  it('版本不符 → discarded，且原因非空', async () => {
    const storage = new MemoryStorageAdapter()
    await writeCache(storage, cacheKey('tasks'), payload)
    const result = await readCacheOrDiscard(storage, cacheKey('tasks'), 99)
    expect(result.kind).toBe('discarded')
    if (result.kind !== 'discarded') return
    expect(result.reason.length).toBeGreaterThan(0)
    expect(result.reason).toContain('版本')
  })

  it('命中时直接给出 data / cachedAt / storedAt', async () => {
    const storage = new MemoryStorageAdapter()
    await writeCache(storage, cacheKey('tasks'), payload)
    const result = await readCacheOrDiscard<typeof payload>(storage, cacheKey('tasks'), 1)
    expect(result.kind).toBe('hit')
    if (result.kind !== 'hit') return
    expect(result.data).toEqual(payload)
    expect(result.cachedAt).toBe(payload.cachedAt)
  })
})

describe('readCachedRowArray：逐行校验，一行不合格就整份丢弃', () => {
  const key = cacheKey('tasks')
  const good = { id: 'a', title: '好的' }
  const bad = { id: 'b' } // 缺 title

  const parseRow = (raw: unknown): { id: string; title: string } | null => {
    if (typeof raw !== 'object' || raw === null) return null
    const r = raw as { id?: unknown; title?: unknown }
    if (typeof r.id !== 'string' || typeof r.title !== 'string') return null
    return { id: r.id, title: r.title }
  }

  /** 缓存里存的是**整个响应体**，数组在它内部 —— 与契约的列表响应一致 */
  async function seed(rows: unknown[]): Promise<MemoryStorageAdapter> {
    const storage = new MemoryStorageAdapter()
    await writeCache(storage, key, { ...payload, tasks: rows })
    return storage
  }

  const extract = (payload: { tasks?: unknown }): unknown => payload.tasks

  it('全部合格 → 命中，且逐行校验过的行才返回', async () => {
    const storage = await seed([good, { id: 'c', title: '也好' }])
    const result = await readCachedRowArray(storage, key, extract, parseRow, 1)
    expect(result.kind).toBe('hit')
    if (result.kind !== 'hit') return
    expect(result.data.rows).toHaveLength(2)
    expect(result.data.rows[0]).toEqual(good)
    // 整个响应体也带回来了（调用方可能要 tzid 之类的元信息）
    expect(result.data.payload.tasks).toHaveLength(2)
  })

  it('有**一行**不合格 → 整份丢弃（不许悄悄少一行，那会被误读成「这条被删了」）', async () => {
    const storage = await seed([good, bad])
    const result = await readCachedRowArray(storage, key, extract, parseRow, 1)
    expect(result.kind).toBe('discarded')
    if (result.kind !== 'discarded') return
    expect(result.reason).toContain('不符合契约')
  })

  it('响应体里那个字段不是数组 → 丢弃并说明', async () => {
    const storage = new MemoryStorageAdapter()
    await writeCache(storage, key, { ...payload, tasks: { not: 'an array' } })
    const result = await readCachedRowArray(storage, key, extract, parseRow, 1)
    expect(result.kind).toBe('discarded')
    if (result.kind !== 'discarded') return
    expect(result.reason).toContain('没有数组')
  })

  it('没有缓存 → absent（沿用 readCacheOrDiscard 的分类）', async () => {
    const result = await readCachedRowArray(
      new MemoryStorageAdapter(),
      key,
      extract,
      parseRow,
      1,
    )
    expect(result.kind).toBe('absent')
  })
})

describe('clearCache', () => {
  it('只清本命名空间的键，不动别的', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set(cacheKey('tasks'), '{}')
    await storage.set(cacheKey('goals'), '{}')
    await storage.set('unrelated.key', 'keep me')

    const removed = await clearCache(storage)
    expect(removed).toBe(2)
    expect(await storage.keys()).toEqual(['unrelated.key'])
  })

  it('自定义前缀可清别的命名空间（旧的 web 前缀 `tm.cache.` 是它的前缀）', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set('tm.cache.tasks', '{}')
    await storage.set('tm.cache.v1.tasks', '{}')
    await storage.set('other', 'x')

    expect(await clearCache(storage, 'tm.cache.')).toBe(2)
    expect(await storage.keys()).toEqual(['other'])
  })
})
