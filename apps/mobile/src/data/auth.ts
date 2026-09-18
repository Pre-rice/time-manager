/**
 * **鉴权数据层** —— 移动端唯一的注册 / 登录 / 登出 / 当前用户入口。
 *
 * ## 它管什么、不管什么
 *
 * 管：打哪个端点、请求体怎么校验、token 往哪存、**哪些失败算「没登录」**。
 * 不管：界面。登录页正在等用户挑方案（`AGENTS.md` 二·六 —— 用户点头之前
 * 一行界面代码都不许动），所以本文件**没有任何 UI 依赖**，界面层将来原样调用即可。
 *
 * ## 凭据怎么带
 *
 * 移动端走 **`Authorization: Bearer <token>`**，不是 Cookie
 * （三端两种方式已定案，见 `ARCHITECTURE.md` 客户端节）。
 * token 只存 `expo-secure-store`，见 `session-store.ts` ——
 * 本文件**没有任何地方**把它写进 AsyncStorage / localStorage 之类可读位置。
 *
 * ## 端点形状由契约固定
 *
 * 请求/响应类型一律从 `@tm/shared/contracts` 取，这里**不手写第二份**。
 * `registerRequestSchema` / `loginRequestSchema` / `loginResponseSchema` /
 * `registerResponseSchema` / `meResponseSchema` / `logoutResponseSchema` 是唯一事实源。
 *
 * ## ⚠️ 注册与登录是**两个明确的动作**（2026-09-14 用户定案）
 *
 * 曾经合并成一个 `enter` 入口，**同日被用户否决**，理由是他的原话：
 * 「登录注册还是要分开，**避免输错用户名**」——
 * 合并之后用户名打错一个字母不会报错，而是**默默建了一个新账号**，
 * 用户看到空列表会以为「我的数据没了」。
 *
 * 所以契约里的 `enterRequestSchema` / `enterResponseSchema` / `POST /auth/enter`
 * **都已删除**，本文件也随之删掉了 `enter`。这不只是改个名字：
 * 它去掉了「服务端替你决定『是登录还是建号』」这条路径本身。
 * 界面上必须有**两个按钮**（登录 / 注册），各打各的端点。
 *
 * ## 为什么这里自带一条 `fetch` 路径，而不是用 `client()`
 *
 * `hooks.ts` 的领域查询走 `client()`（`src/api.ts` 里那个共享的 Hono 客户端实例），
 * 它**不带** `Authorization` 头。给整个数据层统一注入 Bearer 要动 `src/api.ts`
 * 的客户端构造，而那是四条并行线共用的文件 —— 属于另一件事，不在本次范围。
 * 所以本文件自带一条最小的请求路径，**只服务鉴权这几个端点**，
 * 不改动 `hooks.ts` / `api.ts` 的任何行为。
 */
import {
  loginRequestSchema,
  loginResponseSchema,
  logoutResponseSchema,
  meResponseSchema,
  registerRequestSchema,
  registerResponseSchema,
  type CurrentUser,
  type LoginRequest,
  type LoginResponse,
  type RegisterRequest,
  type RegisterResponse,
} from '@tm/shared/contracts'
import { resolveApiBase } from '../api.js'
import { ApiCallError, callApi, type ApiResponseLike } from './api-client.js'
import {
  secureStoreTokenStore,
  type SessionTokenReadResult,
  type SessionTokenStore,
} from './session-store.js'

/**
 * 「补一个 `/` 再解析」的小工具。
 *
 * `new URL('api/v1/auth/me', 'http://host/api')` 会得到 `http://host/api/v1/auth/me`
 * 吗？不会 —— 基地址最后一段 `api` 会被当成**文件**而不是目录，结果是
 * `http://host/api/v1/auth/me` 碰巧对，但 `new URL('/api/v1/...')` 这种
 * 协议相对写法会把主机名整个吃掉。所以这里显式把基地址规整成「以 `/` 结尾」，
 * 不去赌。
 */
function endpoint(baseUrl: string, path: string): string {
  return new URL(path.replace(/^\/+/, ''), `${baseUrl.replace(/\/+$/, '')}/`).toString()
}

