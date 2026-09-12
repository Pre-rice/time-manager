import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  createTaskRequestSchema,
  deleteRequestSchema,
  listTasksQuerySchema,
  listTasksResponseSchema,
  taskResponseSchema,
  taskRowSchema,
  updateTaskRequestSchema,
  CONTRACT_SCHEMA_VERSION,
  type ListTasksResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { TasksService } from '../services/tasks.js'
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
 * 待办路由。
 *
 * 默认只返回**未结束**的（`status=open`）—— 界面上「已完成」是折叠区，
 * 需要时显式请求 `status=all`。默认给全部会让主列表被历史条目淹没。
 */
export const tasksRoutes = new Hono<{ Variables: AppVariables }>()
  .get('/tasks', requireAuth, async (c) => {
    try {
      const query = parseQuery(listTasksQuerySchema, c.req.queries())
      const service = new TasksService(c.get('deps'))
      const rows = await service.list(currentUserId(c), query.status)

      const body: ListTasksResponse = listTasksResponseSchema.parse({
        tasks: rows.map((row) => taskRowSchema.parse(serializeRow(row))),
        cachedAt: new Date().toISOString(),
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      })
      return ok(c, body)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  .post(
    '/tasks',
    requireAuth,
    zValidator('json', createTaskRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new TasksService(c.get('deps'))
        const row = await service.create(currentUserId(c), c.req.valid('json'))
        return ok(c, taskResponseSchema.parse({ task: taskRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  .patch(
    '/tasks/:id',
    requireAuth,
    zValidator('json', updateTaskRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new TasksService(c.get('deps'))
        const row = await service.update(currentUserId(c), c.req.param('id'), c.req.valid('json'))
        return ok(c, taskResponseSchema.parse({ task: taskRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // 版本基线走请求体，理由见 contracts 的 `deleteRequestSchema`
  .delete(
    '/tasks/:id',
    requireAuth,
    zValidator('json', deleteRequestSchema, (result, c) => checkValidation(result, c)),
    async (c) => {
      try {
        const service = new TasksService(c.get('deps'))
        const row = await service.softDelete(
          currentUserId(c),
          c.req.param('id'),
          c.req.valid('json').clientUpdatedAt,
        )
        return ok(c, taskResponseSchema.parse({ task: taskRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
