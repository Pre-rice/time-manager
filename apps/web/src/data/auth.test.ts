import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LoginResponse } from '@tm/shared/contracts'
import { ApiRequestError } from './http/errors.js'
import { createMockApiClient } from './mock/mockApiClient.js'
import { createQueryClient } from './queryClient.js'
import { AUTH_ERROR_ID, type QueryClient } from './queryClient/types.js'
import { MemoryStorageAdapter } from './storage.js'
import type { CallOptions, DataSource } from './types.js'
import { createClock, type Clock } from '../domain/time.js'

/**
 * 鉴权管线的测试 —— 数据层这一侧。
 *
 * ## 为什么单独一个文件
 *
 * `queryClient.test.ts` 盯的是乐观更新的六条规则；鉴权这一套**没有**乐观更新、
 * 也**没有**冲突队列，它有自己的两条要点，混在一起会让那份文件的主题散掉：
 *
 *   1. **`currentUser` 未登录返回 `null`，不是抛错** —— 401 是预期状态。
 *      这条最容易写反：写成抛错的话，每个调用点都得 try/catch 去分辨
 *      「401 = 没登录」与「500 = 服务端坏了」，而后者会被一起吞掉。
 *   2. **注册与登录是两个动作**（2026-09-14 用户定案）。合并成一个「进入」入口
 *      会让**用户名打错一个字母就静默建出一个新号** —— 用户看到空列表会以为
 *      「我的数据没了」。所以「用户名已被占用就报错」是这一组的硬底线。
 *
 * ## 为什么 http 那条路要 `vi.mock('../api.js')`
 *
 * 本仓库没有 `fetch` 桩、也没有起真服务端的测试环境，而 `httpApiClient` 是
 * 直接 `import { api } from '../../api.js'` 的。所以这里**换掉那一个模块**，
 * 让 Hono 客户端的方法变成可观察的假实现 —— 被测的仍是 `httpApiClient`
 * 自己的逻辑（状态码翻译、契约校验、错误抛出），不是 Hono。
 *
 * ⚠️ 所以下面**成对**检查：状态码翻译，以及「确实打到了哪个端点」。
 * 只测前者的话，把路径写错（比如把 `register` 打成 `enter`）测试照样是绿的。
 *
 * ⚠️ mock 的路径参数是**相对测试文件**解析的：测试在 `src/data/` 下，
 * 所以要写 `'../api.js'`（指向 `src/api.ts`）。写成 `'./api.js'` 会指向
 * 不存在的 `src/data/api.ts` —— Vitest **不报错、静默不生效**，真实 Hono
 * 客户端照跑，然后在 Node 里抛 `Failed to parse URL from /api/...`。
 * 这是实测踩出来的：症状看起来像「httpApiClient 写错了」，其实是 mock 没挂上。
 */

/** 一次被记下来的调用 */
interface Call {
  body: unknown
  options: unknown
}

interface Recorder {
  calls: Call[]
  /** 下一次调用返回哪一条响应（多条时依次弹；只剩一条时反复用） */
  queue: Response[]
  /** 被调用过的端点名，按顺序 */
  names: string[]
}

let recorder: Recorder

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * 记一次调用并返回队首响应。
 *
 * 参数形态有两种（与真实调用一致）：
 *   - 有 body 的端点：`$post({ json: body }, options)`
 *   - 没有 body 的端点：`$post(options)` / `$get(options)`
 * 两种都要能记下来，所以这里用 `...args` 而不是固定签名。
 *
 * 队列空了会抛错 —— 让「测试没准备响应」当场炸，而不是拿一个 undefined
 * 去喂 `decodeResponse`、报出一个看不懂的错。
 */
function record(name: string, ...args: unknown[]): Response {
  const first = args[0]
  const hasJson =
    typeof first === 'object' &&
    first !== null &&
    Object.prototype.hasOwnProperty.call(first, 'json')
  recorder.calls.push({
    body: hasJson ? (first as { json: unknown }).json : undefined,
    options: hasJson ? args[1] : first,
  })
  recorder.names.push(name)
  const next = recorder.queue.length > 1 ? recorder.queue.shift() : recorder.queue[0]
  if (next === undefined) throw new Error(`测试没有给 ${name} 准备响应`)
  return next
}

