import { serve } from '@hono/node-server'
import { createApp } from './app.js'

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
const app = createApp()

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[server] 监听 http://localhost:${info.port}`)
})
