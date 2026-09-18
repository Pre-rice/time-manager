import { afterEach, describe, expect, it } from 'vitest'
import {
  createAuthOps,
  createAuthPort,
  type AuthOps,
  type AuthPort,
  type AuthRequestInit,
} from './auth.js'
import {
  createSecureStoreTokenStore,
  SecureStoreUnavailableError,
  setSecureStoreLoaderForTesting,
  resetSecureStoreLoaderForTesting,
  type SessionTokenReadResult,
} from './session-store.js'
import type { ApiResponseLike } from './api-client.js'

/**
 * 鉴权数据层的单测 —— **纯 node，不碰 `expo-secure-store`，不碰网络**。
 *
 * `expo-secure-store` 在 node 里跑不了（原生模块不存在），所以数据层把
 * 「token 存哪里」与「请求怎么发」做成了注入点（`AuthPort`），
 * 这里注入内存实现。因此本文件里的每一条断言都**不依赖任何平台能力**，
 * 也不需要用 `as any` / `@ts-expect-error` 绕过类型。
 *
 * 覆盖的五件事：
 *   1. 未登录时 `currentUser()` 返回 `null`（而不是抛错）
 *   2. **`register` 成功后即是已登录**：服务端给的 token 被存下来了
 *   3. `login` 成功后 token 同样被存下来
 *   4. `logout` 之后 token 没了；**服务端失败时也要没**
 *   5. **401 → `null`，500 抛错**
 *
 * ⚠️ **`register` 与 `login` 分开测**，因为它们现在是**两个明确的动作**
 * （2026-09-14 用户定案，原话「登录注册还是要分开，避免输错用户名」）。
 * 曾经那个合并的 `enter` 入口已从契约里删除，这里也一并删掉了它的用例 ——
 * 「打错用户名不会报错、而是默默建号」那条路已经不存在。
 *
 * ## ⚠️ 长度约束：**只有「不能为空」**（2026-09-14 用户定案）
 *
 * 契约里原来的 `min(3)` / `min(8)` 已被**彻底去掉**，现在只剩 `min(1)` 与
 * 长度上限（防滥用）。所以本文件里**有两条方向相反的用例**，缺一不可：
 *
 *   - **短密码 / 短用户名必须发得出去**（「1 位也收」）——
 *     谁要是按「密码至少 8 位」那套习惯把校验加回来，它就红；
 *   - **空用户名 / 空密码必须被本地挡下、不发请求**（`min(1)` 是仅存的下限）。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 测试替身
// ─────────────────────────────────────────────────────────────────────────────

/** 服务端已签发的一个会话 */
const TEST_TOKEN = 'token-from-server-0f3a'

const TEST_USER = {
  id: '11111111-2222-4333-8444-555555555555',
  username: 'alice',
  createdAt: '2026-09-14T02:00:00.000Z',
}

/** 一个「token 存在哪」的内存实现。**不落盘、不兜底，就是一份 Map** */
class InMemoryTokenStore {
  readonly values = new Map<string, string>()
  /** 读的时候是否模拟「安全存储不可用」 */
  unavailableReason: string | null = null

  async save(token: string): Promise<void> {
    this.values.set('session', token)
  }

  async read(): Promise<SessionTokenReadResult> {
    if (this.unavailableReason !== null) {
      return { kind: 'unavailable', reason: this.unavailableReason }
    }
    return { kind: 'ok', token: this.values.get('session') ?? null }
  }

  async clear(): Promise<void> {
    this.values.delete('session')
  }
}

/** 一个「写入必然失败」的 token 存储 —— 模拟 Web 目标 / 部分模拟器上的安全存储 */
class SaveFailingTokenStore extends InMemoryTokenStore {
  override save(): Promise<void> {
    return Promise.reject(
      new SecureStoreUnavailableError('expo-secure-store 缺少方法：setItemAsync'),
    )
  }
}

interface RecordedRequest {
  path: string
  init: AuthRequestInit
  /** 这次请求实际带出去的 Authorization 头（没有则为 `null`） */
  authorization: string | null
}

/** 一个「请求怎么发」的内存实现：按路径返回预置响应，并记下每一次请求 */
class FakePort implements AuthPort {
  readonly requests: RecordedRequest[] = []
  /** 路径 → 响应。未预置的路径会抛错 —— 免得测试悄悄打到不存在的端点上 */
  private readonly routes = new Map<string, () => ApiResponseLike>()
  private token: string | null = null

  constructor(private readonly store: InMemoryTokenStore) {}

