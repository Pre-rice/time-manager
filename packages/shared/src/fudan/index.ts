/**
 * 复旦教务抓取模块 —— **对客户端安全的入口**。
 *
 * ⛔ **这里刻意不 re-export `fetch.ts`。**
 *
 * `packages/shared` 会被 web / mobile 打进客户端 bundle。本目录下：
 *
 * | 文件 | 能在哪跑 | 为什么 |
 * |---|---|---|
 * | `types.ts` / `errors.ts` / `time.ts` | 浏览器 / RN / Node | 纯类型、纯函数、纯数据 |
 * | `parse/**` | 浏览器 / RN / Node | 纯函数：字符串进、结构化数据出 |
 * | `rsa.ts` | 浏览器 / RN / Node | 纯函数：PKCS#1 v1.5 加密（`auth.ts` 用） |
 * | `auth.ts` / `fetch.ts` | **只有服务端** | 走网络、带凭据；被客户端 import 会把凭据链路带过去 |
 *
 * 所以服务端要抓取时，从 `@tm/shared/fudan/fetch` 单独导入。
 * 这条边界靠导出结构约束，不引 `server-only` 之类的新依赖
 * （依赖越少，三端解析图越简单）。
 */

export * from './types.js'
export * from './errors.js'
export * from './time.js'
export * from './parse/course-table-page.js'
export * from './parse/print-data.js'
export * from './parse/lesson.js'
