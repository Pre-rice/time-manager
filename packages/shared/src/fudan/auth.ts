import { FudanAuthError, FudanFetchError } from './errors.js'
import { assertNotLogonPage, detectLogonPage } from './parse/logon.js'

/**
 * 复旦 CAS 认证 —— **继承旧项目的 6 步流程**（`fudan_service.py:146-339`）。
 *
 * 为什么这一块要继承而不是重写：它是**流程知识**，与语言和框架无关，
 * 且旧项目里已被反复验证过「这样能登进去」。抓取模块的其余部分
 * （HTML 解析、RRULE 生成、去重）才是那 45% 死代码所在，全部重写。
 *
 * ⚠️ **本文件尚未对真实服务器验证过。** 真实凭据与真实响应到位后要做的第一件事
 * 就是跑一遍完整流程，把每一步的真实响应形态记下来
 * （风险评估见 `docs/PROGRESS.md`「仍未验证的风险」）。
 *
 * ⚠️ **TLS 校验绝不关闭。** 本文件里没有、也不允许出现
 * `rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0` 这类逃生开关。
 * 抓的是自己的课表，不是在做中间人调试 —— 关掉校验等于把凭据交给任何人。
 */

/** CAS 端点。换学校/换域名时只改这里 */
export const FUDAN_ENDPOINTS = {
  /** 统一身份认证登录页 */
  authLogin: 'https://uis.fudan.edu.cn/authserver/login',
  /** 教务服务的 SSO 入口（要带 service 参数） */
  jwService: 'https://jwfw.fudan.edu.cn/student/sso/login',
  /** 课表页（内含 `var semesters`） */
  courseTable: 'https://jwfw.fudan.edu.cn/student/course-table',
  /** 课表数据接口 */
  printData: 'https://jwfw.fudan.edu.cn/student/for-std/course-table/print-data',
  /** 考试安排页 */
  examArrange: 'https://jwfw.fudan.edu.cn/student/exam-arrange',
} as const

export interface FudanAuthOptions {
  username: string
  password: string
  /**
   * 注入 fetch 便于测试与将来换运行环境（RN 的 fetch 与 Node 的实现有差异）。
   *
   * **不传**（`undefined`）→ 用 `globalThis.fetch`；
   * **显式传 `null`** → 视为「本环境没有 fetch」，直接抛 `FudanFetchError`。
   *
   * 之所以要区分这两种，是因为 `undefined ?? globalThis.fetch` 会静默兜底 ——
   * 想测「环境没 fetch」这件事时根本测不到。
   */
  fetchImpl?: typeof fetch | null
  /** 单次请求超时（毫秒） */
  timeoutMs?: number
}

export interface FudanSessionOptions extends FudanAuthOptions {
  /** 抓取页面的基础地址，测试里可替换 */
  endpoints?: Partial<typeof FUDAN_ENDPOINTS>
}

/** 一次已认证的会话。**不可序列化复用** —— 复旦的会话每天过期，每次抓取都要完整认证 */
export interface FudanSession {
  /** 当前有效端点 */
  readonly endpoints: typeof FUDAN_ENDPOINTS
  /** 拿一个页面（自动带上 cookie、自动识别登录页） */
  fetchText(url: string, context: string): Promise<string>
  /** 当前持有的 cookie（调试用；**不要**落库或打日志） */
  cookieHeader(): string
}

/**
 * 极简 cookie jar。
 *
 * 为什么自己写而不引 `tough-cookie`：只需要「记住 `Set-Cookie` 的键值、
 * 每次请求带上」这两件事，而多一个依赖就多一处三端兼容问题
 * （这个模块服务端跑，但 `packages/shared` 的依赖会进客户端 bundle 的解析图）。
 *
 * 不处理 `Domain` / `Path` / `Expires`：复旦的 CAS 与教务在同一批域下，
 * 全量回带是安全的（也不会有跨站泄漏，因为只发给这几个固定主机）。
 * **真实联调时要核对这一点** —— 若发现需要按 path 区分，那时再补。
 */
class CookieJar {
  private readonly cookies = new Map<string, string>()