  on(path: string, handler: () => ApiResponseLike): void {
    this.routes.set(path, handler)
  }

  /**
   * 模拟「App 启动时把安全区里的 token 读进内存缓存」这一步。
   *
   * 测试若要造「这台设备上已经登录着」的初始状态，必须走这一条
   * （而不是直接往 store 里塞）—— 真实的 port 正是这样工作的：
   * `send` 读的是缓存，缓存只由 `readTokenState` / `saveToken` / `clearToken` 维护。
   */
  async restore(): Promise<void> {
    await this.readTokenState()
  }

  readToken(): string | null {
    return this.token
  }

  async saveToken(token: string): Promise<void> {
    await this.store.save(token)
    this.token = token
  }

  async clearToken(): Promise<void> {
    await this.store.clear()
    this.token = null
  }

  async readTokenState(): Promise<SessionTokenReadResult> {
    const result = await this.store.read()
    if (result.kind === 'ok') this.token = result.token
    return result
  }

  async send(path: string, init: AuthRequestInit): Promise<ApiResponseLike> {
    this.requests.push({ path, init, authorization: this.token })
    const handler = this.routes.get(path)
    if (handler === undefined) {
      throw new Error(`测试没有为 ${path} 预置响应（这本身就是个错误：路径写错了？）`)
    }
    return handler()
  }
}

/** 造一个响应。`status` 决定 `ok`，与真实的 `Response` 一致 */
function jsonResponse(status: number, body: unknown): ApiResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }
}

/** 服务端的统一错误形状（`apiErrorSchema`） */
function errorBody(code: string, message: string): unknown {
  return { error: { code, message } }
}

function setup(): { store: InMemoryTokenStore; port: FakePort; ops: AuthOps } {
  const store = new InMemoryTokenStore()
  const port = new FakePort(store)
  return { store, port, ops: createAuthOps(port) }
}

/**
 * 造「这台设备上已经登录着」的初始状态。
 *
 * 两步都要做：先写进安全存储（模拟上一次运行留下的），再让 port 读一次
 * （模拟 App 启动时把 token 读进内存）—— 与真实的 `createAuthPort` 完全一致。
 */
async function setupLoggedIn(): Promise<{
  store: InMemoryTokenStore
  port: FakePort
  ops: AuthOps
}> {
  const context = setup()
  await context.store.save(TEST_TOKEN)
  await context.port.restore()
  return context
}

// ─────────────────────────────────────────────────────────────────────────────
// currentUser
// ─────────────────────────────────────────────────────────────────────────────

