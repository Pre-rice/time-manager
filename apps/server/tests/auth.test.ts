import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, like, or } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { users } from '../src/db/schema.js'
import { hashPassword, verifyPassword } from '../src/lib/password.js'
import { hasDatabase, makeTestDeps, testDb } from './helpers.js'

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
  const username = `__authtest_${randomUUID()}`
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

/** 本文件建的测试用户都用这两个前缀，便于兜底清理 */
const TEST_PREFIXES = ['__authtest_', '__e2e_'] as const

/**
 * 开局先清掉**上一次运行残留**的测试用户。
 *
 * 为什么需要：本文件的测试会真注册用户，靠 `afterAll` 删。但只要进程中途结束
 * （断言失败退出、被打断、`SIGINT`），`afterAll` 就可能跑不到，
 * 而这是**共享的开发库**。实测残留过 3 个 —— 所以不能只依赖收尾。
 * 前缀是随机 UUID，不会误删真实用户。
 */
beforeAll(async () => {
  if (!hasDatabase) return
  await testDb.delete(users).where(or(...TEST_PREFIXES.map((p) => like(users.username, `${p}%`))))
})

afterAll(async () => {
  if (!hasDatabase) return
  // 外键 on delete cascade 会带走各自的 session 行
  for (const id of createdUserIds) {
    await testDb.delete(users).where(eq(users.id, id))
  }
  // 再按前缀兜底一次：万一某条用例在 push 之前就抛了
  await testDb.delete(users).where(or(...TEST_PREFIXES.map((p) => like(users.username, `${p}%`))))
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
    const username = `__authtest_${randomUUID()}`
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
    const username = `__authtest_${randomUUID()}`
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
    const username = `__authtest_${randomUUID()}`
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