/**
 * 一个请求体 / 一个方法，最小的请求描述。
 *
 * 比传整个 `RequestInit` 窄，是因为移动端这四个端点只需要这两样；
 * 留一个能塞任意 `init` 的口子，等于允许以后在这里悄悄加 Cookie 之类
 * 与服务端契约相悖的东西。
 */
export interface AuthRequestInit {
  method: 'POST' | 'GET'
  /** **不传**表示无请求体（GET / logout 就是这种） */
  body?: unknown
}

/**
 * 鉴权数据层的**注入点**。
 *
 * 单测跑在纯 node 里：`expo-secure-store` 在那里跑不了（原生模块不存在），
 * 网络也不该真打。所以「token 存哪里」「请求怎么发」两件事都由调用方注入 ——
 * 生产用 `createAuthPort()`，测试用 `auth.test.ts` 里的内存实现。
 */
export interface AuthPort {
  /** 读当前 token；**未登录返回 `null`** */
  readToken(): string | null
  /** 保存 token。存不下**必须抛**（不静默换载体，见 `session-store.ts`） */
  saveToken(token: string): Promise<void>
  /** 删除 token。删不掉**必须抛** */
  clearToken(): Promise<void>
  /** 再读一次安全存储的状态（区分「没有安全区」与「没登录」，见 `currentUser`） */
  readTokenState(): Promise<SessionTokenReadResult>
  /** 发一个带 Bearer 的请求 */
  send(path: string, init: AuthRequestInit): Promise<ApiResponseLike>
}

/** 鉴权数据层的四个操作 */
export interface AuthOps {
  /**
   * **注册**：建新账号，**成功后即是已登录**。
   *
   * 服务端在这一步就签发会话并在响应体里给 `token`（`registerResponseSchema`），
   * 所以成功后本函数**把 token 存进安全存储** —— 与 `login` 的处理完全一样
   * （契约里 `registerResponseSchema` 就是 `loginResponseSchema` 的别名）。
   *
   * 请求体按 `registerRequestSchema` 校验。**长度下限已被彻底去掉**
   * （2026-09-14 用户定案：「这种限制要彻彻底底地去掉」）——
   * 现在只有两条约束，别把它们混成一件事：
   *
   *   - **不能为空**（`min(1)`）：空用户名不是一个账号。没有它，界面上点一下
   *     就能建出一个用户名为空的账号，而它既登不进去（登录页要求非空）、
   *     又占着唯一索引，是一条死记录；
   *   - **长度上限**（64 / 256，防滥用）：不是密码策略，是防止请求体里塞一个大字符串。
   *
   * **中间没有任何下限** —— 1 位用户名、1 位密码都收。所以这里**不要**
   * 按「密码至少 8 位」那套习惯往回加校验。
   *
   * ⚠️ **用户名已被占用时服务端返回 400**（`validation_failed`，message
   * 「这个用户名已经被使用了」；唯一索引兜住并发，也是同一个 400）。
   * 这里**不静默顶替、也不偷偷转去登录** —— 注册失败就是注册失败，
   * 界面据此原样提示，用户自己决定是换名字还是去登录。
   */
  register(input: RegisterRequest): Promise<RegisterResponse>
  /** **登录**：只登录、**绝不建号**（打错用户名就该得到 401，而不是一个新账号） */
  login(input: LoginRequest): Promise<LoginResponse>
  /**
   * 登出。**先请服务端删会话行，再清本地 token**；服务端失败**也要清**。
   * 顺序与理由见函数实现处的注释。
   */
  logout(): Promise<void>
  /** 当前用户。**未登录返回 `null`，不抛错**；**401 也翻译成 `null`** */
  currentUser(): Promise<CurrentUser | null>
}

