import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { readFileSync } from 'node:fs'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpsServer } from 'node:https'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp, createDepsFromEnv } from './app.js'
import { AgentAutomationsService } from './services/agent/automations.js'
import { AgentDevicesService } from './services/agent/devices.js'
import { FeishuInbox } from './services/feishu/inbox.js'
import { FeishuPoll } from './services/feishu/poll.js'
import { runInBackground } from './lib/background.js'
import { LocalWorkspaces } from './runner/localWorkspaces.js'
import { runnerServiceUrl } from './runner/client.js'

/**
 * 常驻服务器入口 —— 「入口层可替换」两个文件中的第二个。
 *
 * 可作为 Vercel 同源 API 的持久后端，业务逻辑不依赖平台专有 API。
 */
const port = Number(process.env.PORT ?? 3000)
const host = process.env['TIME_MANAGER_LISTEN_HOST']
const originToken = process.env['TIME_MANAGER_ORIGIN_TOKEN']
const tlsDirectory = process.env['TIME_MANAGER_ORIGIN_TLS']
if (Boolean(originToken) !== Boolean(tlsDirectory) || (originToken && originToken.length < 32))
  throw new Error('持久后端须同时配置 TLS 目录与至少 32 字符的转发密钥')
const digest = (value: string) => createHash('sha256').update(value).digest()
const originDigest = originToken ? digest(originToken) : null
const deps = createDepsFromEnv({
  dailySyncInProcess: true,
  ...(originDigest
    ? {
        authClientAddress: (request: Request) =>
          request.headers.get('x-tm-client-address') ?? undefined,
      }
    : {}),
})
const localOrigin = process.env['TIME_MANAGER_LOCAL_WEB_ORIGIN']
let localWorkspaces: LocalWorkspaces | undefined
if (localOrigin) {
  const origin = new URL(runnerServiceUrl(localOrigin))
  if (
    process.platform !== 'win32' ||
    origin.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  ) {
    throw new Error('本机目录选择仅支持 Windows 回环 HTTP 来源')
  }
  const runnerArgs = import.meta.url.endsWith('.ts')
    ? ['--import', 'tsx', fileURLToPath(new URL('../scripts/agent-runner.ts', import.meta.url))]
    : [fileURLToPath(new URL('./runner.js', import.meta.url))]
  localWorkspaces = new LocalWorkspaces(
    origin,
    new URL(`http://${origin.hostname}:${port}`).origin,
    resolve(process.env['TIME_MANAGER_HOME'] ?? join(homedir(), '.time-manager')),
    runnerArgs,
  )
  deps.localWorkspaces = localWorkspaces
}
const app = createApp(deps)

if (process.env.NODE_ENV === 'production') {
  const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url))
  // 缺少静态产物即启动失败，不能只起 API 却宣称 Web 可用。
  const index = readFileSync(new URL('../../web/dist/index.html', import.meta.url), 'utf8')
  app.get('*', async (c, next) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return c.notFound()
    return next()
  })
  app.get('*', serveStatic({ root: webRoot }))
  app.get('*', (c) => (c.req.path.includes('.') ? c.notFound() : c.html(index)))
}

// 大文件上传由执行租约与流式校验管理，不以Node默认的5分钟请求总时限中断。
const server = serve(
  {
    fetch: (request) => {
      const token = request.headers.get('x-tm-origin-token') ?? ''
      if (originDigest && !timingSafeEqual(digest(token), originDigest))
        return Response.json(
          { error: { code: 'forbidden', message: '持久后端拒绝直接访问' } },
          { status: 403 },
        )
      return app.fetch(request)
    },
    port,
    ...(host ? { hostname: host } : {}),
    ...(localWorkspaces
      ? { hostname: localWorkspaces.origin.hostname.replace(/^\[|\]$/g, '') }
      : {}),
    ...(tlsDirectory
      ? {
          createServer: createHttpsServer,
          serverOptions: {
            key: readFileSync(join(tlsDirectory, 'key.pem')),
            cert: readFileSync(join(tlsDirectory, 'cert.pem')),
            requestTimeout: 0,
            headersTimeout: 60_000,
          },
        }
      : { serverOptions: { requestTimeout: 0, headersTimeout: 60_000 } }),
  },
  (info) => {
    console.log(`[server] 监听 ${tlsDirectory ? 'https' : 'http'}://localhost:${info.port}`)
    if (localWorkspaces)
      runInBackground(deps, localWorkspaces.restore(new AgentDevicesService(deps)))
  },
)
server.once('close', () => {
  if (localWorkspaces) runInBackground(deps, localWorkspaces.close())
})

// 常驻入口负责唤起，资格与去重仍由数据库决定；无需网页保持打开。
let checking = false
const checkAutomations = () => {
  if (checking) return
  checking = true
  runInBackground(
    deps,
    new AgentAutomationsService(deps).maintain().finally(() => {
      checking = false
    }),
  )
}
checkAutomations()
setInterval(checkAutomations, 30_000).unref()

if (deps.env.FEISHU_APP_ID && deps.env.FEISHU_APP_SECRET) {
  const poll = new FeishuPoll(deps)
  const inbox = new FeishuInbox(deps)
  let processing = false
  const checkInbox = () => {
    if (processing) return
    processing = true
    runInBackground(deps, inbox.tick().finally(() => { processing = false }))
  }
  let polling = false
  const checkFeishu = () => {
    if (polling) return
    polling = true
    runInBackground(deps, poll.tick().then(checkInbox).finally(() => { polling = false }))
  }
  checkFeishu()
  setInterval(checkInbox, 30_000).unref()
  setInterval(checkFeishu, 5 * 60_000).unref()
}
