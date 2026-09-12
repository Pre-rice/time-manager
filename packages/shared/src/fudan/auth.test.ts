import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { authenticate, FUDAN_ENDPOINTS } from './auth.js'
import { FudanAuthError } from './errors.js'

/**
 * CAS 认证流程的单测 —— 用**假 fetch**，不连真实服务器。
 *
 * ⚠️ 这组测试**不能证明真实认证能成功**（那需要真实凭据，留待联调）。
 * 它能证明的是流程里的分支与失败语义是对的，尤其是：
 *
 *   - 密码被拒 → `FudanAuthError`，不是「登录成功但没数据」
 *   - 第 5 步票据交换后拿回登录页 → `FudanAuthError`
 *   - **第 6 步探数据页拿回登录页 → `FudanAuthError`**
 *     （旧项目缺这一步，于是「认证看似成功、后续抓取拿到登录页」
 *      直到解析出 0 门课才被发现）
 *   - 5xx → `FudanFetchError`
 *   - 找不到 CAS 表单字段 → `FudanAuthError`，并带上原始内容
 *
 * 假 fetch 按 URL 分派，返回事先写好的响应。
 */

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), 'utf8')
}

interface StubRoute {
  status?: number
  body?: string
  headers?: Record<string, string>
}

/** 建一个按 URL 子串分派的假 fetch，并记录收到的请求 */
function makeStubFetch(routes: { match: string; response: StubRoute }[]) {
  const requests: { url: string; method: string; body: string | null }[] = []

  const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? 'GET'
    const body =
      typeof init?.body === 'string' ? init.body : init?.body === undefined ? null : '<non-string>'
    requests.push({ url, method, body })

    const route = routes.find((r) => url.includes(r.match))
    if (route === undefined) {
      throw new Error(`假 fetch 没有为 ${url} 配置响应`)
    }

    return new Response(route.response.body ?? '', {
      status: route.response.status ?? 200,
      headers: route.response.headers ?? {},
    })
  }

  return { stub: stub as unknown as typeof fetch, requests }
}

const CAS_LOGIN_HTML = [
  '<html><body>',
  '<form id="loginForm" method="post" action="/authserver/login">',
  '<input type="hidden" name="lt" value="LT-abc-123" />',
  '<input type="hidden" name="execution" value="e1s1" />',
  '<input type="hidden" name="_eventId" value="submit" />',
  '<input type="text" name="username" />',
  '<input type="password" name="password" />',
  '</form></body></html>',
].join('')

const AUTH_OPTIONS = { username: 'someone', password: 'a-valid-password' }

describe('authenticate —— 成功路径', () => {
  it('6 步全走完，返回一个能抓数据的会话', async () => {
    const { stub, requests } = makeStubFetch([
      {
        match: '/authserver/login',
        response: {
          body: CAS_LOGIN_HTML,
          headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/; HttpOnly' },
        },
      },
      { match: '/student/sso/login', response: { body: '<html>ok</html>' } },
    ])

    // ticket>0 需要单独分派：第 3 步 POST 回 302 + ticket，第 5 步换会话
    const ticketStub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/authserver/login') && method === 'POST') {
        return new Response('', {
          status: 302,
          headers: {
            location: `${FUDAN_ENDPOINTS.jwService}?ticket=ST-1234567890abcdef`,
            'set-cookie': 'CASPRIVACY=; Path=/',
          },
        })
      }
      if (url.includes('ticket=ST-')) {
        return new Response('<html>教务首页</html>', {
          headers: { 'set-cookie': 'JSESSIONID=jw-1; Path=/' },
        })
      }
      if (url.includes('/student/course-table')) {
        return new Response(fixture('course-table.html'))
      }
      if (url.includes('/authserver/login')) {
        return new Response(CAS_LOGIN_HTML, {
          headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/' },
        })
      }
      if (url.includes('/student/sso/login')) {
        return new Response('<html>ok</html>')
      }
      throw new Error(`假 fetch 没有为 ${url} 配置响应`)
    }) as unknown as typeof fetch

    const session = await authenticate({ ...AUTH_OPTIONS, fetchImpl: ticketStub })

    expect(session.cookieHeader()).toContain('JSESSIONID')
    // 第 6 步的探页确实发生了（course-table 被访问过）
    const probe = await session.fetchText(FUDAN_ENDPOINTS.courseTable, '探页')
    expect(probe).toContain('var semesters')
    void stub
    void requests
  })

  it('提交的表单里带上 lt / execution / 用户名 / 密码', async () => {
    let postedBody: string | null = null

    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'
      if (method === 'POST') {
        postedBody = typeof init?.body === 'string' ? init.body : null
        return new Response('', {
          status: 302,
          headers: { location: `/x?ticket=ST-abcdefghij` },
        })
      }
      if (url.includes('ticket=ST-')) {
        return new Response('ok', { headers: { 'set-cookie': 'JSESSIONID=jw-1; Path=/' } })
      }
      if (url.includes('/student/course-table')) {
        return new Response(fixture('course-table.html'))
      }
      return new Response(CAS_LOGIN_HTML, {
        headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/' },
      })
    }) as unknown as typeof fetch

    await authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })

    expect(postedBody).not.toBeNull()
    const params = new URLSearchParams(postedBody ?? '')
    expect(params.get('lt')).toBe('LT-abc-123')
    expect(params.get('execution')).toBe('e1s1')
    expect(params.get('username')).toBe('someone')
    expect(params.get('password')).toBe('a-valid-password')
    expect(params.get('_eventId')).toBe('submit')
  })
})