/** 构造鉴权数据层的四个操作。**所有生产用法都走这一条** */
export function createAuthOps(port: AuthPort): AuthOps {
  async function storeToken(token: string): Promise<void> {
    // 先落安全存储再算成功：存不下就整体失败，而不是「内存里有一份、重启就没」
    await port.saveToken(token)
  }

  return {
    async register(input: RegisterRequest): Promise<RegisterResponse> {
      // 客户端先按契约校验：只挡「空」，长度没有下限也没有 3 位/8 位门槛
      const body = registerRequestSchema.parse(input)
      const response = await callApi(registerResponseSchema, () =>
        port.send('/api/v1/auth/register', { method: 'POST', body }),
      )
      // 注册端点本身就签发会话，所以这里与 login 同一处理：**存下 token 即已登录**
      await storeToken(response.token)
      return response
    },

    async login(input: LoginRequest): Promise<LoginResponse> {
      const body = loginRequestSchema.parse(input)
      const response = await callApi(loginResponseSchema, () =>
        port.send('/api/v1/auth/login', { method: 'POST', body }),
      )
      await storeToken(response.token)
      return response
    },

    async logout(): Promise<void> {
      /**
       * ## 顺序：**先服务端、后本地**；且服务端失败**也要清本地**
       *
       * 这是本次改动里最需要交代清楚的一个判断，三种做法各自的后果：
       *
       * | 做法 | 后果 |
       * |---|---|
       * | 只清本地 | 服务端那行会话**一直有效**。用过的 token 若已被抄走，登出等于没登 —— 安全上不可接受 |
       * | 先清本地，再请服务端 | 本地清掉之后就无法再带凭据去删服务端会话（token 是唯一的凭据）→ 那行会话**永远留在库里** |
       * | **先服务端，再清本地**（本实现） | 正常路径下两边都干净；服务端失败时最坏留下**一行迟早会过期的**会话记录 |
       * | 先服务端，**失败就不清本地** | 用户点了登出、界面也切回登录页，**但 token 还在安全区** —— 下次启动会「莫名其妙又登录上了」。这是最坏的一种：它让用户以为凭据已经没了 |
       *
       * 所以采用「**先服务端、后本地，且本地清除无条件执行**」。
       * 服务端的失败**照旧往上抛**（不吞），由界面如实告诉用户
       * 「已从本机退出，但服务端登出请求失败了」。
       *
       * 残留会话的风险有多大：`sessions` 行有到期时刻（服务端签发时写死），
       * token 在库里只存哈希（`token_hash`），且登出只删**当前这一个** token 的行。
       * 真要在意，重新登录后可以再登出一次。相比之下，
       * 「本机留着一个活凭据」的风险更大、也更难被发现，故本实现把天平压向这一边。
       */
      let serverError: unknown = null
      try {
        await callApi(logoutResponseSchema, () =>
          port.send('/api/v1/auth/logout', { method: 'POST' }),
        )
      } catch (cause) {
        serverError = cause
      }

      try {
        await port.clearToken()
      } catch (clearError) {
        /**
         * 两个都失败时**抛服务端的那个**，把本地清除的失败**压掉**。
         *
         * 这是一个如实的取舍，不是「顺手」：服务端未登出是用户能理解、
         * 也能重试的事（再点一次登出）；而「本地安全区删不掉」是环境问题
         * （见 `session-store.ts` 的不可用情形），报上去会把用户的注意力
         * 引到一个他处理不了的方向。
         *
         * ⚠️ 代价要说清楚：`clearError` 在这一条路径上**确实丢了**
         * （没有挂在 `cause` 上，因为下面 `throw` 的是服务端那个错误对象本身，
         * 而它可能是 `ApiCallError` —— 往里塞 `cause` 会改掉它的形状）。
         * 若日后要保留它，正确做法是包一层 AggregateError，而不是在这里改语义。
         */
        if (serverError === null) throw clearError
      }

      if (serverError !== null) throw serverError
    },

    async currentUser(): Promise<CurrentUser | null> {
      const stored = await port.readTokenState()
      if (stored.kind === 'unavailable') {
        /**
         * 安全存储不可用（Web 目标、部分模拟器）。
         *
         * **返回 `null` 是正确行为，不是兜底**：没有安全区 ⇒ 本机不可能持有会话
         * ⇒ 「当前没有登录用户」是一句**真话**。这里不会去别处找 token
         * （那才是兜底），也不会抛错 —— 把环境受限说成异常，会让调用方
         * 分不清「该显示登录页」还是「该显示错误页」。
         */
        return null
      }
      if (stored.token === null) return null

      try {
        const response = await callApi(meResponseSchema, () =>
          port.send('/api/v1/auth/me', { method: 'GET' }),
        )
        return response.user
      } catch (cause) {
        /**
         * **401 → `null`。**
         *
         * 「没登录」是一个**正常状态，不是异常**：token 过期、被别处登出、
         * 服务端重建过会话表……都会走到这里，而界面对这几种情况的正确反应
         * 完全一样 —— 显示登录界面。若这里抛错，调用方就得去 catch 并
         * 检查 `status === 401`，而**漏掉一处就会把一个正常的未登录态
         * 显示成错误页面**。
         *
         * 其余状态码照旧抛：500 / 网络失败**不能**当成「没登录」——
         * 那会把一次服务端故障翻译成「请重新登录」，用户重新登录后仍然 500，
         * 而真正的故障被藏起来了。
         */
        if (cause instanceof ApiCallError && cause.status === 401) return null
        throw cause
      }
    },
  }
}

