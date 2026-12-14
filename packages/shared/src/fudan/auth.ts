import { FudanAuthError, FudanFetchError } from './errors.js'
import { encryptPkcs1v15 } from './rsa.js'

/**
 * 复旦新版统一身份认证 + 教务会话（2026-09-18 按真实服务器重写）。
 *
 * ⛔ **旧实现整体作废**：它走的是 `uis.fudan.edu.cn/authserver/login` 的
 * 「表单 POST + `lt` / `execution`」CAS 6 步流程，而**旧版 UIS 已于 2026-07-01
 * 停服**（该地址现在 302 到一张公告页）。旧代码只作参考，一行都没沿用。
 *
 * ## 实测到的流程（均为 2026-09-18 真机验证）
 *
 * | 步 | 请求 | 产出 |
 * |---|---|---|
 * | 1 | `GET /authserver/login?service=<业务系统>` | 301 → `/idp/authCenter/authenticate?service=…` |
 * | 2 | `GET /idp/authCenter/authenticate?service=…` | 302 → `/ac/#/index?lck=…&entityId=…`（登录上下文在 URL 片段里） |
 * | 3 | `POST /idp/authn/queryAuthMethods` `{lck, entityId}` | 登录方式数组，取 `userAndPwd` 那条的 `authChainCode` |
 * | 4 | `POST /idp/authn/verifyCodeIsNeed` | `{result:false}` → 不需要图形验证码 |
 * | 5 | `POST /idp/authn/getJsPublicKey` | 2048 位 RSA 公钥（SPKI base64） |
 * | 6 | （本地） | RSA PKCS#1 v1.5 加密密码 → base64 |
 * | 7 | `POST /idp/authn/authExecute` | `loginToken` |
 * | 8 | `POST /idp/authCenter/authnEngine`（表单） | 302 → 业务系统 + `ticket=ST-…` |
 * | 9 | `GET <业务系统>?ticket=ST-…` | 教务侧会话 cookie |
 *
 * ## 两条不可越过的纪律
 *
 * 1. **出现图形验证码就整轮失败**（决策 D2）。不绕过、不打码、不重试换 IP ——
 *    把「需要人过验证码」如实报出来，由人来决定怎么办。
 * 2. **TLS 校验绝不关闭**。本文件里没有、也不允许出现
 *    `rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0` 这类开关。
 *
 * ⛔ **本文件只允许被服务端 import**（`packages/shared/src/fudan/index.ts` 刻意
 * 不 re-export 它）。客户端要的是 `types.ts` / `time.ts` / `parse/**` 那些纯函数。
 */

/** 统一身份认证（IdP）自己的地址 —— **与业务系统无关**。换学校时只改这里 */
export const FUDAN_IDP = {
  /** CAS 入口。**旧域名 `uis.fudan.edu.cn` 已于 2026-07-01 停服** */
  casLogin: 'https://id.fudan.edu.cn/authserver/login',
  /** 新版统一身份认证的接口基址 */
  idpBase: 'https://id.fudan.edu.cn/idp',
} as const

/**
 * 「这次要换**哪个业务系统**的票据」。
 *
 * 统一身份认证只认一个 `service` 参数 —— 同一套 9 步流程既能换教务的会话，
 * 也能换 eLearning（Canvas）的会话，区别只在这三个地址。
 * 2026-09-18 实测：换成 `ELEARNING_TARGET` 后照样拿到 Canvas 会话。
 */
export interface FudanServiceTarget {
  /** CAS 的 `service` 参数：把这个地址的登录入口交给 IdP */
  serviceUrl: string
  /** 业务系统根地址（用于确认「最终落在谁的域上」） */
  baseUrl: string
  /** 探活地址：认证成功后应当能 200 的地址 */
  probeUrl: string
}

/** 教务系统（`fdjwgl`） */
export const JW_TARGET: FudanServiceTarget = {
  serviceUrl: 'https://fdjwgl.fudan.edu.cn/student/sso/login',
  baseUrl: 'https://fdjwgl.fudan.edu.cn',
  probeUrl: 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table',
}

