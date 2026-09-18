/**
 * 共享数据层 —— **UI 两套、数据层一套**（`docs/drafts/客户端主干与鉴权设计.md` §2.1）。
 *
 * ## 为什么要独立成一层
 *
 * 旧项目的病根就是数据层重复：同一字段（截止时间）在 **4 个地方**各解析一遍，
 * 格式假设不一致；待办表单 2 份、删除弹窗 3 份。P1 并行开工时，因为
 * `packages/shared` 的所有权归主对话，web 与 mobile **各写了一份**数据层 ——
 * 正是那个形态。这里把它收敛掉。
 *
 * ## 分层边界（**哪一份共享、哪一份不共享**）
 *
 * | 层 | 是否共享 | 位置 |
 * |---|---|---|
 * | **存储接口** | ✅ | `./storage.ts` |
 * | 存储**载体实现** | ❌ 各端不同 | `apps/web/src/data/storage.ts`（IndexedDB）、`apps/mobile/src/data/storage.ts`（AsyncStorage） |
 * | **缓存读写与版本校验** | ✅ | `./cache.ts` |
 * | **响应解码与运行时校验** | ✅ | `./decode.ts` |
 * | **缓存行的逐行校验、冲突视图** | ✅ | `./rows.ts` |
 * | **状态编排**（什么时候刷新、怎么合并窗口、UI 怎么订阅） | ❌ 各端不同 | web 是框架无关的 store（`useSyncExternalStore`）；mobile 是自写 React hook |
 * | **界面** | ❌ 明确两套 | `apps/web`、`apps/mobile` |
 *
 * ## 最后一行为什么不共享
 *
 * 两端的编排形态确实不同，而且**这个不同是真实的**：
 *
 * - web 的 store 要在同一份快照里同时管 5 种资源 + 待提交集合 + 冲突队列，
 *   并且要在**没有 React** 的情况下可测（它的单测直接 `createQueryClient` 然后 `await start()`）；
 * - mobile 的 hook 一次只管一个资源，状态机也随之简单得多。
 *
 * 强行统一编排层会把其中一端的复杂度拔高，而**收益只是「代码看起来更像」**。
 * 真正会漂移、真正出过事的是**策略**（缓存版本、校验强度、错误分类），
 * 那些已经在上面的 ✅ 里共享了。
 *
 * ## 本目录的硬约束
 *
 * 会被 web 与 mobile **同时**打进 bundle，因此：
 *   - **不得**引用任何平台专有 API（`window` / `indexedDB` / `AsyncStorage` / Node 的 `node:*`）
 *   - **不得**引用 `drizzle-*`（那是服务端的 ORM）
 *   - **不得**引用 `rrule-temporal`（属于 `@tm/shared/recurrence`，自身 165 KB）
 *   - 只允许依赖 `zod` 与 `@tm/shared/contracts`
 */

export type { StorageAdapter, StorageResolution } from './storage.js'
export { MemoryStorageAdapter } from './storage.js'

export {
  CACHE_KEY_PREFIX,
  cacheKey,
  readCache,
  readCachedRowArray,
  readCacheOrDiscard,
  writeCache,
  clearCache,
  type CacheablePayload,
  type CacheEnvelope,
  type CacheMissReason,
  type CacheRead,
  type CacheReadOutcome,
  type CacheReadResult,
} from './cache.js'

export {
  ApiCallError,
  callApi,
  decodeResponse,
  describeApiError,
  expectNoContent,
  type MinimalResponse,
  type ResponseSchema,
} from './decode.js'

export {
  conflictViewFrom,
  looksLikeEventRow,
  parseCalendarMarker,
  parseEventOccurrence,
  parseEventRow,
  parseGoalRow,
  parseTaskRow,
  rememberOccurrenceVersions,
  type ConflictView,
} from './rows.js'
