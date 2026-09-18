/**
 * Android 端 API 客户端 —— 与 `apps/web` 的客户端**类型同源、实现不同**。
 *
 * 为什么不用 web 那个：RN 没有 DOM，
 *   1. 没有「页面来源」→ 必须用**绝对地址**（`/api` 解析不了）
 *   2. 没有 Cookie jar 的 httpOnly 语义 → 凭据走 `Authorization: Bearer`
 *      （token 存 expo-secure-store，见 ARCHITECTURE.md 客户端节）
 * 且已定案「移动端 UI 单独实现一份」，数据层也随之单独接。
 *
 * 但**类型仍从服务端路由推导** —— 这一点是共享的，也是全栈 TypeScript 的收益所在。
 * 服务端改字段，这里同样编译报错。
 *
 * ⚠️ P0 范围：只到「基地址解析 + 客户端构造 + 类型连通」。
 *    token 存储（expo-secure-store）与 `Authorization: Bearer` 的注入在 P1-D 实现。
 */
import { hc } from 'hono/client'
import type { AppRoutes } from 'server/routes'

/**
 * API 基地址。
 *
 * ⚠️ 真机调试时**不能用 localhost** —— 那指的是手机自己，不是你的电脑。
 * 两种做法（见 docs/PROGRESS.md「怎么跑起来」的地址表）：
 *   1. 用电脑的局域网 IP，例：EXPO_PUBLIC_API_URL=http://192.168.1.5:3000
 *   2. 跑 `adb reverse tcp:3000 tcp:3000` 后仍可用 localhost
 *
 * 未配置时**立即抛错**，不静默退回一个连不上的默认值 ——
 * 那样只会得到「网络请求失败」这种无法定位的现象。
 */
export function resolveApiBase(): string {
  const configured = process.env.EXPO_PUBLIC_API_URL
  if (typeof configured !== 'string' || configured.length === 0) {
    throw new Error(
      '缺少 EXPO_PUBLIC_API_URL。请在 .env 中设置（真机调试用电脑的局域网 IP，不要用 localhost）。',
    )
  }
  return `${configured.replace(/\/+$/, '')}/api`
}

/**
 * **延迟创建**客户端，不在模块加载时创建。
 *
 * 理由是配置缺失要报错、但不该在**导入模块**时就炸 ——
 * 否则测试连导入它都做不到。放到第一次真正发请求时校验更合理。
 *
 * `credentials: 'omit'` 是刻意的：移动端不用 Cookie，凭据走 Bearer。
 * 这是与 Web 端的**契约差异**，不是遗漏。
 */
let cached: ReturnType<typeof hc<AppRoutes>> | null = null

export function getApi(): ReturnType<typeof hc<AppRoutes>> {
  if (cached === null) {
    cached = hc<AppRoutes>(resolveApiBase(), {
      init: { credentials: 'omit' },
    })
  }
  return cached
}
