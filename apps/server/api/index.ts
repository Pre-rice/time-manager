import { getRequestListener } from '@hono/node-server'
import { waitUntil } from '@vercel/functions'
import { createApp, createDepsFromEnv } from '../src/app.js'

/**
 * Vercel 入口 —— 「入口层可替换」两个文件中的第一个。
 *
 * Node 请求适配与平台后台执行都只留在入口；业务服务不导入平台库。
 */
const app = createApp(
  createDepsFromEnv({
    background: waitUntil,
    authClientAddress: (request) => request.headers.get('x-vercel-forwarded-for') ?? undefined,
  }),
)
export default getRequestListener(app.fetch)