vi.mock('../api.js', () => {
  const make =
    (name: string) =>
    async (...args: unknown[]): Promise<Response> =>
      record(name, ...args)
  const id = {
    $get: make('with-id.$get'),
    $patch: make('with-id.$patch'),
    $delete: make('with-id.$delete'),
  }
  return {
    api: {
      api: {
        v1: {
          events: {
            $get: make('events.$get'),
            $post: make('events.$post'),
            ':id': {
              ...id,
              occurrence: {
                $post: make('occurrence.$post'),
                $delete: make('occurrence.$delete'),
              },
            },
          },
          tasks: { $get: make('tasks.$get'), $post: make('tasks.$post'), ':id': id },
          goals: { $get: make('goals.$get'), $post: make('goals.$post'), ':id': id },
          'calendar-markers': { $get: make('markers.$get') },
          sync: {
            status: { $get: make('sync.status.$get') },
            fudan: { $post: make('sync.fudan.$post') },
          },
          auth: {
            register: { $post: make('auth.register.$post') },
            login: { $post: make('auth.login.$post') },
            logout: { $post: make('auth.logout.$post') },
            me: { $get: make('auth.me.$get') },
          },
        },
      },
    },
  }
})

// 静态 import 会被提升到 `vi.mock` 之前，所以这一个**必须**动态取
const { createHttpApiClient } = await import('./http/httpApiClient.js')

beforeEach(() => {
  recorder = { calls: [], queue: [], names: [] }
})

// ─────────────────────────────────────────────────────────────────────────────
// 假数据源
// ─────────────────────────────────────────────────────────────────────────────

const clock: Clock = createClock('Asia/Shanghai')

function mockSource(): DataSource {
  return createMockApiClient(clock)
}

/**
 * 从一次调用里取出「是抛了还是返回了」。
 *
 * 断言「未登录返回 null 而不是抛错」时**必须**用这个，不能写成
 * `expect(...).rejects`（那正好是要避免的语义）。
 */
async function outcomeOf<T>(
  promise: Promise<T>,
): Promise<{ kind: 'returned'; value: T } | { kind: 'threw'; cause: unknown }> {
  return promise.then(
    (value) => ({ kind: 'returned' as const, value }),
    (cause: unknown) => ({ kind: 'threw' as const, cause }),
  )
}

describe('假数据源的鉴权：开局未登录', () => {
  it('currentUser 返回 null，**不抛错**（未登录是正常状态，不是异常）', async () => {
    const source = mockSource()
    // 关键：这一句不许改写成 expect(...).rejects —— 那正是要避免的语义
    await expect(source.currentUser()).resolves.toBeNull()
  })

  it('用一个能分辨「抛了」与「返回 null」的写法再确认一次', async () => {
    const source = mockSource()
    const outcome = await outcomeOf(source.currentUser())
    expect(outcome.kind).toBe('returned')
    if (outcome.kind === 'returned') expect(outcome.value).toBeNull()
  })
})

