import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  approveAgentSchoolSubmissionSchema,
  prepareAgentSchoolSubmissionSchema,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { AgentSchoolSubmissions } from '../services/agent/schoolSubmissions.js'
import { AgentCourseAutomations } from '../services/agent/courseAutomations.js'
import { runInBackground } from '../lib/background.js'
import { checkValidation, currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

const id = z.object({ id: z.uuid() })
export const agentSchoolRoutes = new Hono<{ Variables: AppVariables }>()
  .get(
    '/agent/school-inventory',
    requireAuth,
    zValidator(
      'query',
      z.object({
        termId: z.string().min(1),
        inventoryId: z.uuid().optional(),
        offset: z.coerce.number().int().nonnegative().default(0),
      }),
      checkValidation,
    ),
    async (c) => {
      try {
        const { termId, offset, inventoryId } = c.req.valid('query')
        return ok(
          c,
          await new AgentCourseAutomations(c.get('deps')).latest(
            currentUserId(c),
            termId,
            offset,
            inventoryId,
          ),
        )
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
  .post(
    '/agent/tasks/:id/school-submissions',
    requireAuth,
    zValidator('param', id, checkValidation),
    zValidator('json', prepareAgentSchoolSubmissionSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentSchoolSubmissions(c.get('deps')).prepare(
            currentUserId(c),
            c.req.valid('param').id,
            c.req.valid('json'),
          ),
        )
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
  .get(
    '/agent/school-submissions/:id',
    requireAuth,
    zValidator('param', id, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentSchoolSubmissions(c.get('deps')).get(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        )
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
  .post(
    '/agent/school-submissions/:id/open-file',
    requireAuth,
    zValidator('param', id, checkValidation),
    zValidator('json', z.strictObject({ artifactId: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const execution = await new AgentSchoolSubmissions(c.get('deps')).openFile(
          currentUserId(c),
          c.req.valid('param').id,
          c.req.valid('json').artifactId,
        )
        return ok(c, { id: execution.id })
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
  .post(
    '/agent/school-submissions/:id/approve',
    requireAuth,
    zValidator('param', id, checkValidation),
    zValidator('json', approveAgentSchoolSubmissionSchema, checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps'),
          userId = currentUserId(c),
          id = c.req.valid('param').id
        const service = new AgentSchoolSubmissions(deps)
        const result = await service.approve(userId, id, c.req.valid('json').clientUpdatedAt)
        if (result.status === 'approved') runInBackground(deps, service.execute(userId, id))
        return ok(c, result)
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
  .post(
    '/agent/school-submissions/:id/stop',
    requireAuth,
    zValidator('param', id, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentSchoolSubmissions(c.get('deps')).stop(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        )
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
  .post(
    '/agent/school-submissions/:id/reconcile',
    requireAuth,
    zValidator('param', id, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentSchoolSubmissions(c.get('deps')).reconcile(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        )
      } catch (error) {
        return handleServiceError(c, error)
      }
    },
  )
