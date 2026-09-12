import { hc } from 'hono/client'
import type { AppRoutes } from 'server/routes'

/**
 * API 客户端 —— 类型从**服务端路由**推导，客户端不手写任何请求/响应类型。
 *
 * 这就是「类型真相源」的落点（见 ARCHITECTURE.md 客户端节）：
 * 服务端改一个字段，这里立刻编译报错，而不是等到运行时。
 *
 * ⚠️ 这里的 `import type` 是**纯类型导入**，编译后被完全擦除，
 * 不会把服务端代码（Node 专有 API）打进浏览器 bundle。
 * 代价：web 的 typecheck 依赖 apps/server 的类型可见。这是 Hono RPC 模式的
 * 固有耦合，已作为已知取舍记录。
 *
 * base 用**相对路径** `/api`：
 *   - 开发期由 Vite 代理转发到 localhost:3000
 *   - 生产期由 Vercel rewrite 转到函数
 * 两端行为一致，客户端代码不需要区分环境。
 *
 * `credentials: 'include'` 是**必需的**：Web 端会话走 httpOnly Cookie，
 * 不带上就每次都是 401（见 ARCHITECTURE.md 客户端节「鉴权与携带方式」）。
 */
export const api = hc<AppRoutes>('/api', {
  init: {
    credentials: 'include',
  },
})

/** 供其他模块复用的导出 */
export type Api = typeof api
