import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { waitUntil } from '@vercel/functions'
import { request } from 'undici'
import {
  collectBackground,
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  type TestActor,
} from './helpers.js'

vi.mock('@vercel/functions', () => ({
  waitUntil: vi.fn((task: Promise<unknown>) => collectBackground(task)),
}))

describe.skipIf(!hasDatabase)('Vercel 入口的 Node HTTP 适配（本机运行时替身）', () => {
  let server: Server
  let base: string
  let actor: TestActor

  beforeAll(async () => {
    actor = await createTestActor()
    const { default: handler } = await import('../api/index.js')
    server = createServer(handler)
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('测试 HTTP 端口不可用')
    base = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    await flushBackground()
    if (server !== undefined)
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    if (actor !== undefined) await deleteTestActor(actor)
  })

  it('根入口能接收 Node 请求并返回健康检查与 API 404', async () => {
    // 本机随机监听端口可能落在浏览器的禁用列表内；这里验证的是 Node HTTP 入口。
    const health = await request(`${base}/api/v1/health`)
    expect(await health.body.json()).toMatchObject({ status: 'ok' })
    expect(health.statusCode).toBe(200)
    const unknown = await request(`${base}/api/missing`)
    await unknown.body.dump()
    expect(unknown.statusCode).toBe(404)
    expect(unknown.headers['content-type']).toContain('application/json')
  })

  it('JSON 请求体经真实 HTTP 流到服务层，写入可重读', async () => {
    const response = await request(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({ title: '平台入口 HTTP 写入测试' }),
    })
    await response.body.dump()
    expect(response.statusCode).toBe(200)
    const read = await request(`${base}/api/v1/tasks`, { headers: actor.headers })
    const body = (await read.body.json()) as { tasks: { title: string }[] }
    expect(body.tasks.some((task) => task.title === '平台入口 HTTP 写入测试')).toBe(true)
  })

  it('响应后任务交给 waitUntil，最终失败状态与原因可以读取', async () => {
    const accepted = await request(`${base}/api/v1/sync/fudan`, {
      method: 'POST',
      headers: actor.headers,
    })
    expect(await accepted.body.json()).toMatchObject({ status: 'running', alreadyRunning: false })
    expect(waitUntil).toHaveBeenCalled()
    await flushBackground()
    const response = await request(`${base}/api/v1/sync/status`, { headers: actor.headers })
    expect(await response.body.json()).toMatchObject({
      running: false,
      lastRun: { status: 'failed' },
      failures: [
        expect.objectContaining({ stage: 'auth', message: expect.stringContaining('凭据') }),
      ],
    })
  })
})
