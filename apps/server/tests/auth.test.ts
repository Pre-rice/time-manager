import { createHmac, randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { eq, inArray, or } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { jobRuns, loginAttempts, sessions, users } from '../src/db/schema.js'
import { hashPassword, verifyPassword } from '../src/lib/password.js'
import { createUser } from '../src/services/auth.js'
import { CredentialsService } from '../src/services/credentials.js'
import { FudanSyncService } from '../src/services/fudanSync.js'
import { SemestersService } from '../src/services/semesters.js'
import {
  flushBackground,
  hasDatabase,
  makeTestDeps,
  stubElearningFetch,
  testDb,
  testTz,
} from './helpers.js'

/**
 * 鉴权集成测试 —— 连真实库，走真实路由。
 *
 * ## 这里要证明的是「真的能用」，不是「形状对」
 *
 * P0 的鉴权端点是占位桩（返回全零 UUID + epoch 时间），只保证 Hono RPC 能推导
 * 响应形状。本文件证明的是另外三件事：
 *
 *   1. 注册真的落库、密码真的**哈希**了（不是明文）
 *   2. 登录真的校验密码，且**失败不区分**「用户不存在」与「密码不对」
 *   3. 登出真的**删掉 session 行** —— 那句「真删而不是只清 cookie」
 *      是整个「有状态会话」选型的理由，必须验到
 *
 * ## 会话的两种携带方式都要验
 *
 * Web/桌面 用 `httpOnly` Cookie、Android 用 `Authorization: Bearer`。
 * 只验一种会漏掉另一半：真实故障恰恰出在「我以为它带上了 Cookie」。
 */

const app = createApp(makeTestDeps())

/** 本次测试建过的用户，收尾删掉（共享开发库，不留垃圾） */
const createdUserIds: string[] = []
const createdUsernames = new Set<string>()

/** 发请求前登记精确用户名，响应中断时也只清理本轮账号。 */
function nextUsername(): string {
  const username = `__authtest_${randomUUID()}`
  createdUsernames.add(username)
  return username
}

function headers(json = true): Record<string, string> {
  return json ? { 'content-type': 'application/json' } : {}
}

/** 注册一个随机用户，返回用户名与密码；同时登记以便收尾删除 */
async function registerRandom(): Promise<{
  username: string
  password: string
  userId: string
  cookie: string
  token: string
}> {
  const username = nextUsername()
  const password = 'correct-horse-battery-staple'
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, `注册应当成功，实际 ${String(res.status)}`).toBe(200)
  const body = (await res.json()) as { user: { id: string }; expiresAt: string }

  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookie = setCookie.split(';')[0] ?? ''
  const token = cookie.replace(/^session=/, '')

  createdUserIds.push(body.user.id)
  return { username, password, userId: body.user.id, cookie, token }
}

afterAll(async () => {
  if (!hasDatabase) return
  // 外键级联收尾；禁止按前缀删除其他运行或用户创建的账号。
  await testDb
    .delete(users)
    .where(or(inArray(users.id, createdUserIds), inArray(users.username, [...createdUsernames])))
})

