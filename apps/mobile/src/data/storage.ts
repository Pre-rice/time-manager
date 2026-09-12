import AsyncStorage from '@react-native-async-storage/async-storage'

/**
 * 本地存储适配器 —— **载体因端而异，接口统一**。
 *
 * 见 `docs/客户端主干与鉴权设计.md` §2.2：三端载体不同（Web 用 IndexedDB、
 * Windows 用 Tauri Store、Android 用 AsyncStorage），但缓存策略、失效规则、
 * 乐观更新语义是**同一套**。所以这里只暴露四个方法，策略不写在这一层。
 *
 * ⚠️ `apps/mobile` 的这份是**移动端实现**。`apps/web` 有它自己的 IndexedDB 版，
 * 两边的**语义必须一致**（同样的 `schemaVersion` 校验、同样的整体替换写空值），
 * 否则同一条数据在两端行为不同。
 */
export interface StorageAdapter {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}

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
    // AsyncStorage 返回 readonly string[]，契约要求可变数组，这里拷一份。
    // 不直接 `as string[]` —— 那会让「调用方改了返回值」静默生效。
    return [...((await AsyncStorage.getAllKeys()) ?? [])]
  },
}
