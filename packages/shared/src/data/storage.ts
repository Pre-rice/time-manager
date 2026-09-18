/**
 * 本地存储适配器 —— **三端缓存载体的统一接口**。
 *
 * 依据 `docs/drafts/客户端主干与鉴权设计.md` §2.2：
 * 载体确实不同（Web = IndexedDB、Windows = Tauri Store、Android = AsyncStorage），
 * 但**接口统一**，而缓存策略、失效规则、乐观更新语义只写一遍。
 *
 * ⚠️ **本文件里没有平台 API**。`packages/shared` 会被 web 与 mobile **同时**
 * 打进 bundle，所以这里只能有接口与内存实现；真正的载体在两端各自的目录里：
 *
 * | 端 | 实现位置 |
 * |---|---|
 * | Web / Tauri | `apps/web/src/data/storage.ts`（IndexedDB，带可用性探测与降级） |
 * | Android | `apps/mobile/src/data/storage.ts`（AsyncStorage） |
 */

/**
 * 一个键值存储。**只存字符串** —— 序列化格式由缓存层决定，不由载体决定。
 *
 * ## 返回约定（两端的差异在这里收敛）
 *
 * `get` 返回 `string | null`：
 *   - 键不存在 → `null`
 *   - **不要返回 `undefined`**
 *
 * 为什么统一成 `null` 而不是 `undefined`：IndexedDB 的 `get()` 天然给
 * `undefined`，而 AsyncStorage 的 `getItem()` 天然给 `null`。**两种都真实存在**，
 * 所以接口必须选一个并让另一个适配 —— 我们选 `null`（更明确的「没有」语义，
 * 且 `Promise<string | null>` 与 AsyncStorage 的签名一致，移动端零适配）。
 *
 * 写适配器时注意：**别把 `undefined` 漏出去**。缓存层对此有显式防御
 * （见 `readCache`：返回 `undefined` 的适配器会被判为 `malformed` 并说明原因），
 * 而不是靠 `JSON.parse(undefined)` 抛一个看不懂的错。
 */
export interface StorageAdapter {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  /** 全部键 —— 「清除本地缓存」与「切换账号时清空自己的缓存」用 */
  keys(): Promise<string[]>
}

/**
 * 内存实现。
 *
 * 用途有两个，**都不是「兜底」**：
 *   1. **单测** —— 缓存与乐观更新的规则要能脱离浏览器与手机测；
 *   2. **载体不可用时的显式降级** —— 例如 Web 的隐私模式（IndexedDB 存在但写入即抛）。
 *      降级**必须被界面看见**（调用方负责报出来），不许静默。
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private readonly map = new Map<string, string>()

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.map.get(key) ?? null)
  }

  set(key: string, value: string): Promise<void> {
    this.map.set(key, value)
    return Promise.resolve()
  }

  remove(key: string): Promise<void> {
    this.map.delete(key)
    return Promise.resolve()
  }

  keys(): Promise<string[]> {
    return Promise.resolve([...this.map.keys()])
  }
}

export interface StorageResolution {
  storage: StorageAdapter
  /**
   * 是否发生了降级。
   *
   * **必须能被界面看到**：降级意味着「刷新后缓存不留」，属于用户应当知情的事。
   * 按铁律，降级不许静默 —— 调用方把这句话显示在设置页的「数据与同步」区。
   */
  degraded: boolean
  /** 降级原因（原文，不概括）；未降级时为 `null` */
  degradedReason: string | null
}