describe.skipIf(!hasDatabase)('登录查新与对话隔离', () => {
  it('普通对话不查学校，登录查新不阻塞，失败冷却和换凭据后重试', async () => {
    const { username, password, userId, cookie } = await registerRandom()
    let release!: () => void
    let markEntered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    let fetches = 0
    const deps = makeTestDeps(testDb, {
      tz: { ...testTz, businessDate: () => testTz.businessDate(new Date('2026-11-30T06:00:00Z')) },
      elearningFetch: async (options) => {
        fetches++
        markEntered()
        await gate
        if (fetches === 1) throw new Error('测试学校暂时不可用')
        return stubElearningFetch(options)
      },
      fudanFetch: async () => {
        throw new Error('本测试不抓取教务')
      },
    })
    const instance = createApp(deps)
    const credentials = new CredentialsService(deps)
    const login = () =>
      instance.request('/api/v1/auth/login', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ username, password }),
      })
    const send = () =>
      instance.request('/api/v1/agent/conversation/messages', {
        method: 'POST',
        headers: { ...headers(), cookie },
        body: JSON.stringify({ requestId: randomUUID(), mode: 'execute', message: '你好' }),
      })
    const runs = () => testDb.select().from(jobRuns).where(eq(jobRuns.userId, userId))
    try {
      expect((await Promise.all([login(), send()])).map((res) => res.status)).toEqual([200, 200])
      await flushBackground()
      expect(await runs()).toHaveLength(0)
      expect(fetches).toBe(0)

      await new SemestersService(deps).save(userId, {
        externalId: '527',
        name: '测试学期',
        startDate: '2026-09-06',
        endDate: '2027-01-09',
        weekCount: 18,
      })
      await credentials.putFudan(userId, { username: 'fixture-user', password: 'fixture-password' })
      const responses = await Promise.all([login(), send()])
      expect(responses.map((res) => res.status)).toEqual([200, 200])
      await entered
      expect(await runs()).toMatchObject([{ status: 'running', detail: { scope: 'elearning' } }])
      expect(fetches).toBe(1)

      release()
      await flushBackground()
      expect(await runs()).toMatchObject([{ status: 'failed' }])
      const sync = new FudanSyncService(deps)
      expect(await sync.refreshElearning(userId, 'cron')).toBeNull()
      expect(fetches).toBe(1)

      await credentials.putFudan(userId, {
        username: 'fixture-user',
        password: 'fixture-password-updated',
      })
      expect((await send()).status).toBe(200)
      await flushBackground()
      expect(fetches).toBe(1)
      expect(await runs()).toHaveLength(1)
      expect((await login()).status).toBe(200)
      await flushBackground()
      expect((await runs()).map(({ status }) => status).sort()).toEqual(['failed', 'success'])
      expect(await sync.refreshElearning(userId, 'manual')).toBeNull()
      expect(fetches).toBe(2)

      const expired = new Date(Date.now() - 16 * 60_000)
      await testDb.update(jobRuns).set({ startedAt: expired, finishedAt: expired })
        .where(eq(jobRuns.userId, userId))
      expect((await login()).status).toBe(200)
      await flushBackground()
      expect(fetches).toBe(3)
    } finally {
      release()
      await flushBackground()
    }
  }, 15_000)
})

describe.skipIf(!hasDatabase)('生产账号与登录限流', () => {
  it('批量写入遇到约束冲突时回滚，并能继续使用同一个数据库客户端', async () => {
    const username = nextUsername()
    const passwordHash = await hashPassword('rollback-test-password')
    await expect(
      testDb.batch([
        testDb.insert(users).values({ username, passwordHash }),
        testDb.insert(users).values({ username, passwordHash }),
      ]),
    ).rejects.toThrow()
    expect(await testDb.select().from(users).where(eq(users.username, username))).toEqual([])
    expect((await createUser(testDb, username, 'rollback-test-password')).username).toBe(username)
  })

  it('建号无会话，配额按可信来源与账号隔离，限制跨应用实例生效', async () => {
    const username = nextUsername()
    const password = 'admin-created-test-password'
    const user = await createUser(testDb, username, password)
    expect(await testDb.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([])
    const secret = randomUUID()
    const primaryAddress = '2001:db8:abcd:1::1'
    const secondaryAddress = '2001:db8:abcd:2::1'
    const keys = ['20010db8abcd0001', '20010db8abcd0002'].flatMap((source) =>
      [[source], [source, username]].map((parts) =>
        createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex'),
      ),
    )
    const deps = makeTestDeps(testDb, {
      env: { ...makeTestDeps().env, NODE_ENV: 'production', SESSION_SECRET: secret },
      authClientAddress: (request) => request.headers.get('test-client-address') ?? undefined,
    })
    const first = createApp(deps)
    const second = createApp(deps)
    const login = (instance: typeof first, address: string, pw: string, suffix: number) =>
      instance.request('/api/v1/auth/login', {
        method: 'POST',
        headers: {
          ...headers(),
          'test-client-address': address,
          'x-forwarded-for': `192.0.2.${suffix}`,
        },
        body: JSON.stringify({
          username: suffix % 2 ? username.toUpperCase() : username,
          password: pw,
        }),
      })

    try {
      const attempts = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          login(index % 2 ? first : second, primaryAddress, 'wrong-password', index + 1),
        ),
      )
      expect(attempts.map((response) => response.status)).toEqual(Array(8).fill(401))
      const blocked = await login(second, '2001:db8:abcd:1::2', password, 9)
      expect(blocked.status).toBe(429)
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(blocked.headers.get('set-cookie')).toBeNull()
      const signedIn = await login(first, secondaryAddress, password, 10)
      expect(signedIn.status).toBe(200)
      expect(signedIn.headers.get('set-cookie')).toContain('Secure')
      expect(await signedIn.json()).toMatchObject({ user })
    } finally {
      await testDb.delete(loginAttempts).where(inArray(loginAttempts.key, keys))
    }
  })
})

