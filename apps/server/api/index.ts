import { getRequestListener } from '@hono/node-server'
import { waitUntil } from '@vercel/functions'
import { Agent } from 'undici'
import { createApp, createDepsFromEnv } from '../src/app.js'

/**
 * Vercel 入口 —— 「入口层可替换」两个文件中的第一个。
 *
 * Node 请求适配与平台后台执行都只留在入口；业务服务不导入平台库。
 */
const originUrl = process.env['TIME_MANAGER_ORIGIN_URL']

function originFetch(address: string) {
  const origin = new URL(address)
  const token = process.env['TIME_MANAGER_ORIGIN_TOKEN']
  const ca = process.env['TIME_MANAGER_ORIGIN_CA']
  if (
    origin.protocol !== 'https:' ||
    origin.href !== `${origin.origin}/` ||
    !ca ||
    !token ||
    token.length < 32
  )
    throw new Error('持久后端须配置 HTTPS 地址、证书及转发密钥')
  const dispatcher = new Agent({ connect: { ca: Buffer.from(ca, 'base64') } })
  const hopHeaders = [
    'connection',
    'host',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ]
  const removeHopHeaders = (headers: Headers) => {
    const connection =
      headers
        .get('connection')
        ?.split(',')
        .map((name) => name.trim()) ?? []
    for (const name of [...hopHeaders, ...connection]) if (name) headers.delete(name)
  }
  return async (request: Request): Promise<Response> => {
    const { pathname, search } = new URL(request.url)
    const destination = new URL(origin)
    destination.pathname = pathname
    destination.search = search
    const headers = new Headers(request.headers)
    const clientAddress = headers.get('x-vercel-forwarded-for')
    removeHopHeaders(headers)
    headers.delete('x-tm-client-address')
    if (clientAddress) headers.set('x-tm-client-address', clientAddress)
    headers.set('x-tm-origin-token', token)
    headers.set('accept-encoding', 'identity')
    try {
      const response = await fetch(destination, {
        method: request.method,
        headers,
        body: request.body,
        duplex: 'half',
        dispatcher,
        redirect: 'manual',
        signal: request.signal,
      } as unknown as RequestInit)
      const outgoing = new Headers(response.headers)
      removeHopHeaders(outgoing)
      if (outgoing.has('content-encoding')) {
        outgoing.delete('content-encoding')
        outgoing.delete('content-length')
      }
      return new Response(response.body, { status: response.status, headers: outgoing })
    } catch (cause) {
      console.error('[server] 持久后端请求失败:', cause)
      return Response.json(
        { error: { code: 'origin_unavailable', message: '无法连接应用后端' } },
        { status: 502 },
      )
    }
  }
}

export default getRequestListener(
  originUrl
    ? originFetch(originUrl)
    : createApp(
        createDepsFromEnv({
          background: waitUntil,
          authClientAddress: (request) =>
            request.headers.get('x-vercel-forwarded-for') ?? undefined,
        }),
      ).fetch,
)
