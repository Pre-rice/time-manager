import { describe, expect, it } from 'vitest'
import { createBusinessTimeZone } from '@tm/shared'
import { createApp } from '../src/app.js'
import type { AppDeps } from '../src/types.js'
import type { Database } from '../src/db/client.js'
import type { Env } from '../src/env.js'

/**
 * P0 用**假 db**，不引入 testcontainers（已定案 D10）。
 * 健康检查不碰数据库，所以这里给一个「一被调用就报错」的假对象 ——
 * 如果健康检查意外查了库，测试会立刻失败而不是悄悄通过。
 */
const forbiddenDb = new Proxy(
  {},
  {
    get(_target, prop) {
      throw new Error(`健康检查不应触碰数据库，却访问了 db.${String(prop)}`)
    },
  },
) as Database

const testEnv: Env = Object.freeze({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  SESSION_SECRET: 'x'.repeat(32),
  CREDENTIAL_MASTER_KEY: 'y'.repeat(32),
  APP_TIMEZONE: 'Asia/Shanghai',
  PUBLIC_BASE_URL: 'http://localhost:3000',
  WEB_BASE_URL: 'http://localhost:5173',
})

function makeApp(overrides: Partial<AppDeps> = {}) {
  return createApp({
    db: forbiddenDb,
    env: testEnv,
    tz: createBusinessTimeZone(testEnv.APP_TIMEZONE),
    ...overrides,
  })
}

describe('GET /api/v1/health', () => {
  it('返回 200 与约定的形状', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/health')

    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body['status']).toBe('ok')
    expect(typeof body['now']).toBe('string')
  })

  it('now 是合法 ISO 时间，且与当前时刻接近', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/health')
    const body = (await res.json()) as { now: string }

    const parsed = new Date(body.now)
    expect(Number.isNaN(parsed.getTime())).toBe(false)
    expect(Math.abs(Date.now() - parsed.getTime())).toBeLessThan(10_000)
  })

  it('回报业务时区 —— 客户端据此换算日期，不自己猜', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/health')
    const body = (await res.json()) as { timezone: string }
    expect(body.timezone).toBe('Asia/Shanghai')
  })

  it('不触碰数据库（假 db 被访问会抛错，此测试通过即证明没碰）', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/health')
    expect(res.status).toBe(200)
  })
})

describe('未知路径', () => {
  it('返回 404 与统一错误形状', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/nope')

    expect(res.status).toBe(404)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('not_found')
  })
})

describe('鉴权中间件 —— 无凭据一律 401', () => {
  it('无任何凭据时 /auth/me 返回 401', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/me')

    expect(res.status).toBe(401)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('unauthorized')
  })

  it('Authorization 头不是合法 Bearer 时返回 401，且不回退到 Cookie', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/me', {
      headers: {
        // 头写错了：没有 "Bearer " 前缀
        authorization: 'token-abc',
        // 同时带一个看起来合法的 cookie，验证不会「悄悄靠 cookie 成功」
        cookie: 'session=token-abc',
      },
    })
    expect(res.status).toBe(401)
  })

  it('/auth/logout 同样需要鉴权', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/logout', { method: 'POST' })
    expect(res.status).toBe(401)
  })
})

describe('请求校验 —— 不合契约即 400，且逐条列出问题', () => {
  it('登录缺字段时返回 400 与 issue 列表', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: '' }),
    })

    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; details: unknown[] }
    }
    expect(body.error.code).toBe('validation_failed')
    expect(Array.isArray(body.error.details)).toBe(true)
    // 两个字段都缺/为空，应该有至少两条 issue —— 说明不是笼统报一句
    expect(body.error.details.length).toBeGreaterThanOrEqual(2)
  })

  /**
   * 这一条验的是「**校验发生在服务层之前**」——不合契约的请求不该进到
   * `services/auth.ts` 里再被拒。
   *
   * ⚠️ 2026-09-14 换过输入：原来用的是 `password: 'short'`（赌 `min(8)`），
   * 而长度下限已按用户定案从契约里删掉 —— 短密码现在是**合法**的，
   * 再用它就变成赌「服务能连上数据库」了，覆盖点会悄悄变味。
   * 现在换成 **257 位密码**：`max(256)` 还在（那是防滥用，不是密码策略），
   * 所以它仍然必然被契约挡在服务层之外，这条用例的**目的一个字没变**。
   */
  it('密码超过 256 位时返回 400，且逐条列出问题（校验在服务层之前）', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'someone', password: 'p'.repeat(257) }),
    })

    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; details: unknown[] }
    }
    expect(body.error.code).toBe('validation_failed')
    // 逐条 issue 里要指名是**密码**这个字段，不是笼统报一句
    expect(JSON.stringify(body.error.details)).toContain('password')
  })

  it('请求体不是合法 JSON 时返回 400，而不是 500', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    })
    expect(res.status).toBe(400)
  })

  /**
   * 这条曾经断言的是 **P0 的占位桩**（返回全零 UUID +
   * `P0-PLACEHOLDER-NOT-IMPLEMENTED`）。登录已实现真实逻辑，所以那条断言
   * **本该失败**，已改为断言真实行为。
   *
   * 这里刻意只断言「不是占位桩」这一层，**不断言 401/200**：
   * 本文件用的是假 db（见文件头），而真实登录要查库。
   * 「密码对不对」由 `tests/auth.test.ts`（连真实库）负责。
   */
  it('登录不再是占位桩 —— 服务端不会凭空返回一个"成功"的用户', async () => {
    const app = makeApp()
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'someone', password: 'a-valid-password' }),
    })

    // 假 db 上查不到用户，所以断言的是「没有假装成功」：
    // 要么 401（查到了但凭据不对 / 查不到），要么 500（假 db 被触碰）。
    // 绝不可能是 200 + 一个编造的用户 —— 那正是 P0 桩的行为，也是铁律禁止的。
    expect(res.status).not.toBe(200)
    const text = await res.text()
    expect(text).not.toContain('P0-PLACEHOLDER-NOT-IMPLEMENTED')
  })
})