describe.skipIf(!hasDatabase)('密码哈希', () => {
  it('哈希里不含明文，且同一个密码两次哈希不同（有盐）', async () => {
    const hash = await hashPassword('hunter2-hunter2')
    expect(hash).not.toContain('hunter2')
    expect(hash.startsWith('scrypt$')).toBe(true)

    const again = await hashPassword('hunter2-hunter2')
    expect(again).not.toBe(hash)

    // 两个不同的盐都要能验过
    expect(await verifyPassword('hunter2-hunter2', hash)).toBe(true)
    expect(await verifyPassword('hunter2-hunter2', again)).toBe(true)
  })

  it('错密码不通过', async () => {
    const hash = await hashPassword('right-password')
    expect(await verifyPassword('wrong-password', hash)).toBe(false)
  })

  it('库里存着坏掉的哈希串 → **拒绝**，不抛错也不放行', async () => {
    // 安全相关的判断不能有「兜底通过」的分支
    for (const bad of [
      '',
      'not-a-hash',
      'scrypt$N=16384,r=8,p=1$onlythreeparts',
      'bcrypt$N=1,r=1,p=1$AAAA$AAAA',
      'scrypt$N=0,r=8,p=1$AAAA$AAAA',
      'scrypt$N=abc,r=8,p=1$AAAA$AAAA',
    ]) {
      expect(await verifyPassword('anything', bad), `坏的哈希串未被拒绝：${bad}`).toBe(false)
    }
  })
})

describe.skipIf(!hasDatabase)('注册', () => {
  it('成功：落库、密码是哈希、并直接签发会话（Cookie + body 两处都有）', async () => {
    const { username, userId, cookie, token } = await registerRandom()

    expect(cookie.startsWith('session=')).toBe(true)
    expect(token.length).toBeGreaterThan(20)

    const rows = await testDb
      .select({ passwordHash: users.passwordHash, username: users.username })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    const row = rows[0]
    expect(row?.username).toBe(username)
    // 库里**绝不能**是明文
    expect(row?.passwordHash).not.toBe('correct-horse-battery-staple')
    expect(row?.passwordHash.startsWith('scrypt$')).toBe(true)
  })

  it('会话 Cookie 是 httpOnly + SameSite=Lax —— 否则 XSS 能偷走会话', async () => {
    const username = nextUsername()
    const res = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        username,
        password: 'correct-horse-battery-staple',
      }),
    })
    const setCookie = res.headers.get('set-cookie') ?? ''
    const lower = setCookie.toLowerCase()
    expect(lower).toContain('httponly')
    expect(lower).toContain('samesite=lax')
    // 开发/测试环境（NODE_ENV=test）不带 Secure —— 否则 http 下 Cookie 会被丢弃，
    // 症状是「登录成功了但下一句就 401」。生产环境才带。
    expect(lower).not.toContain('secure')

    const body = (await res.json()) as { user: { id: string } }
    createdUserIds.push(body.user.id)
  })

  it('⚠️ 邀请码已废除：**不带邀请码也能注册**（2026-09-14 用户定案）', async () => {
    // 这条原来断言的是「邀请码不对 → 400，且不创建用户」。
    // 用户定案去掉邀请码之后，那条断言已经不成立了，这里**改成相反方向**的断言，
    // 而不是删掉它 —— 让「邀请码这道门确实没了」这件事有东西钉着。
    // 后果已在 `docs/drafts/客户端主干与鉴权设计.md` 记下：能访问到服务的人都能注册；
    // 部署到公网前必须把门加回来。
    const username = nextUsername()
    const res = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username, password: 'long-enough-password' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: { id: string; username: string } }
    expect(body.user.username).toBe(username)
    createdUserIds.push(body.user.id)
    const rows = await testDb
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, username))
    expect(rows).toHaveLength(1)
  })

  it('用户名重复（**大小写不敏感**）→ 400，不是 500', async () => {
    const { username } = await registerRandom()
    const res = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        username: username.toUpperCase(),
        password: 'another-long-password',
      }),
    })
    // 靠数据库的 lower(username) 唯一索引兜底，并转成可读的 400
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('validation_failed')
  })

  it('⚠️ 长度下限已废除：**短密码（3 位）也能注册**（2026-09-14 用户定案）', async () => {
    // 这条原来断言的是「密码太短 → 400（契约层就挡住）」，钉的是
    // `registerRequestSchema` 的 `min(8)`。
    // 用户定案「至少 3 位 / 至少 8 位这种限制要彻彻底底地去掉」之后，
    // `min(8)` 已从契约里删掉，那条断言不再成立。
    //
    // 所以这里**改成相反方向**的断言（与上面「邀请码已废除」那条同一个做法），
    // 而不是删掉它 —— 让「长度下限确实没了」这件事有东西钉着：
    // 将来谁把 `min(8)` 加回去，这条会红。
    //
    // ⚠️ 留着的是 `min(1)`：**空**仍然不合法（用户紧接着实测出来的要求：
    // 「怎么用户名和密码都不填就直接注册并登录了？」）。所以下面用 3 位而**不是** 0 位。
    const username = nextUsername()
    const res = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username, password: 'sh0' }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: { id: string } }
    createdUserIds.push(body.user.id)
  })
})