  absorb(response: Response): void {
    // Node 的 `Headers.getSetCookie()` 能拿到多个 Set-Cookie；
    // 老实现只有 `get('set-cookie')` 且会合并成一行。
    const getSetCookie = (response.headers as { getSetCookie?: () => string[] }).getSetCookie
    const raw =
      typeof getSetCookie === 'function' ? getSetCookie.call(response.headers) : []

    const fallback = response.headers.get('set-cookie')
    const list = raw.length > 0 ? raw : fallback === null ? [] : [fallback]

    for (const line of list) {
      for (const part of splitSetCookie(line)) {
        const eq = part.indexOf('=')
        if (eq <= 0) continue
        const name = part.slice(0, eq).trim()
        const value = part.slice(eq + 1).trim()
        if (name.length === 0) continue
        if (value.length === 0) {
          this.cookies.delete(name)
        } else {
          this.cookies.set(name, value)
        }
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  /** 供调用方判断「登录后到底拿到了 cookie 没有」 */
  size(): number {
    return this.cookies.size
  }
}

/**
 * 一行 `Set-Cookie` 可能包含多个 cookie（用逗号分隔），
 * 但 `Expires=Wed, 21 Oct 2026 07:28:00 GMT` 里的逗号不是分隔符。
 * 这里按「逗号后跟 `name=` 形态」来切。
 */
function splitSetCookie(line: string): string[] {
  const parts: string[] = []
  let current = ''
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === ',') {
      const rest = line.slice(i + 1)
      if (/^\s*[A-Za-z0-9_!#$%&'*+.^`|~-]+\s*=/.test(rest)) {
        parts.push(current)
        current = ''
        continue
      }
    }
    current += char
  }
  if (current.length > 0) parts.push(current)
  return parts.map((p) => p.trim()).filter((p) => p.length > 0)
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * 完成 CAS 6 步认证，返回一个可用于抓取的会话。
 *
 * 6 步（继承自 `fudan_service.py:146-339`）：
 *   1. `GET` CAS 登录页，取 `Set-Cookie`（`JSESSIONID`）与表单里的 `lt` / `execution`
 *   2. `GET` 教务 SSO 入口，让 CAS 带上 `service` 参数重定向回登录页
 *   3. `POST` 用户名 / 密码 / `lt` / `execution` / `_eventId=submit`
 *   4. 跟随重定向拿 `ticket`（出现 `ST-…` 即认证成功）
 *   5. `GET` 教务 SSO 入口并带上 ticket，换取教务侧会话 cookie
 *   6. 用教务 cookie 访问一次课表页，确认真的是数据页而不是又一个登录页
 *
 * **第 6 步是关键**：旧项目缺了它，于是「认证看似成功、后续抓取拿到登录页」
 * 这件事直到解析出 0 门课才被发现。
 *
 * @throws {FudanAuthError} 用户名密码被拒、找不到 CAS 表单字段、票据交换失败
 * @throws {FudanFetchError} 网络失败或非 2xx
 */
export async function authenticate(options: FudanSessionOptions): Promise<FudanSession> {
  const endpoints = { ...FUDAN_ENDPOINTS, ...options.endpoints }
  const resolved = options.fetchImpl === null ? null : (options.fetchImpl ?? globalThis.fetch)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const jar = new CookieJar()

  if (typeof resolved !== 'function') {
    throw new FudanFetchError(
      '当前运行环境没有 fetch。服务端需要 Node 18+，React Native 需要 RN 0.7x+。',
      { source: 'fudan_course' },
    )
  }

  // 收窄到局部常量：`resolved` 的类型是联合类型，typeof 检查的收窄
  // 不会保留到下面那些闭包里（TS 不跨函数边界保持 narrowing）。
  const fetchImpl: typeof fetch = resolved

  async function request(
    url: string,
    init: RequestInit,
    context: string,
  ): Promise<Response> {
    const headers = new Headers(init.headers)
    const cookie = jar.header()
    if (cookie.length > 0) headers.set('cookie', cookie)
    if (!headers.has('user-agent')) {
      headers.set(
        'user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      )
    }

    let response: Response
    try {
      response = await fetchImpl(url, {
        ...init,
        headers,
        // 手动跟随：需要逐步读 Set-Cookie 与 Location 判票据
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (cause) {
      throw new FudanFetchError(
        `${context}：请求失败（${cause instanceof Error ? cause.message : String(cause)}）`,
        { source: 'fudan_course', cause, itemRef: url },
      )
    }

    jar.absorb(response)
    return response
  }

  /** 读取响应体（拿文本，同时把 5xx 显式报出来） */
  async function bodyOf(response: Response, context: string): Promise<string> {
    const text = await response.text()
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

  // ── 第 1 步：GET CAS 登录页，取 lt / execution ────────────────────────────
  const loginResponse = await request(
    endpoints.authLogin,
    { method: 'GET' },
    'CAS 第 1 步（取登录页）',
  )
  const loginHtml = await bodyOf(loginResponse, 'CAS 第 1 步（取登录页）')

  // 若「登录页」本身就是别的登录页，说明地址配错了
  if (loginHtml.trim().length === 0) {
    throw new FudanAuthError('CAS 登录页返回空内容，无法取到表单字段', {
      expected: 'CAS 登录表单 HTML',
      actual: loginHtml,
    })
  }

  const formFields = extractCasLoginForm(loginHtml)
  if (formFields === null) {
    throw new FudanAuthError(
      'CAS 登录页里找不到登录表单（缺 `#loginForm` 或 `lt` / `execution` 字段）。' +
        '可能统一身份认证改版了 —— 需要新的真实样本，不靠猜字段名继续。',
      { expected: '含 lt / execution 的登录表单', actual: loginHtml.slice(0, 4_000) },
    )
  }

  // ── 第 2 步：GET 教务 SSO 入口（让 CAS 知道 service）────────────────────
  const serviceUrl = `${endpoints.jwService}?service=${encodeURIComponent(endpoints.courseTable)}`
  await request(serviceUrl, { method: 'GET' }, 'CAS 第 2 步（教务 SSO 入口）')
    .then((res) => bodyOf(res, 'CAS 第 2 步（教务 SSO 入口）'))
    .catch((cause: unknown) => {
      // 这一步失败通常是网络问题，但要给出可读信息
      throw cause instanceof FudanFetchError || cause instanceof FudanAuthError
        ? cause
        : new FudanFetchError(`CAS 第 2 步失败：${String(cause)}`, {
            source: 'fudan_course',
            cause,
          })
    })

  // ── 第 3 步：POST 凭据 ──────────────────────────────────────────────────
  const form = new URLSearchParams()
  for (const [key, value] of Object.entries(formFields.hidden)) form.set(key, value)
  form.set('username', options.username)
  form.set('password', options.password)
  form.set('_eventId', 'submit')
  form.set('geolocation', '')
  form.set('submit', '登录')

  const postUrl = formFields.action ?? endpoints.authLogin
  const loginPost = await request(
    postUrl,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    },
    'CAS 第 3 步（提交凭据）',
  )
  const postBody = await bodyOf(loginPost, 'CAS 第 3 步（提交凭据）')

  // ── 第 4 步：找 ticket ──────────────────────────────────────────────────
  // CAS 成功时是 302 + Location 带 ticket；失败时会重新渲染登录页并带错误提示。
  const ticket = findTicket(loginPost, postBody)
  if (ticket === null) {
    const reason = extractCasErrorMessage(postBody)
    throw new FudanAuthError(
      `CAS 登录失败：${reason ?? '响应里没有 ticket，且没有可读的错误提示'}。` +
        `常见原因是用户名或密码不对。`,
      {
        expected: '302 跳转且 Location 带 ticket=ST-…',
        actual: postBody.slice(0, 4_000),
        itemRef: options.username,
      },
    )
  }

  // ── 第 5 步：带 ticket 换教务会话 ───────────────────────────────────────
  const ticketUrl = `${endpoints.jwService}?ticket=${encodeURIComponent(ticket)}`
  const ticketResponse = await request(ticketUrl, { method: 'GET' }, 'CAS 第 5 步（换教务会话）')
  const ticketBody = await bodyOf(ticketResponse, 'CAS 第 5 步（换教务会话）')

  if (jar.size() === 0) {
    throw new FudanAuthError(
      'CAS 第 5 步没有拿到任何 cookie —— 票据可能没被接受。',
      { expected: '至少一个教务侧 cookie', actual: ticketBody.slice(0, 4_000) },
    )
  }

  // ── 第 6 步：探一次真实数据页，确认不是登录页 ─────────────────────────────
  const probeResponse = await request(
    endpoints.courseTable,
    { method: 'GET' },
    'CAS 第 6 步（验证会话）',
  )
  const probeBody = await bodyOf(probeResponse, 'CAS 第 6 步（验证会话）')
  assertNotLogonPage(probeBody, 'CAS 第 6 步（验证会话）')

  if (detectLogonPage(ticketBody) !== null) {
    throw new FudanAuthError(
      'CAS 第 5 步拿回的是登录页而不是教务页面 —— 票据交换没有真正生效。',
      { expected: '教务页面', actual: ticketBody.slice(0, 4_000) },
    )
  }

  return {
    endpoints,
    async fetchText(url: string, context: string): Promise<string> {
      const response = await request(url, { method: 'GET' }, context)
      const text = await bodyOf(response, context)
      if (response.status === 404) {
        throw new FudanFetchError(`${context}：接口返回 404（地址可能变了）`, {
          status: 404,
          itemRef: url,
          source: 'fudan_course',
        })
      }
      // 每一次出口都判登录页 —— session 可能在任意两次请求之间过期
      assertNotLogonPage(text, context)
      return text
    },
    cookieHeader(): string {
      return jar.header()
    },
  }
}

interface CasLoginForm {
  /** 表单 action（可能是相对路径，调用方负责补全） */
  action: string | null
  /** 表单里的隐藏字段 */
  hidden: Record<string, string>
}

/**
 * 从 CAS 登录页里取出表单 action 与隐藏字段。
 *
 * 找 `#loginForm` 优先，找不到就退回「第一个含 `lt` 或 `execution` 的表单」。
 * 两者都没有就返回 `null`，由调用方抛 `FudanAuthError`。
 */
function extractCasLoginForm(html: string): CasLoginForm | null {
  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)]
  if (forms.length === 0) return null

  const picked =
    forms.find((m) => /id\s*=\s*["']loginForm["']/i.test(m[1] ?? '')) ??
    forms.find((m) => /name\s*=\s*["'](lt|execution)["']/i.test(m[2] ?? '')) ??
    null

  if (picked === null) return null

  const attrs = picked[1] ?? ''
  const inner = picked[2] ?? ''
  const action = /action\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? null

  const hidden: Record<string, string> = {}
  for (const input of inner.matchAll(/<input\b([^>]*)>/gi)) {
    const inputAttrs = input[1] ?? ''
    const name = /\bname\s*=\s*["']([^"']+)["']/i.exec(inputAttrs)?.[1]
    if (name === undefined) continue
    const value = /\bvalue\s*=\s*["']([^"']*)["']/i.exec(inputAttrs)?.[1] ?? ''
    hidden[name] = decodeHtmlEntities(value)
  }

  // 至少要有一个 CAS 会话字段，否则这个表单不是我们要的
  if (!('lt' in hidden) && !('execution' in hidden)) return null

  return { action, hidden }
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
}

/**
 * 从响应里找 CAS 票据。
 *
 * 三条路，按可靠性排序：
 *   1. `Location` 响应头里的 `ticket=ST-…`
 *   2. 响应体里的 `ticket=ST-…`（有些流程是 200 + JS 跳转）
 *   3. 响应体里的 `ST-…` 裸串（最后兜底）
 *
 * 找到就返回票据；都没有返回 `null`。
 */
function findTicket(response: Response, body: string): string | null {
  const location = response.headers.get('location')
  const candidates = [location, body]

  for (const candidate of candidates) {
    if (candidate === null) continue
    const match = /[?&]ticket=(ST-[^&\s"'<>]+)/.exec(candidate)
    if (match?.[1] !== undefined) return decodeURIComponent(match[1])
  }

  const bare = /(ST-[0-9A-Za-z._-]{8,})/.exec(body)
  return bare?.[1] ?? null
}

/** 从 CAS 失败页里抠出可读的错误提示 */
function extractCasErrorMessage(body: string): string | null {
  const patterns = [
    /id\s*=\s*["']msg["'][^>]*>([\s\S]*?)</i,
    /class\s*=\s*["'][^"']*error[^"']*["'][^>]*>([\s\S]*?)</i,
    /<div[^>]*id\s*=\s*["']showErrorTip["'][^>]*>([\s\S]*?)<\/div>/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(body)
    const text = match?.[1]
    if (text !== undefined) {
      const cleaned = text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
      if (cleaned.length > 0) return cleaned
    }
  }
  return null
}