/**
 * 生产实现的 port：token 存 `expo-secure-store`，请求走 `fetch` + Bearer 头。
 *
 * `readToken()` 是**同步**的，而安全存储是异步的 —— 两者靠一个内存缓存弥合。
 * 该缓存**只由本 port 的写路径与 `readTokenState()` 维护**，没有任何后台刷新，
 * 所以不会出现「缓存与安全区不一致」的情况。缓存尚未填充时返回 `null`
 * （＝这次请求不带凭据），**不假装读过**。
 */
export function createAuthPort(options?: {
  store?: SessionTokenStore
  /** 基地址（`…/api`）。缺省读 `EXPO_PUBLIC_API_URL`，缺失时**抛错**（见 `src/api.ts`） */
  baseUrl?: () => string
}): AuthPort {
  const store = options?.store ?? secureStoreTokenStore
  const baseUrl = options?.baseUrl ?? resolveApiBase
  let cached: string | null = null

  return {
    readToken: () => cached,

    async saveToken(token: string): Promise<void> {
      await store.save(token)
      cached = token
    },

    async clearToken(): Promise<void> {
      await store.clear()
      cached = null
    },

    async readTokenState(): Promise<SessionTokenReadResult> {
      const result = await store.read()
      /**
       * 只有**读成功**才更新缓存。
       *
       * `unavailable` 时保持原值不动，刻意不写任何东西：那表示「这次没读到」，
       * 既不能推断成「有 token」（缓存里原来那个可能早已在别处失效），
       * 也不能推断成「没有 token」（我们并不知道）。让缓存停在原处，
       * 语义上最保守 —— 调用方拿到的 `unavailable` 已经把实情说清了。
       */
      if (result.kind === 'ok') cached = result.token
      return result
    },

    async send(path: string, init: AuthRequestInit): Promise<ApiResponseLike> {
      const headers: Record<string, string> = {}
      if (cached !== null) headers.authorization = `Bearer ${cached}`

      let payload: string | undefined
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json'
        payload = JSON.stringify(init.body)
      }

      return await fetch(endpoint(baseUrl(), path), {
        method: init.method,
        headers,
        /**
         * `credentials: 'omit'` 是刻意的：移动端不用 Cookie，凭据走 Bearer。
         * 这是与 Web 端的**契约差异**，不是遗漏 —— 见 `src/api.ts` 的同一条说明。
         */
        credentials: 'omit',
        // 不带 body 时不传 `body` 键：GET 带一个 `undefined` body 在部分实现上会被判为非法
        ...(payload === undefined ? {} : { body: payload }),
      })
    },
  }
}

/** 鉴权操作 —— 数据层对外的名字。生产用法直接调这四个 */
export const auth: AuthOps = createAuthOps(createAuthPort())