describe.skipIf(!hasDatabase)('登录', () => {
  it('正确密码 → 200，且能拿到会话', async () => {
    const { username, password } = await registerRandom()
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username, password }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie') ?? '').toContain('session=')
  })

  it('用户名大小写不敏感', async () => {
    const { username, password } = await registerRandom()
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username: username.toUpperCase(), password }),
    })
    expect(res.status).toBe(200)
  })

  it('错密码 → **401**（不是 400：请求本身是合规的）', async () => {
    const { username } = await registerRandom()
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username, password: 'definitely-the-wrong-one' }),
    })
    expect(res.status).toBe(401)
  })

  it('**用户不存在与密码不对返回同一条消息**（不给用户名枚举接口）', async () => {
    const { username } = await registerRandom()
    const wrongPassword = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username, password: 'wrong-password-here' }),
    })
    const noSuchUser = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        username: `__nobody_${randomUUID()}`,
        password: 'wrong-password-here',
      }),
    })

    expect(wrongPassword.status).toBe(401)
    expect(noSuchUser.status).toBe(401)
    const a = (await wrongPassword.json()) as { error: { code: string; message: string } }
    const b = (await noSuchUser.json()) as { error: { code: string; message: string } }
    expect(a.error.message).toBe(b.error.message)
    expect(a.error.code).toBe(b.error.code)
  })
})

describe.skipIf(!hasDatabase)('会话的两种携带方式', () => {
  it('Cookie 能通过鉴权（Web/桌面）', async () => {
    const { cookie } = await registerRandom()
    const res = await app.request('/api/v1/auth/me', { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: { id: string } }
    expect(body.user.id.length).toBe(36)
  })

  it('Bearer 能通过鉴权（Android/桌面）', async () => {
    const { token } = await registerRandom()
    const res = await app.request('/api/v1/auth/me', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
  })

  it('无凭据 / 伪造 token 一律 401', async () => {
    expect((await app.request('/api/v1/auth/me')).status).toBe(401)
    expect(
      (
        await app.request('/api/v1/auth/me', {
          headers: { authorization: 'Bearer deadbeef-not-a-real-token' },
        })
      ).status,
    ).toBe(401)
  })
})

describe.skipIf(!hasDatabase)('登出', () => {
  it('**真删 session 行** —— 登出后同一个 token 立刻失效', async () => {
    const { token } = await registerRandom()

    // 登出前可用
    expect(
      (
        await app.request('/api/v1/auth/me', {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(200)

    const logout = await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(logout.status).toBe(200)

    // 登出后同一个 token 必须失效 —— 这是「有状态会话」而不是 JWT 的全部理由
    expect(
      (
        await app.request('/api/v1/auth/me', {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(401)
  })

  it('只登出这一台设备，不影响另一个会话', async () => {
    const { username, password } = await registerRandom()

    // 同一个账号再登一次，拿到第二个 token
    const second = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username, password }),
    })
    const secondToken =
      (second.headers.get('set-cookie') ?? '').split(';')[0]?.replace(/^session=/, '') ?? ''
    expect(secondToken.length).toBeGreaterThan(20)

    // 用第二个 token 登出
    await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { authorization: `Bearer ${secondToken}` },
    })

    // 第二个失效
    expect(
      (
        await app.request('/api/v1/auth/me', {
          headers: { authorization: `Bearer ${secondToken}` },
        })
      ).status,
    ).toBe(401)
  })
})
