import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { waitUntil } from '@vercel/functions'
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
    const health = await fetch(`${base}/api/v1/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok' })
    const unknown = await fetch(`${base}/api/missing`)
    expect(unknown.status).toBe(404)
    expect(unknown.headers.get('content-type')).toContain('application/json')
  })

  it('JSON 请求体经真实 HTTP 流到服务层，写入可重读', async () => {
    const response = await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({ title: '平台入口 HTTP 写入测试' }),
    })
    expect(response.status).toBe(200)
    const read = await fetch(`${base}/api/v1/tasks`, { headers: actor.headers })
    const body = (await read.json()) as { tasks: { title: string }[] }
    expect(body.tasks.some((task) => task.title === '平台入口 HTTP 写入测试')).toBe(true)
  })

  it('响应后任务交给 waitUntil，最终失败状态与原因可以读取', async () => {
    const accepted = await fetch(`${base}/api/v1/sync/fudan`, {
      method: 'POST',
      headers: actor.headers,
    })
    expect(await accepted.json()).toMatchObject({ status: 'running', alreadyRunning: false })
    expect(waitUntil).toHaveBeenCalled()
    await flushBackground()
    const response = await fetch(`${base}/api/v1/sync/status`, { headers: actor.headers })
    expect(await response.json()).toMatchObject({
      running: false,
      lastRun: { status: 'failed' },
      failures: [
        expect.objectContaining({ stage: 'auth', message: expect.stringContaining('凭据') }),
      ],
    })
  })
})
