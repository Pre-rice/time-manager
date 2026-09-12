import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Web 端构建配置。
 *
 * ── 关键设计：开发期用代理，消除 CORS 与跨端口问题 ──────────────────────────
 * 浏览器只跟 `localhost:5173` 说话，`/api/*` 由 Vite 代理转发到后端 3000。
 * 带来三个好处：
 *   1. **不需要开 CORS**（请求在浏览器看来是同源的）
 *   2. **不需要 `VITE_API_URL`**（客户端始终用相对路径 `/api`）
 *   3. **与生产行为一致** —— 生产环境 Web 与 API 同站子域，`/api/*` 由
 *      Vercel 的 rewrite 转到函数，客户端代码一个字都不用改
 *
 * 反过来说：`localhost:5173` 与 `localhost:3000` 虽然是「同站」（注册域相同），
 * 却是「跨源」（端口不同），而 **Cookie 看的是同站、CORS 看的是同源** ——
 * 这正是开发期 Cookie 容易莫名其妙带不上的原因。用代理可以绕开整个问题。
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: false, // 保持 Host，避免后端按 Host 判断同站时误判
      },
    },
  },
})