/**
 * eLearning（Canvas）。它的 CAS 入口是 `/login/cas`，
 * 探活用 `/api/v1/users/self`（未认证会返回 401 的 JSON）。
 */
export const ELEARNING_TARGET: FudanServiceTarget = {
  serviceUrl: 'https://elearning.fudan.edu.cn/login/cas',
  baseUrl: 'https://elearning.fudan.edu.cn',
  probeUrl: 'https://elearning.fudan.edu.cn/api/v1/users/self',
}

export interface FudanSessionOptions {
  username: string
  password: string
  signal?: AbortSignal
  /** 换票据的业务系统。**不传 = 教务**（既有调用方行为不变） */
  target?: FudanServiceTarget
  /** 覆盖 IdP 地址（测试用；生产不传） */
  idp?: Partial<typeof FUDAN_IDP>
  /**
   * 注入 fetch 便于测试与将来换运行环境（RN 的 fetch 与 Node 的实现有差异）。
   *
   * **不传**（`undefined`）→ 用 `globalThis.fetch`；传 `null` → 明确表示「没有 fetch」，
   * 会直接报错（测试用它验证错误分支）。
   */
  fetchImpl?: typeof fetch | null
  /** 每个请求的超时（毫秒）。默认 30 秒 —— 认证走公网，给足时间 */
  timeoutMs?: number
}

