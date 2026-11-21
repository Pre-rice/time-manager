import { once } from 'node:events'
import { request, type Server } from 'node:http'
import { describe, expect, it, vi } from 'vitest'

let server: Server | undefined

vi.mock('@hono/node-server', async (importOriginal) => {
  const original = await importOriginal<typeof import('@hono/node-server')>()
  return {
    ...original,
    serve: (options: Parameters<typeof original.serve>[0]) => {
      server = original.serve({ ...options, port: 0, hostname: '127.0.0.1' }) as Server
      return server
    },
  }
})
vi.mock('../src/app.js', () => ({
  createDepsFromEnv: () => ({}),
  createApp: () => ({
    fetch: async (incoming: Request) =>
      Response.json({ size: (await incoming.arrayBuffer()).byteLength }),
  }),
}))
vi.mock('../src/services/agent/automations.js', () => ({
  AgentAutomationsService: class {
    async tick() {}
  },
}))
vi.mock('../src/services/agent/tasks.js', () => ({
  AgentTasksService: class {
    async wakeSchoolTools() {}
  },
}))

describe('常驻入口的文件传输边界', () => {
  it('启动时取消请求正文固定总时限，保留请求头限制，真实分块请求可完整读取', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    try {
      await import('../src/serve.js')
      if (!server) throw new Error('入口未建立HTTP服务')
      if (!server.listening) await once(server, 'listening')
      expect(server.requestTimeout).toBe(0)
      expect(server.headersTimeout).toBe(60_000)
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('测试监听地址无效')
      const upload = request(`http://127.0.0.1:${address.port}/upload`, { method: 'POST' })
      const received = once(upload, 'response')
      upload.write(Buffer.alloc(65_536))
      await new Promise<void>((resolve) => setImmediate(resolve))
      upload.end(Buffer.alloc(17))
      const [response] = await received
      expect(response.statusCode).toBe(200)
      let body = ''
      for await (const chunk of response) body += chunk
      expect(JSON.parse(body)).toEqual({ size: 65_553 })
    } finally {
      for (const result of interval.mock.results)
        if (result.type === 'return') clearInterval(result.value)
      interval.mockRestore()
      if (server)
        await new Promise<void>((resolve, reject) => {
          server!.close((error) => (error ? reject(error) : resolve()))
          server!.closeAllConnections()
        })
    }
  })
})
