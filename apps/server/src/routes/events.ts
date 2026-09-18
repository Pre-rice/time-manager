import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  createEventRequestSchema,
  deleteRequestSchema,
  eventRowSchema,
  listEventsQuerySchema,
  listEventsResponseSchema,
  eventResponseSchema,
  occurrenceDeleteRequestSchema,
  occurrencePatchRequestSchema,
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
      const { instances, staleExceptionIds } = await service.listInstancesDetailed(
        currentUserId(c),
        {
          from: new Date(query.from),
          to: new Date(query.to),
        },
      )

      // ⚠️ 「锚点对不上任何一次发生」的例外行**只在这里可见**。
      //
      // 它到不了客户端：区间查询的响应形状由共享契约 `listEventsResponseSchema`
      // 固定（instances / tzid / cachedAt / schemaVersion），`packages/shared`
      // 不在本次改动范围内，加不了字段 —— 硬塞进去只会被 zod 剥掉。
      // 所以先让它在**服务端日志**里可见（含原始 id，便于定位是哪一条记录），
      // 而不是静默消失。要送到界面上，得先改契约再加字段。
      if (staleExceptionIds.length > 0) {
        console.warn(
          `[events] ${staleExceptionIds.length} 条例外行（「只改这一次」）的锚点对不上` +
            `本窗口内的任何一次发生，它们不会出现在结果里：${staleExceptionIds.join(', ')}。` +
            `原因通常是系列的重复规则被改过或教务挪了时间 —— 不自动重锚（按第 N 次重锚会错配）。`,
        )
      }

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

  // ── 单次修改：「只改这一次」──────────────────────────────────────────────
  //
  // 路径里的 `:id` 是**源记录（系列）**的 id，不是某一次发生的 id：
  // 「这一次」由请求体里的 `recurrenceAt`（那一次的**原始**时刻）指定。
  // 为什么不用 `occurrenceId`（`<源id>@<时刻>`）当路径参数：那要把一个复合字符串
  // 塞进 path，还得处理 URL 编码与 `@`/`:` 的歧义；两个字段本来就都在请求体里，
  // 拆成两处只会多一种不一致的可能。
  //
  // 返回的是**例外行**（一条普通的 `events` 行，含它自己的 `updatedAt`）——
  // 与其它写接口同形，客户端不用为它学第二种响应形状。
  .post(
    '/events/:id/occurrence',
    requireAuth,
    zValidator('json', occurrencePatchRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new EventsService(c.get('deps'))
        const row = await service.patchOccurrence(
          currentUserId(c),
          c.req.param('id'),
          c.req.valid('json'),
        )
        return ok(c, eventResponseSchema.parse({ event: eventRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // ── 撤销单次修改（删掉那条例外行，让这一次回归系列）──────────────────────
  // 版本基线同样走**请求体**（与上面的 DELETE /events/:id 同一种做法）：
  // 一是 Hono 推导 DELETE 响应类型的老问题，二是 DELETE 带 body 在本项目里
  // 已经有先例，客户端只记一套写法。
  .delete(
    '/events/:id/occurrence',
    requireAuth,
    zValidator('json', occurrenceDeleteRequestSchema, (result, c) => checkValidation(result, c)),
    async (c) => {
      try {
        const service = new EventsService(c.get('deps'))
        const row = await service.deleteOccurrence(
          currentUserId(c),
          c.req.param('id'),
          c.req.valid('json'),
        )
        return ok(c, eventResponseSchema.parse({ event: eventRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
