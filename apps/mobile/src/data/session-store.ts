/**
 * **会话 token 的安全存储** —— Android 端唯一的凭据落盘处。
 *
 * ## 为什么 token 不放进 `storage.ts`（AsyncStorage）
 *
 * 三端的会话携带方式是**已定案**的（`ARCHITECTURE.md` 客户端节、
 * `docs/客户端主干与鉴权设计.md`）：
 *
 * | 端 | 携带方式 | 谁存 |
 * |---|---|---|
 * | Web / 桌面 | `httpOnly` + `SameSite=Lax` Cookie | 浏览器 |
 * | **Android** | **响应体里的 `token`** | **`expo-secure-store`** |
 *
 * `storage.ts` 那个 `StorageAdapter`（AsyncStorage）是**缓存**载体：
 * 明文、可被同机其他进程/备份读到、没有 Android Keystore 参与。
 * 把凭据放进去，「token 存在安全区」这句话就变成假的。
 * 所以这里**另起一份接口，不含任何缓存语义** —— 它只管一件事：
 * 「这个装置的会话 token」。
 *
 * ## ⚠️ 本文件的核心约定：安全存储不可用时的行为
 *
 * `expo-secure-store` 在两种真实情形下不可用：
 *   1. **Web 目标** —— 它的实现是 `ExpoSecureStore.web.js`，内容就是 `export default {}`，
 *      也就是**一个空对象**，方法根本不存在（实测该文件，见下文的探测）；
 *   2. **部分模拟器 / 设备** —— Keystore 没初始化好，方法存在但**调用即抛**。
 *
 * 契约里对此**只允许两种做法**：显式抛错、或返回一个明确表示「没有安全存储」的结果。
 * 本文件**两者都用**，按「调用方能不能继续做事」来分：
 *
 * | 操作 | 不可用时 | 为什么 |
 * |---|---|---|
 * | `read` | 返回 `{ kind: 'unavailable' }` | 「读不到 token」在未登录时**本来就会发生**，是一个正常状态。若这里抛错，调用方就得用 try/catch 去区分「没登录」与「没有安全区」，很容易写错成「反正都当没登录」 |
 * | `save` / `clear` | **抛 `SecureStoreUnavailableError`** | 这是**写入**：登录成功了却存不下 token，是一个明确的失败，必须让调用方看见（`auth.ts` 的 `enter`/`login` 因此会让调用失败，而不是返回一个「已登录」但重启即掉线的假成功） |
 *
 * **绝不静默兜底成 `localStorage` / AsyncStorage。** 理由：那会把
 * 「token 存在安全区」变成一句假话 —— 调用方以为凭据在 Keystore 里，
 * 实际落在明文缓存中，而**代码里看不出任何异样**。这正是
 * `AGENTS.md` 二·2「禁止静默兜底」要禁的那类行为。
 */

/**
 * 安全存储的键。
 *
 * **只在这里定义一次**，不散落到调用点 —— 键名写错一次就会得到一个
 * 「读不到自己刚写的 token」的现象，而它看起来像「登录没生效」。
 *
 * 字符集受 `expo-secure-store` 限制（Android 上键名只允许
 * `[A-Za-z0-9._-]`），所以用点分隔而不是斜杠或冒号。
 */
const SESSION_TOKEN_KEY = 'tm.session.token'

/** `expo-secure-store` 暴露给本模块的最小面（只列我们真正调用的三个） */
type SecureStoreModule = Pick<
  typeof import('expo-secure-store'),
  'setItemAsync' | 'getItemAsync' | 'deleteItemAsync'
>

/** 加载安全存储模块。默认实现是**动态导入**；测试可以换掉它（见 `setSecureStoreLoaderForTesting`） */
export type SecureStoreLoader = () => Promise<unknown>

let loadSecureStore: SecureStoreLoader = () => import('expo-secure-store')

