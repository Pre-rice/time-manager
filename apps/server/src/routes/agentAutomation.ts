import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  createAgentAutomationSchema,
  reviseAgentAutomationDraftSchema,
  agentTaskResponseSchema,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { AgentAutomationsService } from '../services/agent/automations.js'
import { AgentAutomationDraftsService } from '../services/agent/automationDrafts.js'
import { AgentTasksService } from '../services/agent/tasks.js'
import { runInBackground } from '../lib/background.js'
import { checkValidation, currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

const idSchema = z.object({ id: z.uuid() })
export const agentAutomationRoutes = new Hono<{ Variables: AppVariables }>()
  .post(
    '/agent/tasks/:id/automation/draft',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    zValidator('json', reviseAgentAutomationDraftSchema, checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps'),
          userId = currentUserId(c),
          id = c.req.valid('param').id
        await new AgentAutomationDraftsService(deps).revise(userId, id, c.req.valid('json'))
        return ok(
          c,
          agentTaskResponseSchema.parse({
            task: await new AgentTasksService(deps).get(userId, id),
          }),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/automation/open',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    zValidator('json', z.strictObject({ draftId: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps'),
          userId = currentUserId(c),
          id = c.req.valid('param').id
        const service = await new AgentAutomationDraftsService(deps).confirm(
          userId,
          id,
          c.req.valid('json').draftId,
        )
        runInBackground(deps, service.tick({ userId }))
        return ok(
          c,
          agentTaskResponseSchema.parse({
            task: await new AgentTasksService(deps).get(userId, id),
          }),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/automations',
    requireAuth,
    zValidator(
      'query',
      z.object({ offset: z.coerce.number().int().nonnegative().default(0) }),
      checkValidation,
    ),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentAutomationsService(c.get('deps')).list(
            currentUserId(c),
            c.req.valid('query').offset,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/automations',
    requireAuth,
    zValidator('json', createAgentAutomationSchema, checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps')
        const userId = currentUserId(c)
        const service = new AgentAutomationsService(deps)
        const result = await service.create(userId, c.req.valid('json'))
        runInBackground(deps, service.tick({ userId }))
        return ok(c, result)
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/automations/:id',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentAutomationsService(c.get('deps')).get(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/automations/:id/revoke',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentAutomationsService(c.get('deps')).revoke(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
