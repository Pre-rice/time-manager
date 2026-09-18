/**
 * eLearning（Canvas）模块 —— **对客户端安全的入口**。
 *
 * ⛔ 这里刻意**不** re-export `fetch.ts`：那一层走网络、带会话 cookie，
 * 只允许服务端 import（与 `fudan/index.ts` 同一条边界）。
 */

export * from './types.js'
export * from './parse.js'