/** 一次已认证的会话。**不可序列化复用** —— 复旦的登录态只有 2 小时 */
export interface FudanSession {
  readonly target: FudanServiceTarget
  /** 本次认证已读取的探活正文，可作为同一次抓取的起点。 */
  readonly probeText?: string
  /** 仅当前业务原点的原始响应；30秒默认限时只等响应头，正文由调用方控制停止。 */
  fetchBinary(url: string, signal: AbortSignal): Promise<Response>
  /** 拿一个页面（自动带 cookie；被重定向回登录页会抛 `FudanAuthError`） */
  fetchText(url: string, context: string): Promise<string>
  /** 拿一个 JSON 接口（返回体不是 JSON 即报错，附原文） */
  fetchJson(url: string, context: string): Promise<unknown>
  /**
   * 拿一页 JSON **并给出「下一页」的地址**。
   *
   * 为什么需要它：Canvas 的分页不在响应体里，而在响应头
   * `Link: <…?page=2>; rel="next"`。不跟分页就会在超过一页（100 条）时**静默少数据**。
   * 没有 `Link` 头时 `nextUrl` 为 `null`。
   */
  fetchJsonPage(url: string, context: string): Promise<{ body: unknown; nextUrl: string | null }>
  /** 当前持有的 cookie（调试用；**不要**落库或打日志） */
  cookieHeader(): string
  /** 受控学校写入，不跟随POST重定向、不重试；外域不可使用本能力。 */
  schoolRequest?(url: string, init: RequestInit, signal: AbortSignal): Promise<Response>
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * 完成认证，返回一个可用于抓取的教务会话。
 *
 * @throws {FudanAuthError} 凭据被拒、需要图形验证码/二次认证、票据交换失败、会话没建立
 * @throws {FudanFetchError} 网络失败、超时、非预期的 HTTP 状态
 */
export async function authenticate(options: FudanSessionOptions): Promise<FudanSession> {
  const idp = { ...FUDAN_IDP, ...options.idp }
  const target = options.target ?? JW_TARGET
  const resolved = options.fetchImpl === null ? null : (options.fetchImpl ?? globalThis.fetch)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const jar = new CookieJar()

  if (typeof resolved !== 'function') {
    throw new FudanFetchError(
      '当前运行环境没有 fetch。服务端需要 Node 18+，React Native 需要 RN 0.7x+。',
      { source: 'fudan_course' },
    )
  }
  const fetchImpl: typeof fetch = resolved

  async function request(
    url: string,
    init: RequestInit,
    context: string,
    headersOnly = false,
  ): Promise<Response> {
    const headers = new Headers(init.headers)
    const cookie = jar.header()
    if (cookie.length > 0) headers.set('cookie', cookie)
    if (!headers.has('user-agent')) {
      headers.set(
        'user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
      )
    }

    // 附件可能持续传输很久，取得响应头后撤掉请求计时，仍保留调用方的停止信号。
    const headerTimeout = headersOnly ? new AbortController() : null
    const timer = headerTimeout
      ? setTimeout(
          () => headerTimeout.abort(new DOMException('等待附件响应头超时', 'TimeoutError')),
          timeoutMs,
        )
      : undefined
    const requestSignal = AbortSignal.any([
      headerTimeout?.signal ?? AbortSignal.timeout(timeoutMs),
      ...(options.signal ? [options.signal] : []),
      ...(init.signal ? [init.signal] : []),
    ])
    const requestInit: RequestInit = {
      ...init,
      headers,
      // 手动跟随：每一步都要读 Set-Cookie 与 Location
      redirect: 'manual',
      signal: requestSignal,
    }
    const isGet = init.method === undefined || init.method === 'GET'
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const response = await fetchImpl(url, requestInit)
          jar.absorb(response)
          return response
        } catch (error) {
          // 仅重试尚未建立连接的 GET。三次尝试共用原请求时限和停止信号。
          if (!isGet || attempt === 3 || requestSignal.aborted || !isConnectTimeout(error)) {
            throw error
          }
        }
      }
    } catch (cause) {
      throw new FudanFetchError(
        `${context}：请求失败（${cause instanceof Error ? cause.message : String(cause)}）`,
        { source: 'fudan_course', cause, itemRef: url },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async function retryReadTimeout<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read()
    } catch (error) {
      // 只读接口可以重发一次。调用方主动停止或用尽自己的时限时，直接退出。
      if (
        options.signal?.aborted ||
        !(error instanceof FudanFetchError) ||
        !(error.cause instanceof Error) ||
        error.cause.name !== 'TimeoutError'
      )
        throw error
      return read()
    }
  }

  /** 读响应体文本；5xx 显式报错（**不把错误页当数据**） */
  async function bodyOf(
    response: Response,
    context: string,
    url = response.url,
  ): Promise<string> {
    let text: string
    try {
      text = await response.text()
    } catch (cause) {
      throw new FudanFetchError(
        `${context}：读取响应正文失败（${cause instanceof Error ? cause.message : String(cause)}）`,
        { cause, itemRef: url },
      )
    }
    if (response.status >= 500) {
      throw new FudanFetchError(`${context}：服务端返回 ${response.status}`, {
        status: response.status,
        actual: text.slice(0, 4_000),
        itemRef: response.url,
        source: 'fudan_course',
      })
    }
    return text
  }

  /** 取一个 3xx 的 Location；没有就报错并附上响应体（不猜下一步去哪） */
  async function locationOf(response: Response, context: string): Promise<string> {
    const location = response.headers.get('location')
    if (location !== null && location.length > 0) {
      return new URL(location, response.url || idp.casLogin).toString()
    }
    const text = await bodyOf(response, context)
    throw new FudanAuthError(
      `${context}：预期是一次跳转（3xx + Location），实际是 ${response.status} —— ` +
        `认证入口的结构变了，不猜下一步去哪。`,
      {
        expected: '3xx 且带 Location',
        actual: text.slice(0, 4_000),
        itemRef: response.url,
      },
    )
  }

  async function postIdpJson(body: unknown, path: string, context: string): Promise<unknown> {
    const response = await request(
      `${idp.idpBase}${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json;charset=UTF-8' },
        body: JSON.stringify(body),
      },
      context,
    )
    const text = await bodyOf(response, context)
    try {
      return JSON.parse(text)
    } catch (cause) {
      throw new FudanAuthError(`${context}：返回的不是 JSON`, {
        expected: 'application/json',
        actual: text.slice(0, 4_000),
        itemRef: response.url,
        cause,
      })
    }
  }

  // ── 第 1 步：把 service 交给 CAS 入口 ────────────────────────────────────
  const entry = new URL(idp.casLogin)
  entry.searchParams.set('service', target.serviceUrl)
  const entryResponse = await retryReadTimeout(() =>
    request(entry.toString(), { method: 'GET' }, '认证第 1 步（CAS 入口）'),
  )
  const contextUrl = await locationOf(entryResponse, '认证第 1 步（CAS 入口）')

  // ── 第 2 步：拿这次登录的上下文（lck / entityId）──────────────────────────
  const contextResponse = await request(
    contextUrl,
    { method: 'GET' },
    '认证第 2 步（取登录上下文）',
  )
  const appUrl = await locationOf(contextResponse, '认证第 2 步（取登录上下文）')

  const hashAt = appUrl.indexOf('#')
  const fragment = hashAt < 0 ? '' : appUrl.slice(hashAt + 1)
  const queryAt = fragment.indexOf('?')
  const contextParams = new URLSearchParams(queryAt < 0 ? '' : fragment.slice(queryAt + 1))
  const lck = contextParams.get('lck')
  const entityId = contextParams.get('entityId')

  if (lck === null || entityId === null) {
    throw new FudanAuthError(
      '认证入口没有给出登录上下文（URL 片段里缺 `lck` / `entityId`）—— ' +
        '统一身份认证的结构变了，需要重新看一眼真实页面，不靠猜字段名继续。',
      { expected: '#/index?lck=…&entityId=…', actual: appUrl.slice(0, 500) },
    )
  }

  // ── 第 3 步：问有哪些登录方式，取账号密码那条链 ─────────────────────────
  const methods = await postIdpJson(
    { lck, entityId },
    '/authn/queryAuthMethods',
    '认证第 3 步（查询登录方式）',
  )
  const methodList = asArray(asField(methods, 'data'), 'queryAuthMethods.data')
  const passwordModule = methodList
    .map((item) => (isRecord(item) ? item : {}))
    .find((item) => item['moduleCode'] === 'userAndPwd')

  const authChainCode = passwordModule?.['authChainCode']
  if (typeof authChainCode !== 'string' || authChainCode.length === 0) {
    const available = methodList
      .map((item) => (isRecord(item) ? String(item['moduleCode']) : '?'))
      .join('、')
    throw new FudanAuthError(
      `统一身份认证没有提供「账号密码」登录方式（它给的是：${available || '（空）'}）。` +
        `本实现只做账号密码，不做扫码登录。`,
      {
        expected: '含 moduleCode=userAndPwd 的登录方式',
        actual: JSON.stringify(methods).slice(0, 1_000),
      },
    )
  }

  // ── 第 4 步：这次登录要不要图形验证码（决策 D2：要就整轮失败）────────────
  const codeCheck = await postIdpJson(
    {
      lang: null,
      loginName: options.username,
      chainCode: authChainCode,
      authModuleCode: 'userAndPwd',
    },
    '/authn/verifyCodeIsNeed',
    '认证第 4 步（检查是否需要验证码）',
  )
  const needsCode = isRecord(codeCheck) ? codeCheck['result'] : undefined
  if (typeof needsCode !== 'boolean') {
    throw new FudanAuthError(
      '认证服务器没有明确回答「要不要图形验证码」（缺 `result` 布尔值）—— ' +
        '拿不准就先停下，不带着不确定性往下走。',
      { expected: '{result: boolean}', actual: JSON.stringify(codeCheck).slice(0, 1_000) },
    )
  }
  if (needsCode) {
    throw new FudanAuthError(
      '这次登录需要**图形验证码** —— 自动抓取无法完成（本项目不打码、不绕过，见决策 D2）。' +
        '可能是学校对这个账号启用了验证码策略。请先确认账号状态，或由人登录一次后再说。',
      {
        expected: '不需要图形验证码',
        actual: JSON.stringify(codeCheck).slice(0, 1_000),
        itemRef: options.username,
      },
    )
  }

  // ── 第 5、6 步：取公钥并加密密码 ─────────────────────────────────────────
  const keyResponse = await postIdpJson({}, '/authn/getJsPublicKey', '认证第 5 步（取 RSA 公钥）')
  const publicKey = asField(keyResponse, 'data')
  if (typeof publicKey !== 'string' || publicKey.length === 0) {
    throw new FudanAuthError('认证服务器没有返回 RSA 公钥', {
      expected: '{data: base64 公钥}',
      actual: JSON.stringify(keyResponse).slice(0, 1_000),
    })
  }
  const encryptedPassword = encryptPkcs1v15(publicKey, options.password)

  // ── 第 7 步：提交凭据 ────────────────────────────────────────────────────
  const executed = await postIdpJson(
    {
      authModuleCode: 'userAndPwd',
      authChainCode,
      entityId,
      requestType: 'chain_type',
      lck,
      authPara: {
        loginName: options.username,
        password: encryptedPassword,
        verifyCode: '',
      },
    },
    '/authn/authExecute',
    '认证第 7 步（提交凭据）',
  )
  const executedRecord = isRecord(executed) ? executed : {}
  const loginToken = executedRecord['loginToken']

  if (typeof loginToken !== 'string' || loginToken.length === 0) {
    const message = typeof executedRecord['message'] === 'string' ? executedRecord['message'] : null
    const second = executedRecord['second']

    if (second !== null && second !== undefined) {
      throw new FudanAuthError(
        `统一身份认证要求**二次认证**（短信/邮箱等），自动抓取无法完成。服务端原话：${message ?? '（无说明）'}`,
        {
          expected: '一次认证即得到 loginToken',
          actual: JSON.stringify(executed).slice(0, 1_000),
          itemRef: options.username,
        },
      )
    }

    throw new FudanAuthError(`统一身份认证拒绝了这个凭据：${message ?? '（没有给出原因）'}`, {
      expected: '含 loginToken 的成功响应',
      actual: JSON.stringify(executed).slice(0, 1_000),
      itemRef: options.username,
    })
  }

  // ── 第 8 步：用 loginToken 换票据（前端是「自动提交表单」，这里等价地 POST）──
  const engineResponse = await request(
    `${idp.idpBase}/authCenter/authnEngine?locale=zh-CN`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ loginToken }).toString(),
    },
    '认证第 8 步（换取登录票据）',
  )

  let serviceUrl = engineResponse.headers.get('location')
  if (serviceUrl === null || serviceUrl.length === 0) {
    const text = await bodyOf(engineResponse, '认证第 8 步（换取登录票据）')
    // 有些实现返回的是「带跳转的 HTML」而不是 3xx —— 从正文里找那一条带 ticket 的地址
    const found = /https?:\/\/[^\s"'<>]*ticket=ST-[^\s"'<>]*/.exec(text)?.[0]
    if (found === undefined) {
      throw new FudanAuthError(
        `认证第 8 步既没有 3xx 跳转，正文里也找不到带 ticket 的地址（HTTP ${engineResponse.status}）—— ` +
          `不猜票据在哪，把原文交出来。`,
        { expected: '302 + Location 或含 ticket 的跳转地址', actual: text.slice(0, 4_000) },
      )
    }
    serviceUrl = found
  }
  const ticketUrl = new URL(serviceUrl, `${idp.idpBase}/`).toString()

  // ── 第 9 步：带票据换教务会话，并探一次真实页面 ─────────────────────────
  await followRedirects(ticketUrl, 6, '认证第 9 步（换取教务会话）')
  const probe = await followRedirects(target.probeUrl, 6, '认证第 9 步（验证会话）')
  assertOnJwHost(probe.url, '认证第 9 步（验证会话）')

  if (jar.size() === 0) {
    throw new FudanAuthError('整个认证过程一个 cookie 都没拿到 —— 会话没有真正建立', {
      expected: '至少一个教务侧 cookie',
      actual: `最终地址 ${probe.url}`,
    })
  }

  /** 一路跟随跳转（带 cookie），返回最终响应；跳太多步即报错 */
  async function followRedirects(
    startUrl: string,
    maxHops: number,
    context: string,
  ): Promise<{ url: string; text: string }> {
    let url = startUrl
    for (let hop = 0; hop <= maxHops; hop += 1) {
      const response = await request(url, { method: 'GET' }, context)
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location !== null) {
        url = new URL(location, url).toString()
        continue
      }
      const text = await bodyOf(response, context)
      return { url, text }
    }
    throw new FudanFetchError(`${context}：跳转超过 ${maxHops} 步还没到终点`, {
      itemRef: startUrl,
      source: 'fudan_course',
    })
  }

  /** 终点必须落在教务域上；落在认证域说明票据没换成功 */
  function assertOnJwHost(finalUrl: string, context: string): void {
    const host = safeHost(finalUrl)
    const expectedHost = safeHost(target.baseUrl)
    if (host === null || host !== expectedHost) {
      throw new FudanAuthError(
        `${context}：走完一圈没有落到教务系统（最终停在 ${finalUrl.slice(0, 200)}）—— ` +
          `票据多半没被接受。`,
        { expected: `最终地址在 ${target.baseUrl} 上`, actual: finalUrl.slice(0, 500) },
      )
    }
  }

  /**
   * 拿一个数据页面。
   *
   * ⚠️ **3xx 一律当登录态过期**：教务的数据接口不会正常跳转，
   * 跳了就是被踢回认证流程。宁可报「会话失效」，也不把登录页当成数据页解析 ——
   * 旧项目正是在这一步把 logon 跳转页当普通页面解析，于是「0 门课」被当成
   * 「这学期没课」。
   */
  async function readPage(
    url: string,
    context: string,
  ): Promise<{ text: string; nextUrl: string | null }> {
    const response = await request(url, { method: 'GET' }, context)

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location') ?? ''
      throw new FudanAuthError(
        `${context}：被重定向了（${response.status} → ${location.slice(0, 120)}）—— ` +
          `多半是登录态过期。不带着过期会话继续抓。`,
        { expected: '200 且是数据页', actual: location, itemRef: url },
      )
    }
    if (response.status === 404) {
      throw new FudanFetchError(`${context}：接口返回 404（地址可能变了）`, {
        status: 404,
        itemRef: url,
        source: 'fudan_course',
      })
    }

    const text = await bodyOf(response, context, url)
    if (response.status !== 200) {
      throw new FudanFetchError(`${context}：接口返回 ${response.status}`, {
        status: response.status,
        actual: text.slice(0, 4_000),
        itemRef: url,
        source: 'fudan_course',
      })
    }
    return { text, nextUrl: parseNextLink(response.headers.get('link'), url) }
  }

  function fetchPage(url: string, context: string) {
    return retryReadTimeout(() => readPage(url, context))
  }

  async function fetchText(url: string, context: string): Promise<string> {
    return (await fetchPage(url, context)).text
  }

  async function fetchJson(url: string, context: string): Promise<unknown> {
    return parseJsonOrThrow(await fetchText(url, context), url, context)
  }

  async function fetchJsonPage(
    url: string,
    context: string,
  ): Promise<{ body: unknown; nextUrl: string | null }> {
    const page = await fetchPage(url, context)
    return { body: parseJsonOrThrow(page.text, url, context), nextUrl: page.nextUrl }
  }

  return {
    schoolRequest: async (url, init, signal) => {
      const address = new URL(url)
      const origin = new URL(target.baseUrl).origin
      if (target.baseUrl !== ELEARNING_TARGET.baseUrl || address.origin !== origin ||
          address.username || address.password ||
          !(/^\/api\/v1\/courses\/\d+\/assignments\/\d+\/submissions(?:\/\d+\/files|\/self\/files)?$/.test(address.pathname) ||
            /^\/files_api(?:\/|$)/.test(address.pathname)))
        throw new FudanFetchError('学校写入目标不属于受控提交接口', { itemRef: address.origin + address.pathname })
      if (init.method !== 'POST')
        throw new FudanFetchError('学校写入仅接受明确的POST，不自动改写请求', {})
      const cookie = jar.header().split(';').map(value => value.trim()).find(value => value.startsWith('_csrf_token='))
      if (!cookie) throw new FudanAuthError('学校会话缺少CSRF值，未发送写入请求', {})
      const headers = new Headers(init.headers)
      headers.set('x-csrf-token', decodeURIComponent(cookie.slice('_csrf_token='.length)))
      headers.set('origin', origin)
      return request(url, { ...init, headers, signal }, '学校受控提交', true)
    },
    target,
    probeText: probe.text,
    fetchBinary: (url, signal) => {
      if (new URL(url).origin !== new URL(target.baseUrl).origin)
        throw new FudanFetchError('文件请求不属于当前业务原点', { source: 'fudan_elearning' })
      return request(url, { signal }, '下载业务附件', true)
    },
    fetchText,
    fetchJson,
    fetchJsonPage,
    cookieHeader: (): string => jar.header(),
  }
}

/** 把 JSON 文本解析出来；不是 JSON 就报错（多半是会话失效回了个登录页） */
function parseJsonOrThrow(text: string, url: string, context: string): unknown {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new FudanFetchError(
      `${context}：返回的不是 JSON —— 多半是会话失效（服务端回了登录页或错误页）`,
      { actual: text.slice(0, 4_000), itemRef: url, source: 'fudan_course', cause },
    )
  }
}

/**
 * 从 `Link` 响应头里取 `rel="next"` 的地址（Canvas 的分页就在这里）。
 *
 * 形如：`<https://…/assignments?page=2&per_page=100>; rel="next", <…>; rel="last"`
 * 没有 next 就返回 `null`（**不猜**还有没有下一页）。
 */
function parseNextLink(header: string | null, base: string): string | null {
  if (header === null || header.length === 0) return null
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i.exec(part.trim())
    if (match?.[1] !== undefined) return new URL(match[1], base).toString()
  }
  return null
}

/**
 * 极简 cookie jar：只记「名=值」，每次请求全量回带。
 *
 * 不处理 `Domain` / `Path` / `Expires` —— 认证与教务都在复旦自己的域下，
 * 且一次抓取是连续的几步，不存在跨站泄漏面。**这一步是刻意简化的**，
 * 如果将来发现需要按 path 区分再补。
 */
class CookieJar {
  private readonly cookies = new Map<string, string>()

  absorb(response: Response): void {
    const getSetCookie = (response.headers as { getSetCookie?: () => string[] }).getSetCookie
    const raw = typeof getSetCookie === 'function' ? getSetCookie.call(response.headers) : []
    const fallback = response.headers.get('set-cookie')
    const list = raw.length > 0 ? raw : fallback === null ? [] : [fallback]

    for (const line of list) {
      const first = line.split(';')[0] ?? ''
      const eq = first.indexOf('=')
      if (eq <= 0) continue
      const name = first.slice(0, eq).trim()
      const value = first.slice(eq + 1).trim()
      if (name.length === 0) continue
      if (value.length === 0) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  size(): number {
    return this.cookies.size
  }
}

function isConnectTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    isRecord(error.cause) &&
    error.cause['code'] === 'UND_ERR_CONNECT_TIMEOUT'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new FudanAuthError(`认证响应里的 \`${context}\` 不是数组`, {
      expected: '数组',
      actual: JSON.stringify(value)?.slice(0, 1_000) ?? '（缺字段）',
    })
  }
  return value
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host
  } catch {
    return null
  }
}
