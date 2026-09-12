import { createApp } from '../src/app.js'

/**
 * Vercel 入口 —— 「入口层可替换」两个文件中的第一个。
 *
 * Vercel 的 Node.js 运行时要求默认导出一个 fetch 风格的 handler。
 * 业务代码本身不知道 Vercel 的存在，它只认 `createApp()` 返回的 Hono 实例。
 */
export default createApp()
