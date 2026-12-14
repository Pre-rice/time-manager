import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { z } from 'zod'
import type { LocalReviewGrant } from '@tm/shared/contracts'

const targetSchema = z.strictObject({
  workspace: z.object({ id: z.uuid(), path: z.string().min(1).max(2_000) }),
  path: z.string().min(1).max(4_000),
  size: z.number().int().nonnegative().safe(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
type ReviewTarget = z.infer<typeof targetSchema>
const sign = (key: string, payload: string) =>
  createHmac('sha256', key).update(payload).digest('hex')
const portFor = (deviceId: string) => 49152 + (Number.parseInt(deviceId.slice(-4), 16) % 16384)

export function reviewDeviceKey(credentialHash: string, secret: string) {
  return sign(secret, `local-review:v1:${credentialHash}`)
}

export function reviewGrant(deviceId: string, key: string, target: ReviewTarget): LocalReviewGrant {
  const payload = Buffer.from(JSON.stringify(target)).toString('base64url')
  return { port: portFor(deviceId), ticket: `${payload}.${sign(key, payload)}` }
}

export async function listenForReviewFiles(
  deviceId: string,
  origins: string[],
  key: string,
  open: (target: ReviewTarget) => Promise<void>,
) {
  const port = portFor(deviceId)
  const server = createServer(async (request, response) => {
    const { headers, method, url } = request
    if (
      headers.host !== `127.0.0.1:${port}` ||
      !headers.origin ||
      !origins.includes(headers.origin) ||
      url !== '/review-pdf'
    ) {
      response.writeHead(403).end()
      return
    }
    response.setHeader('Access-Control-Allow-Origin', headers.origin)
    response.setHeader('Vary', 'Origin')
    response.setHeader('Cache-Control', 'no-store')
    if (method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'POST')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      if (headers['access-control-request-private-network'] === 'true')
        response.setHeader('Access-Control-Allow-Private-Network', 'true')
      response.writeHead(204).end()
      return
    }
    if (method !== 'POST' || headers['content-type'] !== 'application/json') {
      response.writeHead(405).end()
      return
    }
    const fail = (status: number, message: string) =>
      response
        .writeHead(status, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ message }))
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 24_100) {
          fail(413, '审核凭据过长')
          return
        }
        chunks.push(chunk)
      }
      const body = z
        .object({ ticket: z.string() })
        .safeParse(JSON.parse(Buffer.concat(chunks).toString()))
      const parts = body.success && /^([\w-]+)\.([a-f0-9]{64})$/.exec(body.data.ticket)
      if (!parts || !timingSafeEqual(Buffer.from(sign(key, parts[1]!)), Buffer.from(parts[2]!))) {
        fail(403, '此文件未由本机发布，请在原设备打开')
        return
      }
      const target = targetSchema.parse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()))
      await open(target)
      response.writeHead(204).end()
    } catch (cause) {
      fail(409, cause instanceof Error ? cause.message : '本机未能打开 PDF')
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return () => {
    server.close()
    server.closeAllConnections()
  }
}
