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
       *
       * ── ⚠️ 2026-09-17 补记：改动**漏通知**时，dev server 会一直发旧代码 ──────
       *
       * 症状（实测踩到，排查了很久，不是代码 bug）：
       *   设置页「凭据」那一行永远显示「没能取到凭据状态（无法连接服务端）」，
       *   点重试也没用，而**直连 3000、经 5173 代理、在页面里手写 fetch 全都是 200**。
       *   最要命的是失败态下「录入凭据」按钮不出现，用户没地方填凭据。
       *
       * 真因：`src/data/http/httpApiClient.ts` 追加了三个凭据方法（`fudanCredentialStatus`
       * / `putFudanCredential` / `deleteFudanCredential`）之后，**这个 Vite 进程没有收到
       * 那次变更**，模块图里一直是变更前那一份。旧那份里 `createHttpApiClient()`
       * 返回的对象**没有**这三个方法，而 `DataSource` 接口（`src/data/types.ts`）要求有 ——
       * 于是 `queryClient.loadCredential()` 在 `fetch` **之前**就抛
       * `TypeError: source.fudanCredentialStatus is not a function`，
       * 被 `toLoadError()` 的兜底翻译成人话「无法连接服务端」。请求自然一次都没发出去。
       *
       * **为什么只有「凭据」这一段坏**：旧模块里 events / tasks / goals /
       * calendar-markers / sync / auth 的方法**都在**，缺的只有最后追加的那三个 ——
       * 所以别的请求全部正常、路径也对，只有 `GET /api/v1/credentials/fudan`
       * 从来没出现在网络面板里。这正是它看起来像「hc 客户端坏了」的原因。
       *
       * 判别（下次遇到「磁盘上的代码是对的、运行时却像少了一块」）：
       *   `curl http://localhost:5173/src/data/http/httpApiClient.ts`
       *   返回体末尾内联着 base64 的 sourcemap，解出来跟磁盘文件对一下 ——
       *   不一致就是这里说的「旧模块」，跟业务代码无关。
       *
       * 恢复：**让 Vite 重新读一遍**。改一下本文件（Vite 会重启 dev server），
       * 或者直接重启 `pnpm --filter web dev`；只刷新浏览器**没用**（旧模块在
       * 服务端内存里，服务端对同一个 URL 连 `304` 都照旧回）。
       *
       * ── ⚠️ 2026-09-18 补记：**改 `packages/shared` 之后同样会这样** ──────────
       *
       * 症状（实测，排查了很久）：eLearning 的作业同步成功、库里 9 条待办都在、
       * 直接用 curl 打 `/api/v1/tasks` 也是 **200**，但界面上的待办页一直显示
       * 「刷新失败，下面显示的是本地缓存 … 无法连接服务端」，**刷新浏览器也没用**。
       *
       * 真因：`packages/shared/src/contracts` 里给 `RECORD_SOURCES` 加了 `elearning`，
       * 但 **dev server 发出去的仍是改动前那一份**（`["manual","fudan","feishu"]`）。
       * 于是客户端拿 zod 校验服务端返回的行时炸在 `source` 上，而那个错**不是**
       * `ApiRequestError`，被 `toLoadError` 兜底成「无法连接服务端」——
       * 看起来像「连不上后端」，实际上请求是 200。
       *
       * 本 dev server 的 root 是 `apps/web`，**`packages/shared` 在它外面**；
       * 所以改 shared 的源码不会让这里的模块图失效。判别方法：
       *   `curl "http://localhost:5173/@fs/<绝对路径>/packages/shared/src/contracts/index.ts"`
       * 看服务端发出的那份里 `RECORD_SOURCES` 是不是最新取值 —— 跟磁盘上的对一下就知道了。
       *
       * 恢复：同样是**重启 dev server**（改本文件或重跑 `pnpm --filter web dev`）。
       * **改完 shared 就重启一次 web dev server**，这条以后当规矩。
       *
       * ⚠️ 同一天又踩了一次（给「当前学期」加 `GET /api/v1/semester/current` 时）：
       * 症状一模一样 —— 接口 `curl` 是 200、界面却报错。**改完 shared 必须重启**，
       * 别指望刷新浏览器。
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
