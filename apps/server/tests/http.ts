import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'

export async function listenForFetch(handler: RequestListener) {
  const server = createServer(handler)
  for (let attempt = 1; ; attempt++) {
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试服务未绑定 TCP 端口')
    const origin = `http://127.0.0.1:${address.port}`
    try {
      // Windows 分配的动态端口可能被 Fetch 禁用。
      const response = await fetch(origin, { method: 'OPTIONS', signal: AbortSignal.timeout(2000) })
      await response.body?.cancel()
      return { server, origin }
    } catch (error) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (
        attempt >= 5 ||
        !(
          error instanceof Error &&
          error.cause instanceof Error &&
          error.cause.message === 'bad port'
        )
      ) {
        throw error
      }
    }
  }
}