/**
 * **仅供测试**：替换安全存储模块的加载方式。
 *
 * 存在的理由：本项目的单测跑在纯 node 里，`expo-secure-store` 在那里跑不了
 * （它的原生模块不存在），而「不可用」这条路径**恰恰是最容易写错的一条**
 * ——静默兜底的写法会让它看起来正常。用一个可替换的加载器才能把它测到。
 *
 * ⚠️ 不要在生产代码里调用它。
 */
export function setSecureStoreLoaderForTesting(loader: SecureStoreLoader): void {
  loadSecureStore = loader
}

/** 恢复默认加载器（测试之间互相隔离用） */
export function resetSecureStoreLoaderForTesting(): void {
  loadSecureStore = () => import('expo-secure-store')
}

/** 安全存储不可用。**抛它，不吞它** —— 调用方必须决定怎么办 */
export class SecureStoreUnavailableError extends Error {
  /** 原始原因（探测结果原文或原生抛出的错误），便于排查，不概括 */
  readonly reason: string

  constructor(reason: string, options?: ErrorOptions) {
    super(`安全存储不可用，无法保存会话 token：${reason}`, options)
    this.name = 'SecureStoreUnavailableError'
    this.reason = reason
  }
}

/** 一次读取的结果 —— **「没有安全存储」与「没登录」是两件事，不合并** */
export type SessionTokenReadResult =
  | { readonly kind: 'ok'; readonly token: string | null }
  | { readonly kind: 'unavailable'; readonly reason: string }

/**
 * 会话 token 存储的接口。
 *
 * **做成接口是为了可注入**：单测在纯 node 里跑，注入一个内存实现
 * （见 `auth.test.ts`），`expo-secure-store` 一行都不用在测试里出现。
 */
export interface SessionTokenStore {
  /** @throws {SecureStoreUnavailableError} 安全存储不可用 */
  save(token: string): Promise<void>
  /** 未登录 / 安全存储不可用时的区别见 `SessionTokenReadResult` */
  read(): Promise<SessionTokenReadResult>
  /** @throws {SecureStoreUnavailableError} 安全存储不可用 */
  clear(): Promise<void>
}

/**
 * 把「加载到的模块」判定为可用的安全存储实现。
 *
 * 两道检查缺一不可：
 *   1. **模块本身**是否存在（导入失败 → 打包目标里没这个模块）；
 *   2. **三个方法**是否都是函数 —— Web 目标的实现是一个空对象，
 *      `getItemAsync` 是 `undefined`，直接调用会得到一个
 *      「`getItemAsync` is not a function」这种看不出根因的错。
 *
 * 判定结果里的文字是**给人和日志看的原始说明**，不是「兜底话术」。
 */
function asSecureStore(module: unknown): { store: SecureStoreModule } | { reason: string } {
  if (typeof module !== 'object' || module === null) {
    return { reason: 'expo-secure-store 未加载到模块（返回的不是对象）' }
  }
  const candidate = module as Record<string, unknown>
  const missing = (['setItemAsync', 'getItemAsync', 'deleteItemAsync'] as const).filter(
    (name) => typeof candidate[name] !== 'function',
  )
  if (missing.length > 0) {
    // Web 目标就是这一条：ExpoSecureStore.web.js 是 `export default {}`
    return {
      reason: `expo-secure-store 缺少方法：${missing.join('、')}（Web 目标下它本来就不提供安全存储）`,
    }
  }
  return { store: module as SecureStoreModule }
}

/**
 * 把原生抛出的错误翻译成 `SecureStoreUnavailableError`。
 *
 * ⚠️ **不按错误文案猜**「是设备不支持还是别的错」—— 我们不做那种分类，
 * 因为猜错会把一次真正的写入失败说成「设备不支持」。这里把**原始 message
 * 与 cause 原样带出去**，由调用方/日志去判断。
 */
function unavailableFrom(cause: unknown, what: string): SecureStoreUnavailableError {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new SecureStoreUnavailableError(`${what}时出错：${detail}`, { cause })
}

