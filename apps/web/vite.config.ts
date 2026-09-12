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
    watch: {
      /**
       * ⚠️ 忽略「原子替换」产生的临时目录。
       *
       * AI 的文件编辑工具在目标文件**旁边**建一个临时目录再做原子替换，形如：
       *   `src/styles/.tokens.ts.<pid>.<uuid>.tmpdir/tokens.ts.tmp`
       *   `src/domain/.time.ts.<pid>.<uuid>.tmpdir/time.ts.tmp`
       *
       * 文件监视器会去 watch 这些临时文件，而它们随即被删除/仍被占用 →
       * `Error: EBUSY: resource busy or locked, watch` →
       * **整个 Vite 进程以退出码 1 结束**（不是局部报错，是 dev server 直接挂掉）。
       *
       * 实测踩到两次，且**每次编辑都可能重现**。不忽略的后果很隐蔽：
       * 症状看起来像「dev server 自己关了」，排查成本远高于这一行配置。
       *
       * 三种写法都要有：`*.tmpdir/` 覆盖目录本身，`.*.tmpdir/` 覆盖隐藏目录
       * （编辑工具建的是点开头的），`*.tmp` 覆盖散落的临时文件。
       */
      ignored: ['**/*.tmpdir/**', '**/.*.tmpdir/**', '**/*.tmp'],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: false, // 保持 Host，避免后端按 Host 判断同站时误判
      },
    },
  },
})
