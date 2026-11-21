import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp, createDepsFromEnv } from './app.js'
import { AgentAutomationsService } from './services/agent/automations.js'
import { AgentDevicesService } from './services/agent/devices.js'
import { AgentTasksService } from './services/agent/tasks.js'
import { AgentSchoolSubmissions } from './services/agent/schoolSubmissions.js'
import { runInBackground } from './lib/background.js'
import { LocalWorkspaces } from './runner/localWorkspaces.js'
import { runnerServiceUrl } from './runner/client.js'

/**
 * 常驻服务器入口 —— 「入口层可替换」两个文件中的第二个。
 *
 * 实际部署只有 Vercel 一条路（见 ARCHITECTURE.md）。这个文件的存在
 * 是为了保证业务代码**不依赖** Vercel 专有 API：只要这里还能起，
 * 就说明「随时搬到常驻服务器」的能力还在。
 *
 * 生产环境不写服务器部署文档或脚本 —— 这是已定案的范围限制。
 */
const port = Number(process.env.PORT ?? 3000)
const deps = createDepsFromEnv()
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
    fetch: app.fetch,
    port,
    ...(localWorkspaces
      ? { hostname: localWorkspaces.origin.hostname.replace(/^\[|\]$/g, '') }
      : {}),
    serverOptions: { requestTimeout: 0, headersTimeout: 60_000 },
  },
  (info) => {
    console.log(`[server] 监听 http://localhost:${info.port}`)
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
    (async () => {
      await new AgentTasksService(deps).wakeSchoolTools()
      await new AgentSchoolSubmissions(deps).recover()
      await new AgentAutomationsService(deps).tick()
    })().finally(() => {
      checking = false
    }),
  )
}
checkAutomations()
setInterval(checkAutomations, 30_000).unref()
