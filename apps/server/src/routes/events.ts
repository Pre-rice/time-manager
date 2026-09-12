import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  createEventRequestSchema,
  deleteRequestSchema,
  eventRowSchema,
  listEventsQuerySchema,
  listEventsResponseSchema,
  eventResponseSchema,
  updateEventRequestSchema,
  CONTRACT_SCHEMA_VERSION,
  type ListEventsResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { EventsService } from '../services/events.js'
import {
  checkValidation,
  currentUserId,
  handleServiceError,
  ok,
  parseQuery,
  serializeRow,
} from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 日程路由。
 *
 * ⚠️ **链式声明是硬约束**：Hono RPC 要从这条链推导类型，必须
 * `app.get(...).post(...)` 串成一条，且最终由 `routes/index.ts`
 * 汇总为 `export type AppRoutes = typeof routes`。拆开写会让客户端
 * `hc<AppRoutes>` 推导不出路由（见 ARCHITECTURE.md 客户端节）。
 *
 * 每个 handler 都包在 try/catch 里走 `handleServiceError`：
 * 领域错误（400/404/409）**在路由层映射成状态码**，
 * 未预期的错误原样抛给 `app.onError` 留日志 —— 不在这里兜底成 500。
 */
export const eventsRoutes = new Hono<{ Variables: AppVariables }>()
  // ── 区间查询（含重复展开）────────────────────────────────────────────────
  .get('/events', requireAuth, async (c) => {
    try {
      const query = parseQuery(listEventsQuerySchema, c.req.queries())
      const service = new EventsService(c.get('deps'))
      const instances = await service.listInstances(currentUserId(c), {
        from: new Date(query.from),
        to: new Date(query.to),
      })

      const body: ListEventsResponse = listEventsResponseSchema.parse({
        instances,
        tzid: c.get('deps').tz.tzid,
        cachedAt: new Date().toISOString(),
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      })
      return ok(c, body)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 读单条 ───────────────────────────────────────────────────────────────
  //
  // 为什么需要它（不是「顺手加的」）：客户端做写操作前必须拿到**权威的** `updatedAt`
  // 作为 `clientUpdatedAt` 基线。区间查询返回的是 `EventOccurrence`（一次发生），
  // 它**不含** `updatedAt` —— 那是源记录的属性，展开结果里没有它的位置。
  // 没有这个端点，客户端只能拿本地缓存或当前时间去凑基线，那必然会假冲突或漏冲突。
  //
  // 返回的是**源记录**（`EventRow`），不是某次发生。
  .get('/events/:id', requireAuth, async (c) => {
    try {
      const service = new EventsService(c.get('deps'))
      const row = await service.getRow(currentUserId(c), c.req.param('id'))
      return ok(c, eventResponseSchema.parse({ event: eventRowSchema.parse(serializeRow(row)) }))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 新建 ─────────────────────────────────────────────────────────────────
  .post(
    '/events',
    requireAuth,
    zValidator('json', createEventRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new EventsService(c.get('deps'))
        const row = await service.create(currentUserId(c), c.req.valid('json'))
        return ok(c, eventResponseSchema.parse({ event: eventRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // ── 修改 ─────────────────────────────────────────────────────────────────
  .patch(
    '/events/:id',
    requireAuth,
    zValidator('json', updateEventRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new EventsService(c.get('deps'))
        const row = await service.update(currentUserId(c), c.req.param('id'), c.req.valid('json'))
        return ok(c, eventResponseSchema.parse({ event: eventRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // ── 删除（软删除）────────────────────────────────────────────────────────
  // ⚠️ 版本基线走**请求体**而不是查询串 —— 实测确认 Hono 4.13.7 推导不出
  // DELETE 的响应类型（客户端拿到 `{}`）。理由与实测细节写在
  // `packages/shared/src/contracts/index.ts` 的 `deleteRequestSchema` 注释里。
  .delete(
    '/events/:id',
    requireAuth,
    zValidator('json', deleteRequestSchema, (result, c) => checkValidation(result, c)),
    async (c) => {
      try {
        const service = new EventsService(c.get('deps'))
        const row = await service.softDelete(
          currentUserId(c),
          c.req.param('id'),
          c.req.valid('json').clientUpdatedAt,
        )
        return ok(c, eventResponseSchema.parse({ event: eventRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
