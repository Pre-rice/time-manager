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
 * ⚠️ **P1-C 期间的状态**：服务端业务路由由并行的 P1-B 实现。本文件已经写好并在用，
 * 但 P1-C 的界面当前跑在**假数据源**上（`src/data/mock/`，切换点见
 * `src/data/source.ts`）。
 *
 * 这不是「先手写一份请求/响应类型，以后再替换」——**类型始终由 RPC 推导**，
 * 假数据实现的是同一个 `RawApiClient` 接口（见 `src/data/http/rawApiClient.ts`）。
 * B 线就绪后只换数据源实现，本文件一个字都不用改。
 *
 * ── base URL 为什么是编译期可选、且默认不设 ────────────────────────────────
 * 三端对 `/api` 这个相对路径的支持不同：
 *   - **Web 开发期**：页面来源是 `localhost:5173`，`/api` 由 Vite 代理转发到
 *     后端 3000。**必须保持相对路径**，设成绝对地址反而会绕过代理、撞上 CORS。
 *   - **Web 生产期**：与 API 同站子域，`/api` 由 Vercel 路由。同样是相对路径。
 *   - **Windows（Tauri）生产期**：页面从 `tauri://` 自定义协议加载，
 *     `/api` 会解析到那个协议上、**必然失败**。必须给绝对地址。
 *   - **Android（RN）**：不走这个模块（见文末）。
 *
 * 所以：**默认相对路径；只有桌面端发行构建时才设 `VITE_API_BASE`**。
 * 这样 `apps/web` 只有一个构建管线，desktop 复用它、不另建一套前端
 * （符合 ARCHITECTURE.md「Tauri 2 复用 Web 代码打包」）。
 *
 * 设置方式：
 *   - Web 开发 / 构建：什么都不做（保持相对路径）
 *   - 桌面发行构建：构建前设 `VITE_API_BASE=https://api.你的域名`
 */
declare global {
  interface Window {
    /** 由外壳注入的 API 基地址（当前实现未使用，保留给将来需要运行时注入的场景） */
    __TM_API_BASE__?: string
  }
}

/**
 * API 基地址 —— **只能是「源」，不能再带 `/api`**。
 *
 * ## ⚠️ 这里曾经多拼了一个 `/api`，导致前端**从来没连上过真后端**（2026-09-14 实测修掉）
 *
 * 路由类型 `AppRoutes` 的来源是服务端 `apps/server/src/routes/index.ts` 的
 * `.route('/api/v1', authRoutes)` —— **类型里已经带着 `/api/v1` 了**。
 * 所以 `hc<AppRoutes>(base)` 拼出来的路径是 `base + /api/v1/auth/me`。
 *
 * 原来的实现让 `base` 再带一个 `/api`，于是实际请求变成
 * **`/api/api/v1/auth/me` → 404**，界面上的表现是「接口不存在」。
 *
 * 为什么一直没人发现：**前端默认跑内置假数据**（`data/source.ts` 的 `DEFAULT_SOURCE`），
 * 假数据源不走 HTTP；而所有测试（含 `contract-connectivity.test.ts`）验的都是**类型** ——
 * 类型对、运行时拼出来的路径错，只有真的用 `?source=http` 打开才会撞上。
 *
 * | 场景 | 基地址 | 最终路径 |
 * |---|---|---|
 * | 开发 / 浏览器 | `''`（相对路径） | `/api/v1/auth/me` → 由 Vite 代理转给 `:3000` |
 * | 桌面发行 | 只给「源」，例如 `https://api.xxx` | `https://api.xxx/api/v1/auth/me` |
 */
export function resolveApiBase(): string {
  const configured = import.meta.env.VITE_API_BASE
  if (typeof configured === 'string' && configured.length > 0) {
    // 只去掉结尾斜杠，**不追加 `/api`**（理由见上）
    return configured.replace(/\/+$/, '')
  }
  // 相对路径：什么都不加，让请求打到同源的 `/api/v1/...`，由 Vite 代理转发
  return ''
}

/**
 * `credentials: 'include'` 是**必需的**：Web 与桌面端的会话都走 httpOnly Cookie，
 * 不带上就每次都是 401（见 ARCHITECTURE.md 客户端节「鉴权与携带方式」）。
 * 桌面端的 WebView 有 cookie jar，同样适用。
 */
export const api = hc<AppRoutes>(resolveApiBase(), {
  init: {
    credentials: 'include',
  },
})

/** 供其他模块复用的导出 */
export type Api = typeof api

/**
 * ⚠️ Android（React Native）**不使用**这个模块。
 *
 * 原因：RN 没有 DOM，`import.meta.env` 与 Cookie 语义都不同；
 * 且已定案「移动端 UI 单独实现一份」，数据层也随之在 RN 侧单独接。
 * RN 端会在 `apps/mobile` 用 `EXPO_PUBLIC_API_URL` 构造自己的 hc 客户端，
 * **类型仍从 `AppRoutes` 推导**（这部分是共享的），
 * 只有 base 地址与凭据携带方式（Bearer 而非 Cookie）不同。
 */
