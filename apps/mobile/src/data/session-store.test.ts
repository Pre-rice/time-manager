import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSecureStoreTokenStore,
  resetSecureStoreLoaderForTesting,
  SecureStoreUnavailableError,
  setSecureStoreLoaderForTesting,
  type SessionTokenStore,
} from './session-store.js'

/**
 * 会话存储的单测 —— 跑在纯 node 里，**不导入 `expo-secure-store`**。
 *
 * 这里要证明的恰恰是**最容易写错的那条路径**：
 * 安全存储不可用时**不许静默兜底**。若实现里写了一句
 * 「拿不到 secure-store 就改用 localStorage / AsyncStorage」，
 * 下面「不可用」那几条会全部失败 —— 而那正是它们存在的意义
 * （`AGENTS.md` 二·2：禁止静默兜底）。
 */

/** 一个够用的 `expo-secure-store` 替身：只有本模块真正调用的三个方法 */
function fakeNativeModule() {
  let value: string | null = null
  return {
    setItemAsync: vi.fn((_key: string, next: string) => {
      value = next
      return Promise.resolve()
    }),
    getItemAsync: vi.fn((_key: string) => Promise.resolve(value)),
    deleteItemAsync: vi.fn((_key: string) => {
      value = null
      return Promise.resolve()
    }),
  }
}

/** 造一个被注入加载器的 store。加载器返回什么由调用方决定 */
function storeWith(module: unknown): SessionTokenStore {
  setSecureStoreLoaderForTesting(() => Promise.resolve(module))
  return createSecureStoreTokenStore()
}

/** Web 目标的真实情形：`ExpoSecureStore.web.js` 的内容就是 `export default {}` */
const WEB_TARGET_MODULE: unknown = {}

afterEach(() => {
  resetSecureStoreLoaderForTesting()
})

describe('安全存储可用时', () => {
  it('存 → 读 → 删 三步都落到原生模块上，且用的是同一个键', async () => {
    const native = fakeNativeModule()
    const store = storeWith(native)

    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })

    await store.save('token-abc')
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: 'token-abc' })

    await store.clear()
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })

    // 键必须**只有一处定义**：三次调用用的是同一个键，写错一次就会「读不到自己刚写的 token」
    const keys = [
      native.setItemAsync.mock.calls[0]?.[0],
      native.getItemAsync.mock.calls[0]?.[0],
      native.deleteItemAsync.mock.calls[0]?.[0],
    ]
    expect(new Set(keys).size).toBe(1)
    expect(typeof keys[0]).toBe('string')
  })

  it('原生模块抛错时：save / clear 抛 SecureStoreUnavailableError，read 报 unavailable', async () => {
    const failing = {
      setItemAsync: () => Promise.reject(new Error('KeyStoreException: 未初始化')),
      getItemAsync: () => Promise.reject(new Error('KeyStoreException: 未初始化')),
      deleteItemAsync: () => Promise.reject(new Error('KeyStoreException: 未初始化')),
    }
    const store = storeWith(failing)

    await expect(store.save('token-abc')).rejects.toThrow(SecureStoreUnavailableError)
    await expect(store.clear()).rejects.toThrow(SecureStoreUnavailableError)

    // 读失败**不抛**，如实报成「不可用」—— 而不是返回一个 token: null
    // （那等于替用户说了一句「你没登录」，而我们并不知道这是不是真的）
    const read = await store.read()
    expect(read.kind).toBe('unavailable')
    if (read.kind === 'unavailable') {
      expect(read.reason).toMatch(/KeyStoreException/)
    }
  })
})

describe('安全存储不可用时 —— 不许静默兜底', () => {
  it('加载失败（模块不存在）：save / clear 抛错，read 报 unavailable', async () => {
    setSecureStoreLoaderForTesting(() => Promise.reject(new Error('Cannot find module')))
    const store = createSecureStoreTokenStore()

    await expect(store.save('token-abc')).rejects.toThrow(SecureStoreUnavailableError)
    await expect(store.clear()).rejects.toThrow(SecureStoreUnavailableError)
    await expect(store.read()).resolves.toMatchObject({ kind: 'unavailable' })
  })

  it('Web 目标（模块是空对象）：方法不存在也必须**显式失败**，不能被当成「没登录」', async () => {
    const store = storeWith(WEB_TARGET_MODULE)

    // 关键：read 返回的是 unavailable，而**不是** { kind: 'ok', token: null }
    const read = await store.read()
    expect(read.kind).toBe('unavailable')

    await expect(store.save('token-abc')).rejects.toThrow(SecureStoreUnavailableError)
    await expect(store.clear()).rejects.toThrow(SecureStoreUnavailableError)
  })

  it('模块只有部分方法（半残实现）：同样判为不可用，不去试那条半通的路', async () => {
    // 只有 getItemAsync —— 恰好是 Android 上「能读不能写」那类故障的形状
    const partial = { getItemAsync: () => Promise.resolve(null) }
    const store = storeWith(partial)

    const read = await store.read()
    expect(read.kind).toBe('unavailable')
    if (read.kind === 'unavailable') {
      expect(read.reason).toMatch(/setItemAsync/)
    }
    await expect(store.save('token-abc')).rejects.toThrow(SecureStoreUnavailableError)
  })

  it('判定只做一次：后续调用不会反复加载模块', async () => {
    const loader = vi.fn(() => Promise.resolve(WEB_TARGET_MODULE))
    setSecureStoreLoaderForTesting(loader)
    const store = createSecureStoreTokenStore()

    await store.read()
    await store.read()
    await expect(store.save('token-abc')).rejects.toThrow()
    await expect(store.clear()).rejects.toThrow()

    // 四次调用，只加载一次（否则每次请求都会多一次动态导入）
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('错误里带着原始原因，便于排查（不概括成一句「失败了」）', async () => {
    const store = storeWith(WEB_TARGET_MODULE)

    await expect(store.save('token-abc')).rejects.toThrow(/Web 目标下它本来就不提供安全存储/)

    const read = await store.read()
    expect(read.kind).toBe('unavailable')
    if (read.kind === 'unavailable') {
      expect(read.reason).toContain('getItemAsync')
    }
  })
})