describe('authenticate —— 密码被拒必须是认证失败', () => {
  it('POST 后重新渲染登录页（无 ticket）→ FudanAuthError', async () => {
    const errorPage = [
      '<html><body><form id="loginForm" action="/authserver/login">',
      '<input type="hidden" name="lt" value="LT-2" />',
      '<input type="hidden" name="execution" value="e1s2" />',
      '<div id="msg" style="color:red">用户名或密码错误</div>',
      '</form></body></html>',
    ].join('')

    const stub = (async (_input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'POST') return new Response(errorPage, { status: 200 })
      return new Response(CAS_LOGIN_HTML, {
        headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/' },
      })
    }) as unknown as typeof fetch

    let caught: unknown
    try {
      await authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(FudanAuthError)
    // 错误信息里要带上页面上的提示文案，人才知道是密码错了
    expect((caught as Error).message).toContain('用户名或密码错误')
  })
})

describe('authenticate —— 第 6 步：会话没真正建立必须被拦住', () => {
  it('票据换完后访问数据页又拿回登录页 → FudanAuthError', async () => {
    const logon = fixture('logon-redirect.html')

    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'

      if (method === 'POST') {
        return new Response('', {
          status: 302,
          headers: { location: `/x?ticket=ST-1234567890` },
        })
      }
      if (url.includes('ticket=ST-')) {
        // 票据「换成功」了，也给了 cookie —— 但 cookie 其实是无效的
        return new Response('<html>看起来像教务页面</html>', {
          headers: { 'set-cookie': 'JSESSIONID=stale; Path=/' },
        })
      }
      if (url.includes('/student/course-table')) {
        // ★ 第 6 步拿回登录页
        return new Response(logon)
      }
      return new Response(CAS_LOGIN_HTML, {
        headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/' },
      })
    }) as unknown as typeof fetch

    let caught: unknown
    try {
      await authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(FudanAuthError)
    expect((caught as Error).message).toContain('CAS 第 6 步')
  })

  it('第 5 步拿回登录页 → FudanAuthError', async () => {
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'
      if (method === 'POST') {
        return new Response('', {
          status: 302,
          headers: { location: `/x?ticket=ST-1234567890` },
        })
      }
      if (url.includes('ticket=ST-')) {
        return new Response(fixture('logon-redirect.html'), {
          headers: { 'set-cookie': 'JSESSIONID=x; Path=/' },
        })
      }
      if (url.includes('/student/course-table')) {
        return new Response(fixture('course-table.html'))
      }
      return new Response(CAS_LOGIN_HTML, {
        headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/' },
      })
    }) as unknown as typeof fetch

    await expect(authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })).rejects.toBeInstanceOf(
      FudanAuthError,
    )
  })
})

describe('authenticate —— 结构不符与网络失败', () => {
  it('登录页里没有 CAS 表单字段 → FudanAuthError，带上原始内容', async () => {
    const stub = (async () =>
      new Response('<html><body>Welcome</body></html>', {
        headers: { 'set-cookie': 'a=b' },
      })) as unknown as typeof fetch

    let caught: unknown
    try {
      await authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanAuthError)
    expect((caught as FudanAuthError).actual).toContain('Welcome')
  })

  it('登录页返回空内容 → FudanAuthError', async () => {
    const stub = (async () => new Response('')) as unknown as typeof fetch
    await expect(authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })).rejects.toBeInstanceOf(
      FudanAuthError,
    )
  })

  it('网络异常 → FudanFetchError', async () => {
    const stub = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch

    const { FudanFetchError } = await import('./errors.js')
    await expect(authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })).rejects.toBeInstanceOf(
      FudanFetchError,
    )
  })

  it('5xx → FudanFetchError', async () => {
    const stub = (async () =>
      new Response('boom', { status: 503 })) as unknown as typeof fetch

    const { FudanFetchError } = await import('./errors.js')
    await expect(authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })).rejects.toBeInstanceOf(
      FudanFetchError,
    )
  })

  it('运行环境没有 fetch（显式 null）→ FudanFetchError（不是静默崩溃）', async () => {
    const { FudanFetchError } = await import('./errors.js')
    await expect(authenticate({ ...AUTH_OPTIONS, fetchImpl: null })).rejects.toBeInstanceOf(
      FudanFetchError,
    )
  })
})

describe('authenticate —— 会话过期时后续抓取也要显式失败', () => {
  it('认证成功后的第二次请求拿回登录页 → FudanAuthError', async () => {
    let courseTableHits = 0

    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'

      if (method === 'POST') {
        return new Response('', {
          status: 302,
          headers: { location: `/x?ticket=ST-1234567890` },
        })
      }
      if (url.includes('ticket=ST-')) {
        return new Response('ok', { headers: { 'set-cookie': 'JSESSIONID=jw; Path=/' } })
      }
      if (url.includes('/student/course-table')) {
        courseTableHits += 1
        // 第一次（第 6 步探页）正常，第二次（真抓取时）会话已过期
        return courseTableHits === 1
          ? new Response(fixture('course-table.html'))
          : new Response(fixture('logon-redirect.html'))
      }
      return new Response(CAS_LOGIN_HTML, {
        headers: { 'set-cookie': 'JSESSIONID=cas-1; Path=/' },
      })
    }) as unknown as typeof fetch

    const session = await authenticate({ ...AUTH_OPTIONS, fetchImpl: stub })

    let caught: unknown
    try {
      await session.fetchText(FUDAN_ENDPOINTS.courseTable, '取课表页')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanAuthError)
  })
})