describe('假数据源的注册：与真服务端同源（不许放宽）', () => {
  it('注册成功后**即是已登录**（服务端在这一步就签发会话，不用再 login 一次）', async () => {
    const source = mockSource()
    const result = await source.register({ username: 'alice', password: 'password-1' })

    expect(result.user.username).toBe('alice')
    expect(result.user.id.length).toBeGreaterThan(0)
    // 会话**立即**生效 —— 这一条是「注册即登录」的落点
    await expect(source.currentUser()).resolves.toEqual(result.user)
    // `token` 是假数据源的占位串，但必须**有值**（契约里它是必填）
    expect(result.token.length).toBeGreaterThan(0)
  })

  /**
   * ⚠️ 这两条原来断言的是**另一件事**，2026-09-14 契约改了之后跟着改：
   *
   * 原文是「用户名太短 → 400」「密码太短 → 400」，钉的是
   * `registerRequestSchema` 的 `min(3)` / `min(8)`。
   * 用户定案「这种限制要彻彻底底地去掉」，那两条下限已从契约里删掉
   * （见 `packages/shared/src/contracts/index.ts` 的 `registerRequestSchema`）。
   *
   * **这不是把断言放宽，是把断言挪到新的边界上**：
   * 原来要证明「太短会被拒」，现在要证明「短**能进去**」——
   * 否则「限制去掉了」这件事没有任何测试钉着，将来谁把 min 加回去都不会红。
   * 上限（64 / 256）留着，也一并钉住：那是防滥用，不是密码策略。
   */
  it('用户名只有 2 位 → **能注册**（下限已去掉，这是刻意的新行为）', async () => {
    const source = mockSource()
    const result = await source.register({ username: 'ab', password: 'password-1' })

    expect(result.user.username).toBe('ab')
    // 注册即登录 —— 与其它注册路径同一条语义
    await expect(source.currentUser()).resolves.toEqual(result.user)
  })

  it('密码只有 3 位 → **能注册**（下限已去掉，这是刻意的新行为）', async () => {
    const source = mockSource()
    const result = await source.register({ username: 'newcomer', password: 'sh0' })

    expect(result.user.username).toBe('newcomer')
    // 短密码要能**再登录一次**：只证明「注册没抛错」是不够的
    await source.logout()
    await expect(source.login({ username: 'newcomer', password: 'sh0' })).resolves.toMatchObject({
      user: { username: 'newcomer' },
    })
  })

  it('用户名超过 64 位 → 400（上限还在，它是防滥用不是密码策略）', async () => {
    const source = mockSource()
    const outcome = await outcomeOf(
      source.register({ username: 'u'.repeat(65), password: 'password-1' }),
    )

    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect(outcome.cause).toBeInstanceOf(ApiRequestError)
      expect((outcome.cause as ApiRequestError).status).toBe(400)
    }
    // 被拒之后**没有**留下任何半成品账号
    await expect(source.currentUser()).resolves.toBeNull()
  })

  /**
   * 空值必须被拦住 —— 这一条是用户实测出来的：
   * 「怎么用户名和密码都不填就直接注册并登录了？」
   *
   * 起因是我第一版把 `min(3)` / `min(8)` 连同**非空**一起去掉了
   * （`z.string()` 本身接受 `''`），于是点一下「注册并登录」就建出一个
   * 用户名为空的账号。现在下限收回 `min(1)`：3 位 / 8 位那类门槛不要，
   * 但**空不是一种取值**。
   *
   * 文案与 `loginRequestSchema` 逐字一致（「用户名不能为空」/「密码不能为空」），
   * 所以界面上两条路说的是同一句话。
   */
  it('用户名为空 → 400「用户名不能为空」，且**不建号**', async () => {
    const source = mockSource()
    const outcome = await outcomeOf(source.register({ username: '', password: 'password-1' }))

    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect(outcome.cause).toBeInstanceOf(ApiRequestError)
      const error = outcome.cause as ApiRequestError
      expect(error.status).toBe(400)
      expect(error.message).toBe('用户名不能为空')
    }
    await expect(source.currentUser()).resolves.toBeNull()
  })

  it('密码为空 → 400「密码不能为空」，且**不建号**', async () => {
    const source = mockSource()
    const outcome = await outcomeOf(source.register({ username: 'empty-pw', password: '' }))

    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect(outcome.cause).toBeInstanceOf(ApiRequestError)
      const error = outcome.cause as ApiRequestError
      expect(error.status).toBe(400)
      expect(error.message).toBe('密码不能为空')
    }
    await expect(source.currentUser()).resolves.toBeNull()
  })

  it('用户名已被占用 → 报错，且**绝不顶掉已有账号**', async () => {
    const source = mockSource()
    const first = await source.register({ username: 'alice', password: 'password-1' })
    await source.logout()

    const outcome = await outcomeOf(source.register({ username: 'alice', password: 'another-one' }))
    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect(outcome.cause).toBeInstanceOf(ApiRequestError)
      // 「这个名字被占了」让人换一个 —— 与登录失败的 401「核对凭据」不是一回事
      const error = outcome.cause as ApiRequestError
      expect(error.status).toBe(400)
      expect(error.message).toContain('已经被使用')
    }
    // 账号还是原来那个：密码没被换掉、也没多出一个号
    await expect(
      source.login({ username: 'alice', password: 'password-1' }),
    ).resolves.toMatchObject({
      user: { id: first.user.id, username: 'alice' },
    })
    await expect(
      outcomeOf(source.login({ username: 'alice', password: 'another-one' })),
    ).resolves.toMatchObject({ kind: 'threw' })
  })

  it('username 大小写不敏感：Alice 与 alice 是同一个账号', async () => {
    const source = mockSource()
    const first = await source.register({ username: 'Alice', password: 'password-1' })
    await source.logout()

    // 换一种大小写注册 → 视为同一个名字，被占用
    const outcome = await outcomeOf(source.register({ username: 'alice', password: 'password-1' }))
    expect(outcome.kind).toBe('threw')

    // 换一种大小写登录 → 进得去，且 user 里是**建号时**的写法
    const logged = await source.login({ username: 'alice', password: 'password-1' })
    expect(logged.user.id).toBe(first.user.id)
    expect(logged.user.username).toBe('Alice')
  })
})