describe('currentUser', () => {
  it('未登录：返回 null，且不抛错、不发请求', async () => {
    const { port, ops } = setup()

    await expect(ops.currentUser()).resolves.toBeNull()
    // 「没登录」是正常状态：连请求都不该发出去
    expect(port.requests).toHaveLength(0)
  })

  it('已登录：返回服务端给的 user，并带上 Bearer 头', async () => {
    const { port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/me', () => jsonResponse(200, { user: TEST_USER }))

    await expect(ops.currentUser()).resolves.toEqual(TEST_USER)

    expect(port.requests).toHaveLength(1)
    expect(port.requests[0]?.path).toBe('/api/v1/auth/me')
    expect(port.requests[0]?.init.method).toBe('GET')
    expect(port.requests[0]?.authorization).toBe(TEST_TOKEN)
  })

  it('401：翻译成 null（token 过期不是异常，界面该显示登录页）', async () => {
    const { port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/me', () => jsonResponse(401, errorBody('unauthorized', '会话已过期')))

    await expect(ops.currentUser()).resolves.toBeNull()
  })

  it('500：照旧抛错（服务端故障不许被翻译成「没登录」）', async () => {
    const { port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/me', () =>
      jsonResponse(500, errorBody('internal_error', '数据库连接失败')),
    )

    await expect(ops.currentUser()).rejects.toThrow(/数据库连接失败/)
  })

  it('网络层直接失败：照旧抛错', async () => {
    const { port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/me', () => {
      throw new TypeError('Network request failed')
    })

    await expect(ops.currentUser()).rejects.toThrow(/Network request failed/)
  })

  it('安全存储不可用：返回 null（本机不可能持有会话，这是一句真话）', async () => {
    const { port, store, ops } = setup()
    store.unavailableReason = 'expo-secure-store 缺少方法：getItemAsync'
    port.readToken = () => TEST_TOKEN // 故意让缓存里有一个 token，验证不会拿它去发请求

    await expect(ops.currentUser()).resolves.toBeNull()
    expect(port.requests).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// register
// ─────────────────────────────────────────────────────────────────────────────

describe('register', () => {
  it('注册成功后即是已登录：服务端给的 token 被存进安全存储', async () => {
    const { store, port, ops } = setup()
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )

    const result = await ops.register({ username: 'alice', password: 'password123' })

    expect(result.token).toBe(TEST_TOKEN)
    // 这一条就是「注册端点自己签发会话」的落点：存的是服务端给的那个 token
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: TEST_TOKEN })
  })

  it('注册后可以直接问 currentUser：拿到 just-registered 的用户', async () => {
    const { port, ops } = setup()
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )
    port.on('/api/v1/auth/me', () => jsonResponse(200, { user: TEST_USER }))

    await ops.register({ username: 'alice', password: 'password123' })

    await expect(ops.currentUser()).resolves.toEqual(TEST_USER)
    // 注册请求本身是匿名的；/me 才该带上 Bearer
    expect(port.requests[0]?.authorization).toBeNull()
    expect(port.requests[1]?.authorization).toBe(TEST_TOKEN)
  })

  it('请求体按契约发出（打的是 register 端点，不是 login）', async () => {
    const { port, ops } = setup()
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )

    await ops.register({ username: 'alice', password: 'password123' })

    const sent = port.requests[0]
    expect(sent?.path).toBe('/api/v1/auth/register')
    expect(sent?.init.method).toBe('POST')
    expect(sent?.init.body).toEqual({ username: 'alice', password: 'password123' })
  })

  it('短密码（3 位）也能注册：请求发得出去，且 token 照样存下来', async () => {
    const { store, port, ops } = setup()
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )

    /**
     * 这一条以前是**反的**（原名「密码不足 8 位：本地就按契约挡下」）。
     *
     * 2026-09-14 用户定案：「用户名和密码不要有 3 位和 8 位的限制」＋
     * 「这种限制要彻彻底底地去掉」。所以现在 `min(1)` 才是唯一的下限，
     * 3 位密码**必须发得出去** —— 若哪天有人按「密码至少 8 位」那套习惯
     * 把校验加回来，这一条会立刻变红。
     */
    const result = await ops.register({ username: 'bob', password: 'abc' })

    expect(result.token).toBe(TEST_TOKEN)
    expect(port.requests[0]?.init.body).toEqual({ username: 'bob', password: 'abc' })
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: TEST_TOKEN })
  })

  it('短用户名（1 位）也能注册：没有 3 位门槛', async () => {
    const { store, port, ops } = setup()
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )

    await ops.register({ username: 'a', password: 'p' })

    expect(port.requests[0]?.init.body).toEqual({ username: 'a', password: 'p' })
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: TEST_TOKEN })
  })

  it('空用户名 / 空密码：本地就挡下、不发请求（`min(1)` 是现在唯一还剩的下限）', async () => {
    const { port, ops } = setup()

    // 空用户名：建不出「用户名为空」的账号 —— 那种账号既登不进去又占着唯一索引
    await expect(ops.register({ username: '', password: 'abc' })).rejects.toThrow(/用户名不能为空/)
    // 空密码同理
    await expect(ops.register({ username: 'alice', password: '' })).rejects.toThrow(/密码不能为空/)
    // 两个都空
    await expect(ops.register({ username: '', password: '' })).rejects.toThrow()

    // 三次都被本地拦下，一次都不许打出去
    expect(port.requests).toHaveLength(0)
  })

  it('用户名已被占用（400）：抛错，且**不存任何 token**（绝不静默顶替或转去登录）', async () => {
    const { store, port, ops } = setup()
    port.on('/api/v1/auth/register', () =>
      jsonResponse(400, errorBody('validation_failed', '这个用户名已经被使用了')),
    )

    await expect(ops.register({ username: 'alice', password: 'password123' })).rejects.toThrow(
      /这个用户名已经被使用了/,
    )
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })

  it('服务端返回的形状不符契约（缺 token）：抛错，且不存 token', async () => {
    const { store, port, ops } = setup()
    // 少了 token —— 正是「契约声明了但服务端没给」的那类漂移
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, { user: TEST_USER, expiresAt: '2026-10-14T02:00:00.000Z' }),
    )

    await expect(ops.register({ username: 'alice', password: 'password123' })).rejects.toThrow(
      /响应不符合契约/,
    )
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })

  it('安全存储不可用：注册整体失败，不返回「已登录」的假成功', async () => {
    const store = new SaveFailingTokenStore()
    const port = new FakePort(store)
    port.on('/api/v1/auth/register', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )
    /**
     * 真正的 port 接上一个「存不下」的安全存储 —— 这正是 Web 目标 /
     * 部分模拟器上的真实情形。
     *
     * 期望：**整体抛错**。若实现改成「存不下就算了、先当注册成功」，
     * 这一条会失败 —— 而那正是要拦住的行为（用户会看到已登录、
     * 重启后却掉线，且没有任何地方报告过失败）。
     */
    const ops = createAuthOps(port)

    await expect(ops.register({ username: 'alice', password: 'password123' })).rejects.toThrow(
      SecureStoreUnavailableError,
    )
    // 失败路径上不许留下半个会话
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// login
// ─────────────────────────────────────────────────────────────────────────────

describe('login', () => {
  it('成功后同样把 token 存下来', async () => {
    const { store, port, ops } = setup()
    port.on('/api/v1/auth/login', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )

    const result = await ops.login({ username: 'alice', password: 'password123' })

    expect(result.token).toBe(TEST_TOKEN)
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: TEST_TOKEN })
  })

  it('打的是 login 端点（不是 register）：**打错用户名只会 401，绝不会建号**', async () => {
    const { store, port, ops } = setup()
    port.on('/api/v1/auth/login', () =>
      jsonResponse(401, errorBody('unauthorized', '用户名或密码不正确')),
    )

    await expect(ops.login({ username: 'alic', password: 'password123' })).rejects.toThrow(
      /用户名或密码不正确/,
    )

    // 关键：没有落到 register 上，也没有留下任何 token
    expect(port.requests[0]?.path).toBe('/api/v1/auth/login')
    expect(port.requests).toHaveLength(1)
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })

  it('短密码也能登录：注册与登录的长度规则现在**完全一致**（都只有「不能为空」）', async () => {
    const { port, ops } = setup()
    port.on('/api/v1/auth/login', () =>
      jsonResponse(200, {
        user: TEST_USER,
        expiresAt: '2026-10-14T02:00:00.000Z',
        token: TEST_TOKEN,
      }),
    )

    /**
     * 以前这里写的是「密码只要求非空（老账号可能短于 8 位）」——
     * 那句话的言外之意是「注册卡长度、登录不卡」，**两条规则不一样**。
     * 现在契约把注册的下限也去掉了，两边都是 `min(1)`，
     * 所以这条用例的重点变成：**两边一致**。
     */
    const result = await ops.login({ username: 'alice', password: 'p' })

    expect(result.token).toBe(TEST_TOKEN)
    expect(port.requests[0]?.init.body).toEqual({ username: 'alice', password: 'p' })
  })

  it('空密码：本地挡下、不发请求（与注册同一句文案）', async () => {
    const { port, ops } = setup()

    await expect(ops.login({ username: 'alice', password: '' })).rejects.toThrow(/密码不能为空/)
    await expect(ops.login({ username: '', password: 'p' })).rejects.toThrow(/用户名不能为空/)
    expect(port.requests).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// logout
// ─────────────────────────────────────────────────────────────────────────────

describe('logout', () => {
  it('正常路径：请求带上 Bearer，且本地 token 被清掉', async () => {
    const { store, port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/logout', () => jsonResponse(200, { ok: true }))

    await ops.logout()

    expect(port.requests[0]?.path).toBe('/api/v1/auth/logout')
    expect(port.requests[0]?.authorization).toBe(TEST_TOKEN)
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })

  it('服务端失败：**照样清掉**本地 token，并把失败抛出去', async () => {
    const { store, port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/logout', () =>
      jsonResponse(500, errorBody('internal_error', '数据库连接失败')),
    )

    await expect(ops.logout()).rejects.toThrow(/数据库连接失败/)
    // 关键断言：失败路径上本地也必须已经清干净
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })

  it('服务端 401（会话早就没了）：失败照旧抛出，但本地 token 一样要清掉', async () => {
    const { store, port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/logout', () => jsonResponse(401, errorBody('unauthorized', '会话无效')))

    await expect(ops.logout()).rejects.toThrow(/会话无效/)
    await expect(store.read()).resolves.toEqual({ kind: 'ok', token: null })
  })

  it('登出后再问 currentUser：返回 null，且不再发请求', async () => {
    const { port, ops } = await setupLoggedIn()
    port.on('/api/v1/auth/logout', () => jsonResponse(200, { ok: true }))

    await ops.logout()
    await expect(ops.currentUser()).resolves.toBeNull()
    // 只有登出那一次请求
    expect(port.requests).toHaveLength(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// token 落盘位置 —— 「只走安全存储，不许落到可读位置」的运行时证据
// ─────────────────────────────────────────────────────────────────────────────

describe('生产 port 的 token 落盘位置', () => {
  afterEach(() => {
    resetSecureStoreLoaderForTesting()
  })

  /**
   * 这一组是**给「token 到底写哪去了」这个问题一个运行时答案**，
   * 而不是靠读代码相信。
   *
   * 做法：把唯一的可用落盘处（`expo-secure-store`）换成替身，
   * 然后走**生产**的 `createAuthPort()`，看 token 有没有真的到那里。
   * `createAuthPort` 能碰到的存储只有注入进来的那一个 ——
   * 若哪天有人在里面加了一句「顺手也写一份到 AsyncStorage」，
   * 这里仍然只会看到安全存储被写（**所以本组测的是「可达性」，
   * 剩下那一半由 import 检查兜住**：`auth.ts` / `session-store.ts`
   * 在运行时只 import `expo-secure-store`，AsyncStorage 的适配器
   * 只被 `hooks.ts` 的数据缓存使用，与 token 无关）。
   *
   * ⚠️ **两点顺序/构造上的坑（都实测踩到过，别再踩）**：
   *
   * 1. **装载器替身必须在构造 store 之前就位。** 默认装载器是在
   *    `createSecureStoreTokenStore(loader = loadSecureStore)` **求值那一刻**
   *    绑定的，晚替换来不及 —— 会走进真实包，而真实包在 node 里连解析都过不去
   *    （它的源码里有 Flow 类型标注：`Parse failure: Flow is not supported`）。
   * 2. **不能指望模块级的 `secureStoreTokenStore` 单例。** 那个实例在
   *    **import 本模块时**就已经构造好了，用的必然是真实装载器；
   *    所以这里显式 `createSecureStoreTokenStore()` 造一个自己的，
   *    再把它作为 `store` 注入给生产的 `createAuthPort()` ——
   *    测的仍然是**生产那一份 port 代码**（`saveToken` / `readTokenState` /
   *    `clearToken` / Bearer 注入都在里面），只是把落盘载体换成了受控的替身。
   */
  it('saveToken / readTokenState / clearToken 都只落到注入的安全存储上', async () => {
    let plaintext: string | null = null
    const calls: string[] = []
    setSecureStoreLoaderForTesting(() =>
      Promise.resolve({
        setItemAsync: (_key: string, value: string) => {
          calls.push('setItemAsync')
          plaintext = value
          return Promise.resolve()
        },
        getItemAsync: (_key: string) => {
          calls.push('getItemAsync')
          return Promise.resolve(plaintext)
        },
        deleteItemAsync: (_key: string) => {
          calls.push('deleteItemAsync')
          plaintext = null
          return Promise.resolve()
        },
      }),
    )

    // 装载器替身就位之后才构造 —— 顺序是这段测试的一部分，不要上移
    const secureStore = createSecureStoreTokenStore()
    const port = createAuthPort({
      store: secureStore,
      // 明确地断网：本用例不该发出任何请求
      baseUrl: () => {
        throw new Error('本用例不该发请求')
      },
    })

    await port.saveToken(TEST_TOKEN)
    expect(plaintext).toBe(TEST_TOKEN)
    await expect(port.readTokenState()).resolves.toEqual({ kind: 'ok', token: TEST_TOKEN })
    await port.clearToken()
    expect(plaintext).toBeNull()

    // 三个动作确实都打到了安全存储上（不是「碰巧没写」）
    expect(calls).toEqual(['setItemAsync', 'getItemAsync', 'deleteItemAsync'])
  })

  it('安全存储不可用时 saveToken 抛错，且**没有**任何其他落盘处接住它', async () => {
    // Web 目标的真实形状：模块是个空对象
    setSecureStoreLoaderForTesting(() => Promise.resolve({}))
    const port = createAuthPort({
      store: createSecureStoreTokenStore(),
      baseUrl: () => {
        throw new Error('本用例不该发请求')
      },
    })

    await expect(port.saveToken(TEST_TOKEN)).rejects.toThrow(SecureStoreUnavailableError)
    // 这一句是断言的核心：失败被**如实抛出**，而不是静默换成明文存储
    await expect(port.readTokenState()).resolves.toMatchObject({ kind: 'unavailable' })
  })
})