/**
 * 基于 `expo-secure-store` 的实现。
 *
 * 只在**首次真正使用时**加载模块（不在模块导入时）——
 * 与 `src/api.ts` 的「延迟创建客户端」同一条理由：
 * 导入即炸会让测试连 import 这个文件都做不到，而配置/能力问题应当在调用点报出来。
 */
export function createSecureStoreTokenStore(loader: SecureStoreLoader = loadSecureStore): SessionTokenStore {
  /** 加载一次、缓存住。`null` = 已确认不可用（不重复加载、不重复探测） */
  let resolved: { store: SecureStoreModule } | { reason: string } | null = null

  async function resolve(): Promise<{ store: SecureStoreModule } | { reason: string }> {
    if (resolved !== null) return resolved
    let module: unknown
    try {
      module = await loader()
    } catch (cause) {
      resolved = {
        reason: `加载 expo-secure-store 失败：${cause instanceof Error ? cause.message : String(cause)}`,
      }
      return resolved
    }
    resolved = asSecureStore(module)
    return resolved
  }

  return {
    async save(token: string): Promise<void> {
      const found = await resolve()
      if ('reason' in found) throw new SecureStoreUnavailableError(found.reason)
      try {
        await found.store.setItemAsync(SESSION_TOKEN_KEY, token)
      } catch (cause) {
        throw unavailableFrom(cause, '写入会话 token')
      }
    },

    async read(): Promise<SessionTokenReadResult> {
      const found = await resolve()
      if ('reason' in found) return { kind: 'unavailable', reason: found.reason }
      try {
        const token = await found.store.getItemAsync(SESSION_TOKEN_KEY)
        // 键不存在时 expo-secure-store 天然返回 null —— 正是「未登录」的表示
        return { kind: 'ok', token }
      } catch (cause) {
        /**
         * 读失败**不抛**，如实报成「不可用」。
         *
         * 这与 `save` 的处理不对称是**刻意的**：读失败的后果是「这次进不去」，
         * 调用方（`currentUser()`）有明确且正确的应对（当成未登录）；
         * 而写失败若被吞掉，用户会看到一个「已登录」却在重启后掉线的假象。
         * 注意这里**没有**返回 `token: null` —— 那等于说「你没登录」，
         * 是一句我们并不知道真假的话；返回 `unavailable` 才是实情。
         */
        return { kind: 'unavailable', reason: unavailableFrom(cause, '读取会话 token').reason }
      }
    },

    async clear(): Promise<void> {
      const found = await resolve()
      if ('reason' in found) throw new SecureStoreUnavailableError(found.reason)
      try {
        await found.store.deleteItemAsync(SESSION_TOKEN_KEY)
      } catch (cause) {
        throw unavailableFrom(cause, '删除会话 token')
      }
    },
  }
}

/** 生产用的那一个实例（`expo-secure-store` 实现） */
export const secureStoreTokenStore: SessionTokenStore = createSecureStoreTokenStore()

/** 保存会话 token。**存不下就抛** —— 不静默换成别的载体 */
export async function saveSessionToken(token: string): Promise<void> {
  await secureStoreTokenStore.save(token)
}

/**
 * 读会话 token。
 *
 * 返回的是**带可用性标记的结果**，不是裸的 `string | null`：
 * 后者会把「这台设备没有安全区」与「这台设备上没人登录」压成同一个 `null`，
 * 而这两件事对用户要说的话完全不同（一个该提示环境受限，一个该显示登录界面）。
 */
export async function readSessionToken(): Promise<SessionTokenReadResult> {
  return await secureStoreTokenStore.read()
}

/** 清除会话 token。**删不掉就抛** —— 否则会留下一个「以为已登出」的活凭据 */
export async function clearSessionToken(): Promise<void> {
  await secureStoreTokenStore.clear()
}
