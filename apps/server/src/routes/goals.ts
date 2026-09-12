import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  createGoalRequestSchema,
  deleteRequestSchema,
  goalResponseSchema,
  goalRowSchema,
  listGoalsResponseSchema,
  updateGoalRequestSchema,
  CONTRACT_SCHEMA_VERSION,
  type ListGoalsResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { GoalsService } from '../services/goals.js'
import {
  checkValidation,
  currentUserId,
  handleServiceError,
  ok,
  serializeRow,
} from './_shared.js'
import type { AppVariables } from '../types.js'

/** 长期目标路由。无查询参数 —— 目标数量天然很少，不做分页 */
export const goalsRoutes = new Hono<{ Variables: AppVariables }>()
  .get('/goals', requireAuth, async (c) => {
    try {
      const service = new GoalsService(c.get('deps'))
      const rows = await service.list(currentUserId(c))

      const body: ListGoalsResponse = listGoalsResponseSchema.parse({
        goals: rows.map((row) => goalRowSchema.parse(serializeRow(row))),
        cachedAt: new Date().toISOString(),
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      })
      return ok(c, body)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  .post(
    '/goals',
    requireAuth,
    zValidator('json', createGoalRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new GoalsService(c.get('deps'))
        const row = await service.create(currentUserId(c), c.req.valid('json'))
        return ok(c, goalResponseSchema.parse({ goal: goalRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  .patch(
    '/goals/:id',
    requireAuth,
    zValidator('json', updateGoalRequestSchema, checkValidation),
    async (c) => {
      try {
        const service = new GoalsService(c.get('deps'))
        const row = await service.update(currentUserId(c), c.req.param('id'), c.req.valid('json'))
        return ok(c, goalResponseSchema.parse({ goal: goalRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // 版本基线走请求体，理由见 contracts 的 `deleteRequestSchema`
  .delete(
    '/goals/:id',
    requireAuth,
    zValidator('json', deleteRequestSchema, (result, c) => checkValidation(result, c)),
    async (c) => {
      try {
        const service = new GoalsService(c.get('deps'))
        const row = await service.softDelete(
          currentUserId(c),
          c.req.param('id'),
          c.req.valid('json').clientUpdatedAt,
        )
        return ok(c, goalResponseSchema.parse({ goal: goalRowSchema.parse(serializeRow(row)) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