describe('假数据源的登录 / 登出', () => {
  it('登录成功后 currentUser 返回该用户；登出之后返回 null', async () => {
    const source = mockSource()
    const created = await source.register({ username: 'bob', password: 'password-1' })
    await source.logout()
    await expect(source.currentUser()).resolves.toBeNull()

    const loggedIn = await source.login({ username: 'bob', password: 'password-1' })
    expect(loggedIn.user.id).toBe(created.user.id)
    await expect(source.currentUser()).resolves.toEqual(created.user)

    await source.logout()
    // **返回 null，不是抛错** —— 与第一次打开时的行为逐字一致
    await expect(source.currentUser()).resolves.toBeNull()
  })

  it('密码错 → 401，且**仍然未登录**', async () => {
    const source = mockSource()
    await source.register({ username: 'alice', password: 'password-1' })
    await source.logout()

    const outcome = await outcomeOf(source.login({ username: 'alice', password: 'wrong-password' }))
    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect(outcome.cause).toBeInstanceOf(ApiRequestError)
      const error = outcome.cause as ApiRequestError
      expect(error.status).toBe(401)
      expect(error.code).toBe('unauthorized')
    }
    await expect(source.currentUser()).resolves.toBeNull()
  })

  it('用户名不存在 → 401，**不建号**（这是它与 register 的关键区别）', async () => {
    const source = mockSource()
    const outcome = await outcomeOf(source.login({ username: 'nobody', password: 'password-1' }))

    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect((outcome.cause as ApiRequestError).status).toBe(401)
    }
    // **没有**因为一次登录尝试就凭空建出一个号
    await expect(source.currentUser()).resolves.toBeNull()
    await expect(
      outcomeOf(source.login({ username: 'nobody', password: 'password-1' })),
    ).resolves.toMatchObject({ kind: 'threw' })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 查询层
// ─────────────────────────────────────────────────────────────────────────────

function makeClient(source: DataSource = mockSource()): QueryClient {
  return createQueryClient({ source, storage: new MemoryStorageAdapter(), clock })
}

/**
 * 造一个「只有某一个方法行为不同」的数据源。
 *
 * 为什么不写成 `{ ...base, currentUser: … }`：`MockApiClient` 的方法依赖
 * 实例上的私有字段，展开成普通对象后 `this` 就丢了 —— 那些方法在这条测试里
 * 虽然没被调用，但**看起来能调用、一调就崩**的对象是个陷阱。
 * 这里显式把其余方法绑回原实例，坏掉的路只剩被测的那一个。
 */
function overriding<K extends keyof DataSource>(
  key: K,
  value: DataSource[K],
  base: DataSource = mockSource(),
): DataSource {
  const copy = Object.fromEntries(
    Object.entries(base).map(([name, method]) => [
      name,
      typeof method === 'function'
        ? (method as (...args: unknown[]) => unknown).bind(base)
        : method,
    ]),
  ) as unknown as DataSource
  return { ...copy, [key]: value }
}

/** 从快照里取会话（写成判别式，避免 `?.` 让断言在「没数据」时静默通过） */
function sessionOf(client: QueryClient) {
  const state = client.getSnapshot().session
  if (state.kind !== 'ready') throw new Error(`session 状态不是 ready：${state.kind}`)
  return state.data
}

function authError(client: QueryClient): string | null {
  return client.getSnapshot().writeErrors.find((e) => e.id === AUTH_ERROR_ID)?.message ?? null
}

describe('查询层：会话是快照的一部分（别处能订阅到「会话变了」）', () => {
  it('start() 之后未登录 → session 是 ready(null)，不是 failed', async () => {
    const client = makeClient()
    await client.start()

    const state = client.getSnapshot().session
    expect(state.kind).toBe('ready')
    if (state.kind === 'ready') expect(state.data).toBeNull()
  })

  it('订阅者在会话变化时被通知到（不是只有数据变了才通知）', async () => {
    const client = makeClient()
    await client.start()
    let notified = 0
    const unsubscribe = client.subscribe(() => {
      notified += 1
    })

    expect(await client.register({ username: 'carol', password: 'password-1' })).toBe(true)

    expect(notified).toBeGreaterThan(0)
    expect(sessionOf(client)?.username).toBe('carol')
    unsubscribe()
  })

  it('注册之后 refreshSession() 取回的是同一个用户；logout 之后是 null', async () => {
    const client = makeClient()
    await client.start()

    expect(await client.register({ username: 'carol', password: 'password-1' })).toBe(true)
    // 从数据源**重取**一次（不是读本地那份）
    await client.refreshSession()
    expect(sessionOf(client)?.username).toBe('carol')

    expect(await client.logout()).toBe(true)
    await client.refreshSession()
    expect(sessionOf(client)).toBeNull()
  })

  it('数据源返回 null（未登录）时 session 是 ready(null)，**不是 failed**', async () => {
    const client = makeClient(overriding('currentUser', async () => null))
    await client.start()

    const state = client.getSnapshot().session
    expect(state.kind).toBe('ready')
    if (state.kind === 'ready') expect(state.data).toBeNull()
  })

  it('数据源抛错（服务端坏了）时 session 是 failed，**不许显示成「未登录」**', async () => {
    const client = makeClient(
      overriding('currentUser', () => Promise.reject(new Error('模拟服务端 500'))),
    )
    await client.start()

    const state = client.getSnapshot().session
    expect(state.kind).toBe('failed')
    if (state.kind === 'failed') expect(state.error.raw).toContain('模拟服务端 500')
  })
})

describe('查询层：鉴权失败要看得见，且不改变会话', () => {
  /**
   * 这一条原来钉的是「密码太短 → writeErrors 里说得出是哪个字段」。
   * 长度下限按用户要求去掉之后（见上面注册那一组），**没有任何字段会因为长度被拒**，
   * 所以换成一条**真会失败**的鉴权错误：被占用的用户名。
   * 它证明的是同一件事 —— 失败原因逐字进 `writeErrors`、会话不被改动 ——
   * 只是触发它的不再是长度。
   */
  it('注册失败（用户名被占用）→ 返回 false，writeErrors 里带服务端原文', async () => {
    const client = makeClient()
    await client.start()

    expect(await client.register({ username: 'newcomer', password: 'short' })).toBe(true)
    expect(await client.logout()).toBe(true)

    expect(await client.register({ username: 'newcomer', password: 'another-one' })).toBe(false)
    expect(authError(client)).toContain('已经被使用')
    // 会话没有被改动
    expect(sessionOf(client)).toBeNull()
  })

  it('注册用户名被占用 → 返回 false，原因是「已被使用」而不是登录的 401', async () => {
    const client = makeClient()
    await client.start()
    expect(await client.register({ username: 'dave', password: 'password-1' })).toBe(true)
    expect(await client.logout()).toBe(true)

    expect(await client.register({ username: 'dave', password: 'password-1' })).toBe(false)
    expect(authError(client)).toContain('已经被使用')
    expect(sessionOf(client)).toBeNull()
  })

  it('登录密码错 → 返回 false，原因带 401 的文案', async () => {
    const client = makeClient()
    await client.start()
    expect(await client.register({ username: 'erin', password: 'password-1' })).toBe(true)
    expect(await client.logout()).toBe(true)

    expect(await client.login({ username: 'erin', password: 'wrong-password' })).toBe(false)
    expect(authError(client)).toContain('用户名或密码不正确')
    expect(sessionOf(client)).toBeNull()
  })
})

describe('查询层：会话变了就让数据失效（换个人登录不许看到上一个人的数据）', () => {
  it('登出后待办与日程立刻从快照里消失', async () => {
    const client = makeClient()
    await client.start()

    const before = client.getSnapshot().tasks
    expect(before.kind).toBe('ready')
    if (before.kind === 'ready') expect(before.data.length).toBeGreaterThan(0)

    expect(await client.logout()).toBe(true)

    // 内存里的账号数据被丢掉 → 状态回到 loading（不是「拿着旧数据」）
    expect(client.getSnapshot().tasks.kind).toBe('loading')
    const events = client.getSnapshot().events
    expect(events.kind === 'ready' ? events.data.length : 0).toBe(0)
  })

  it('登出本身是成功动作 → **不发任何请求、不留写失败**', async () => {
    const calls: string[] = []
    const base = mockSource()
    let wrapped: DataSource = base
    for (const name of Object.keys(base) as (keyof DataSource)[]) {
      if (name === 'logout') continue
      const original = base[name] as unknown as (...args: unknown[]) => unknown
      if (typeof original !== 'function') continue
      const counted = (...args: unknown[]) => {
        calls.push(String(name))
        return original.apply(base, args)
      }
      wrapped = overriding(name, counted as never, wrapped)
    }

    const client = makeClient(wrapped)
    await client.start()
    calls.length = 0

    expect(await client.logout()).toBe(true)
    // 让后台若真有请求，有机会跑完（否则这条断言会因为「还没来得及发」而假绿）
    await new Promise((resolve) => setTimeout(resolve, 200))

    /**
     * 这一条盯的是真服务端上的行为：登出后若还去刷新，那些请求全是 401，
     * 界面就会在「你已经登出了」之上再挂一屏「加载失败」——
     * 而登出本身**一点错都没有**。所以在数据层就把这件事断掉：登出后不发请求。
     */
    expect(calls).toEqual([])
    expect(client.getSnapshot().writeErrors).toEqual([])
    // 登出后的状态是 loading（还没属于当前会话的数据），**不是 failed**
    expect(client.getSnapshot().tasks.kind).toBe('loading')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// http 客户端：状态码翻译 + 打到哪个端点
// ─────────────────────────────────────────────────────────────────────────────

describe('http 客户端：currentUser 的 401 是「未登录」，其余错误照旧抛', () => {
  const userBody = {
    id: '00000000-0000-4000-8000-000000000001',
    username: 'erin',
    createdAt: '2026-09-14T00:00:00.000Z',
  }
  const unauthorized = { error: { code: 'unauthorized', message: '缺少会话凭据' } }

  it('200 → 返回 user', async () => {
    recorder.queue = [jsonResponse(200, { user: userBody })]
    const source = createHttpApiClient()

    await expect(source.currentUser()).resolves.toEqual(userBody)
    expect(recorder.names).toEqual(['auth.me.$get'])
  })

  it('**401 → null**（不抛错）', async () => {
    recorder.queue = [jsonResponse(401, unauthorized)]
    const source = createHttpApiClient()

    // 关键：`.resolves` 而不是 `.rejects` —— 401 在这里是正常状态
    await expect(source.currentUser()).resolves.toBeNull()
  })

  it('500 → 仍然抛 ApiRequestError（服务端坏了 ≠ 没登录）', async () => {
    recorder.queue = [
      jsonResponse(500, { error: { code: 'internal_error', message: '服务端内部错误' } }),
    ]
    const source = createHttpApiClient()

    const outcome = await outcomeOf(source.currentUser())
    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      expect(outcome.cause).toBeInstanceOf(ApiRequestError)
      expect((outcome.cause as ApiRequestError).status).toBe(500)
    }

    // 再确认一次：它**没有**被当成「未登录」返回 null
    recorder.queue = [
      jsonResponse(503, { error: { code: 'internal_error', message: '服务暂时不可用' } }),
    ]
    await expect(source.currentUser()).rejects.toBeInstanceOf(ApiRequestError)
  })

  it('响应体与契约不符（少了 user）→ 抛 ContractViolationError，不硬读', async () => {
    recorder.queue = [jsonResponse(200, { 这不是: 'me 响应' })]
    const source = createHttpApiClient()

    await expect(source.currentUser()).rejects.toThrowError(/版本过旧|结构不一致/)
  })
})

describe('http 客户端：register / login / logout', () => {
  const expiresAt = '2026-10-14T00:00:00.000Z'
  const userBody = {
    id: '00000000-0000-4000-8000-000000000002',
    username: 'frank',
    createdAt: '2026-09-14T00:00:00.000Z',
  }
  const loginOk: LoginResponse = { user: userBody, expiresAt, token: 'tok-1' }

  it('register 打到 /auth/register，请求体逐字透传', async () => {
    recorder.queue = [jsonResponse(200, loginOk)]
    const source = createHttpApiClient()

    const result = await source.register({ username: 'frank', password: 'password-1' })

    expect(recorder.names).toEqual(['auth.register.$post'])
    expect(recorder.calls[0]?.body).toEqual({ username: 'frank', password: 'password-1' })
    expect(result).toEqual(loginOk)
  })

  it('register 失败（400 用户名被占用）→ 抛 ApiRequestError，文案来自服务端', async () => {
    recorder.queue = [
      jsonResponse(400, {
        error: { code: 'validation_failed', message: '这个用户名已经被使用了' },
      }),
    ]
    const source = createHttpApiClient()

    const outcome = await outcomeOf(source.register({ username: 'frank', password: 'password-1' }))
    expect(outcome.kind).toBe('threw')
    if (outcome.kind === 'threw') {
      const error = outcome.cause as ApiRequestError
      expect(error).toBeInstanceOf(ApiRequestError)
      expect(error.status).toBe(400)
      expect(error.message).toBe('这个用户名已经被使用了')
    }
  })

  it('login 打到 /auth/login，返回 token（Web 只透传，不落盘）', async () => {
    recorder.queue = [jsonResponse(200, { ...loginOk, token: 'tok-2' })]
    const source = createHttpApiClient()

    const result = await source.login({ username: 'frank', password: 'password-1' })

    expect(recorder.names).toEqual(['auth.login.$post'])
    expect(recorder.calls[0]?.body).toEqual({ username: 'frank', password: 'password-1' })
    expect(result.token).toBe('tok-2')
  })

  it('logout 打到 /auth/logout，成功即返回 void', async () => {
    recorder.queue = [jsonResponse(200, { ok: true })]
    const source = createHttpApiClient()

    await expect(source.logout()).resolves.toBeUndefined()
    expect(recorder.names).toEqual(['auth.logout.$post'])
  })

  it('logout 失败（会话已失效）→ 抛错，不假装成功', async () => {
    recorder.queue = [
      jsonResponse(401, { error: { code: 'unauthorized', message: '会话无效或已过期' } }),
    ]
    const source = createHttpApiClient()

    await expect(source.logout()).rejects.toBeInstanceOf(ApiRequestError)
  })

  it('每次调用都把 signal 透传给底层（取消要能真的取消）', async () => {
    recorder.queue = [jsonResponse(200, { user: userBody })]
    const source = createHttpApiClient()
    const controller = new AbortController()
    const options: CallOptions = { signal: controller.signal }

    await source.currentUser(options)

    expect(recorder.calls[0]?.options).toEqual({ init: { signal: controller.signal } })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})
