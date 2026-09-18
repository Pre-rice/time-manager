import AsyncStorage from '@react-native-async-storage/async-storage'
import type { StorageAdapter } from '@tm/shared/data'

/**
 * Android 的**存储载体实现** —— 接口与策略在 `@tm/shared/data`，这里只有载体。
 *
 * 依据 `docs/drafts/客户端主干与鉴权设计.md` §2.2：三端载体不同
 * （Web/桌面 用 IndexedDB、Android 用 AsyncStorage），但**接口统一**，
 * 而缓存策略、失效规则、乐观更新语义只写一遍。
 *
 * ⚠️ 接口类型**从 `@tm/shared/data` 导入**，不再在本文件重复定义一份。
 * P1 并行期间这里曾自己写了一份逐字相同的 `interface StorageAdapter` ——
 * 接口定义有两份就会有一天漂移（旧项目的病根），已收敛。
 * `apps/web/src/data/storage.ts` 同样从共享层取接口。
 *
 * 返回约定见 `@tm/shared/data` 的 `StorageAdapter`：**键不存在返回 `null`**。
 * `AsyncStorage.getItem` 天然就是 `null`，所以这一端**不需要任何归一化**。
 */
export const asyncStorageAdapter: StorageAdapter = {
  async get(key) {
    return AsyncStorage.getItem(key)
  },
  async set(key, value) {
    await AsyncStorage.setItem(key, value)
  },
  async remove(key) {
    await AsyncStorage.removeItem(key)
  },
  async keys() {
    // AsyncStorage 返回 readonly string[]，接口要求可变数组，这里拷一份。
    // 不直接 `as string[]` —— 那会让「调用方改了返回值」静默生效。
    return [...((await AsyncStorage.getAllKeys()) ?? [])]
  },
}
