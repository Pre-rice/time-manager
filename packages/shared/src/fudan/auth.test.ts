import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FUDAN_IDP, JW_TARGET, authenticate } from './auth.js'
import { FudanAuthError, FudanFetchError } from './errors.js'

/**
 * `auth.ts` 的单测 —— **用假 fetch 走完 9 步**。
 *
 * ## 这里测什么
 *
 * 客户端这一侧的协议实现：跳转链怎么跟、`lck` / `entityId` 从哪读、
 * 提交报文长什么样、**密码是不是真的用公钥加密了**（用配对的私钥解回来验）、
 * 验证码/凭据被拒这些分支会不会如实报错。
 *
 * ## 这里不测什么
 *
 * **真实服务器**。那需要真实学号密码，测不了（见 `docs/复旦教务抓取设计.md`）。
 * 已经做到的是：用一个假学号对着真实服务器验过一次协议
 * （返回「用户名或密码错误」而不是协议错误）。
 */

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const spkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

const COURSE_TABLE_HTML = readFileSync(
  fileURLToPath(new URL('./__fixtures__/course-table-page.html', import.meta.url)),
  'utf8',
)

const USERNAME = '20302010001'
const PASSWORD = 'fudan-p@ssw0rd-中文-🔐'

interface RecordedCall {
  url: string
  method: string
  body: string | null
  cookie: string | null
}

interface StubOptions {
  /** 认证服务器说这次要图形验证码 */
  captcha?: boolean
  /** 认证服务器拒绝凭据 */
  reject?: boolean
}

/**
 * 一个假的认证 + 教务服务器。
 *
 * 路径与状态码**逐条照真实抓包写**（见 `auth.ts` 顶部的表格），
 * 所以它能测出「我们的客户端有没有按真实协议说话」。
 */
function makeServer(options: StubOptions = {}): {
  fetchImpl: typeof fetch
  calls: RecordedCall[]
  submitBody: () => Record<string, unknown>
} {
  const calls: RecordedCall[] = []

  const redirect = (status: number, location: string): Response =>
    new Response('', { status, headers: { location } })

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    calls.push({
      url,
      method,
      body: typeof init?.body === 'string' ? init.body : null,
      cookie: headers.get('cookie'),
    })

    const json = (value: unknown): Response =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'JSESSIONID=abc123; Path=/' },
      })

    if (url.startsWith('https://id.fudan.edu.cn/authserver/login')) {
      return redirect(
        301,
        'https://id.fudan.edu.cn/idp/authCenter/authenticate?service=https%3A%2F%2Ffdjwgl.fudan.edu.cn%2Fstudent%2Fsso%2Flogin',
      )
    }

    if (url.startsWith('https://id.fudan.edu.cn/idp/authCenter/authenticate')) {
      return redirect(
        302,
        'https://id.fudan.edu.cn/ac/#/index?lck=context_CAS_LCK1&entityId=https%3A%2F%2Ffdjwgl.fudan.edu.cn&theme=THEME1',
      )
    }

    if (url.endsWith('/authn/queryAuthMethods')) {
      return json({
        data: [
          { moduleCode: 'qr', authChainCode: 'CHAIN-QR' },
          { moduleCode: 'userAndPwd', authChainCode: 'CHAIN-9', moduleName: '密码' },
        ],
      })
    }

    if (url.endsWith('/authn/verifyCodeIsNeed')) {
      return json({ result: options.captcha === true, pic: null })
    }

    if (url.endsWith('/authn/getJsPublicKey')) {
      return json({ code: '200', status: 'success', message: '操作成功!', data: spkiBase64 })
    }

    if (url.endsWith('/authn/authExecute')) {
      if (options.reject === true) {
        return json({
          code: 4020,
          moduleCode: 'userAndPwd',
          message: '认证失败,您还有4次重试机会。原因分析： 用户名或密码错误 ',
          loginToken: null,
          second: null,
        })
      }
      return json({ code: '200', status: 'success', loginToken: 'TOKEN-1', second: null })
    }

    if (url.startsWith('https://id.fudan.edu.cn/idp/authCenter/authnEngine')) {
      return redirect(
        302,
        'https://fdjwgl.fudan.edu.cn/student/sso/login?targetUrl=/student/for-std/course-table&ticket=ST-1',
      )
    }

    if (url.startsWith('https://fdjwgl.fudan.edu.cn/student/sso/login')) {
      return redirect(302, '/student/for-std/course-table')
    }

    if (url.startsWith('https://fdjwgl.fudan.edu.cn/student/for-std/course-table')) {
      return new Response(COURSE_TABLE_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }

    throw new Error(`假服务器没有覆盖这个地址：${url}`)
  }

  const submitBody = (): Record<string, unknown> => {
    const call = calls.find((item) => item.url.endsWith('/authn/authExecute'))
    if (call?.body == null) throw new Error('authExecute 没有被调用')
    return JSON.parse(call.body) as Record<string, unknown>
  }

  return { fetchImpl, calls, submitBody }
}

