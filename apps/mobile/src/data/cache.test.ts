import { describe, expect, it } from 'vitest'
import { cacheKey, clearCache, readCache, writeCache } from './cache.js'
import type { StorageAdapter } from './storage.js'

/**
 * 缓存层单测。
 *
 * 为什么必须有：缓存是**唯一一处会把旧数据当成新数据用**的地方。
 * 出错的表现是「界面上显示了一条早已改掉的日程」，而不是报错 ——
 * 这类静默错误正是旧项目栽的地方（`SharedPreferences` 缓存没有版本号，
 * 改结构后旧数据被当成新数据解析）。
 */

/** 内存版存储：不依赖 AsyncStorage，单测里不需要 RN 运行时 */
function memoryStorage(initial: Record<string, string> = {}): StorageAdapter & {
  dump: () => Record<string, string>
} {
  const map = new Map(Object.entries(initial))
  return {
    get: (key) => Promise.resolve(map.get(key) ?? null),
    set: (key, value) => {
      map.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      map.delete(key)
      return Promise.resolve()
    },
    keys: () => Promise.resolve([...map.keys()]),
    dump: () => Object.fromEntries(map),
  }
}

/** 一个会抛错的存储：模拟「本地存储坏了」 */
const brokenStorage: StorageAdapter = {
  get: () => Promise.reject(new Error('存储读取失败')),
  set: () => Promise.reject(new Error('存储写入失败')),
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
    const storage = memoryStorage()
    const key = cacheKey('tasks')
    await writeCache(storage, key, payload)

    const result = await readCache<typeof payload>(storage, key, 1)
    expect(result.kind).toBe('hit')
    if (result.kind !== 'hit') return
    expect(result.value.data).toEqual(payload)
    expect(result.value.cachedAt).toBe('2026-03-04T03:10:00.000Z')
    // storedAt 是**客户端写入时刻**，与 cachedAt（服务端生成时刻）不是一回事
    expect(result.value.storedAt).not.toBe('')
  })

  it('缓存里存的是端点响应本身，不是被 select 之后的数据', async () => {
    const storage = memoryStorage()
    const key = cacheKey('events', 'a', 'b')
    await writeCache(storage, key, payload)
    const raw = storage.dump()[key] ?? ''
    // 断言元信息确实写进去了 —— 少了它版本校验就无从谈起
    expect(raw).toContain('"schemaVersion":1')
    expect(raw).toContain('"cachedAt"')
    expect(raw).toContain('"storedAt"')
  })
})

describe('缓存失效的三种情形都返回明确的 reason，不返回半成品', () => {
  it('没有缓存 → absent', async () => {
    const result = await readCache(memoryStorage(), cacheKey('goals'), 1)
    expect(result).toEqual({ kind: 'miss', reason: 'absent' })
  })

  it('版本不符 → version_mismatch，且带上两边的版本号', async () => {
    const storage = memoryStorage()
    const key = cacheKey('goals')
    await writeCache(storage, key, { ...payload, schemaVersion: 1 })

    const result = await readCache(storage, key, 2)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('version_mismatch')
    // 这一条很重要：版本不符时必须**说出来**，不能静默当没数据
    expect(result.detail).toContain('1')
    expect(result.detail).toContain('2')
  })

  it('内容不是合法 JSON → malformed，且带上原因', async () => {
    const storage = memoryStorage({ [cacheKey('tasks')]: '{ 这不是 json' })
    const result = await readCache(storage, cacheKey('tasks'), 1)
    expect(result.kind).toBe('miss')
    if (result.kind !== 'miss') return
    expect(result.reason).toBe('malformed')
    expect(result.detail).toContain('不是合法 JSON')
  })

  it('是合法 JSON 但缺少元信息 → malformed（不能当成有效缓存用）', async () => {
    const storage = memoryStorage({ [cacheKey('tasks')]: JSON.stringify({ tasks: [] }) })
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
})

describe('clearCache', () => {
  it('只清本命名空间的键，不动别的', async () => {
    const storage = memoryStorage({
      [cacheKey('tasks')]: '{}',
      [cacheKey('goals')]: '{}',
      'unrelated.key': 'keep me',
    })
    const removed = await clearCache(storage)
    expect(removed).toBe(2)
    expect(Object.keys(storage.dump())).toEqual(['unrelated.key'])
  })
})