describe('authenticate —— 新版统一身份认证', () => {
  it('走完 9 步，并且**密码真的是用公钥加密后提交的**', async () => {
    const server = makeServer()
    const session = await authenticate({
      username: USERNAME,
      password: PASSWORD,
      fetchImpl: server.fetchImpl,
    })

    // ①② 跳转链被跟对了：lck / entityId 是从 URL 片段里读的
    const body = server.submitBody()
    expect(body['authModuleCode']).toBe('userAndPwd')
    expect(body['authChainCode']).toBe('CHAIN-9') // 取自 queryAuthMethods 里 userAndPwd 那条
    expect(body['entityId']).toBe('https://fdjwgl.fudan.edu.cn')
    expect(body['requestType']).toBe('chain_type')
    expect(body['lck']).toBe('context_CAS_LCK1')

    const authPara = body['authPara'] as Record<string, unknown>
    expect(authPara['loginName']).toBe(USERNAME)
    expect(authPara['verifyCode']).toBe('') // 这次不需要验证码

    // ★ 明文密码**绝不能**出现在请求体里；密文要能用配对的私钥解回来
    expect(JSON.stringify(body)).not.toContain(PASSWORD)
    const decrypted = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(String(authPara['password']), 'base64'),
    ).toString('utf8')
    expect(decrypted).toBe(PASSWORD)

    // ⑧⑨ 票据换来的 cookie 被带上了，而且探了一次真实页面
    expect(session.cookieHeader()).toContain('JSESSIONID=abc123')
    const probe = server.calls.at(-1)
    expect(probe?.url).toBe(JW_TARGET.probeUrl)
    expect(probe?.cookie).toContain('JSESSIONID=abc123')
  })

  it('会话可用：fetchText 带着 cookie 取数据页', async () => {
    const server = makeServer()
    const session = await authenticate({
      username: USERNAME,
      password: PASSWORD,
      fetchImpl: server.fetchImpl,
    })

    const html = await session.fetchText(session.target.probeUrl, '取课表页')
    expect(html).toContain('allSemesters')
  })

  it('需要图形验证码 → **整轮失败**并把这件事说清楚（不打码、不绕过）', async () => {
    const server = makeServer({ captcha: true })
    await expect(
      authenticate({ username: USERNAME, password: PASSWORD, fetchImpl: server.fetchImpl }),
    ).rejects.toThrowError(/图形验证码/)

    // 而且**没有**走到提交那一步
    expect(server.calls.some((call) => call.url.endsWith('/authn/authExecute'))).toBe(false)
  })

  it('凭据被拒 → 把认证服务器的原话带出来（含重试次数）', async () => {
    const server = makeServer({ reject: true })
    await expect(
      authenticate({ username: USERNAME, password: PASSWORD, fetchImpl: server.fetchImpl }),
    ).rejects.toThrowError(/用户名或密码错误/)
  })

  it('凭据被拒的错误里**不含明文密码**（原文只带服务器返回的报文）', async () => {
    const server = makeServer({ reject: true })
    const error = (await authenticate({
      username: USERNAME,
      password: PASSWORD,
      fetchImpl: server.fetchImpl,
    }).catch((cause: unknown) => cause)) as FudanAuthError

    expect(error).toBeInstanceOf(FudanAuthError)
    expect(JSON.stringify({ message: error.message, actual: error.actual })).not.toContain(PASSWORD)
  })

  it('没有 fetch 的运行环境 → 明确报错', async () => {
    await expect(
      authenticate({ username: USERNAME, password: PASSWORD, fetchImpl: null }),
    ).rejects.toThrowError(FudanFetchError)
  })

  it('认证入口没有 lck（结构变了）→ 抛错并带上实际 URL', async () => {
    const brokenFetch: typeof fetch = async () =>
      new Response('', {
        status: 302,
        headers: { location: 'https://id.fudan.edu.cn/ac/#/index?somethingElse=1' },
      })

    const error = (await authenticate({
      username: USERNAME,
      password: PASSWORD,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input)
        if (url.startsWith(FUDAN_IDP.casLogin)) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://id.fudan.edu.cn/idp/authCenter/authenticate?service=x' },
          })
        }
        void init
        return brokenFetch(input, init)
      },
    }).catch((cause: unknown) => cause)) as FudanAuthError

    expect(error).toBeInstanceOf(FudanAuthError)
    expect(error.message).toContain('没有给出登录上下文')
    expect(error.actual).toContain('somethingElse')
  })
})
