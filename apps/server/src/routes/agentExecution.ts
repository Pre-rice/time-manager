import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  agentDeviceCapabilitiesSchema,
  agentExecutionProgressSchema,
  agentExecutionResultSchema,
  createAgentExecutionSchema,
  registerAgentDeviceSchema,
  agentExecutionOutputInputSchema,
  agentDeliveryInputSchema,
  setLocalWorkspacePolicySchema,
  agentRunnerClaimInputSchema,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { AgentDevicesService } from '../services/agent/devices.js'
import { reviewDeviceKey } from '../runner/reviewFiles.js'
import { AgentExecutionsService } from '../services/agent/executions.js'
import { checkValidation, currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'
import { UnauthorizedError, ValidationError } from '../lib/errors.js'
import { AgentTasksService } from '../services/agent/tasks.js'
import { runInBackground } from '../lib/background.js'
import { AgentDeliveriesService } from '../services/agent/deliveries.js'
import { AgentAutomationsService } from '../services/agent/automations.js'

const idSchema = z.object({ id: z.uuid() })
const requireRunner = createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
  try {
    const identity = await new AgentDevicesService(c.get('deps')).authenticate(
      c.req.header('Authorization'),
    )
    c.set('runnerIdentity', identity)
  } catch (cause) {
    if (cause instanceof UnauthorizedError)
      return c.json({ error: { code: 'unauthorized', message: cause.message } }, 401)
    throw cause
  }
  return next()
})

export const agentExecutionRoutes = new Hono<{ Variables: AppVariables }>()
  .get(
    '/agent/runner/executions/:id/input',
    requireRunner,
    zValidator('param', idSchema, checkValidation),
    zValidator('query', z.object({ attemptId: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const saved = await new AgentDeliveriesService(c.get('deps')).input(
          c.get('runnerIdentity'),
          c.req.valid('param').id,
          c.req.valid('query').attemptId,
        )
        return new Response(saved.stream, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(saved.artifact.size),
            'Cache-Control': 'no-store',
            'X-TM-Input': Buffer.from(
              JSON.stringify({ size: saved.artifact.size, sha256: saved.artifact.sha256 }),
            ).toString('base64'),
          },
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/runner/executions/:id/artifact',
    requireRunner,
    zValidator('param', idSchema, checkValidation),
    async (c) => {
      try {
        const encoded = c.req.header('X-TM-Artifact')
        if (!encoded || encoded.length > 12_000)
          return c.json({ error: { code: 'validation', message: '交付元信息缺失或不完整' } }, 400)
        let value: unknown
        try {
          value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
        } catch {
          return c.json({ error: { code: 'validation', message: '交付元信息不是有效JSON' } }, 400)
        }
        const parsed = agentDeliveryInputSchema.safeParse(value)
        if (!parsed.success)
          return c.json(
            {
              error: {
                code: 'validation',
                message: '交付元信息格式不符',
                details: parsed.error.issues,
              },
            },
            400,
          )
        const input = parsed.data
        return ok(
          c,
          await new AgentDeliveriesService(c.get('deps')).receive(
            c.get('runnerIdentity'),
            c.req.valid('param').id,
            input,
            new Response(c.req.raw.body),
            c.req.raw.signal,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/executions/:id/output',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    zValidator(
      'query',
      z.object({
        stream: z.enum(['stdout', 'stderr']),
        offset: z.coerce.number().int().nonnegative().default(0),
      }),
      checkValidation,
    ),
    async (c) => {
      try {
        const query = c.req.valid('query')
        return ok(
          c,
          await new AgentExecutionsService(c.get('deps')).output(
            currentUserId(c),
            c.req.valid('param').id,
            query.stream,
            query.offset,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/runner/executions/:id/output',
    requireRunner,
    zValidator('param', idSchema, checkValidation),
    zValidator('json', agentExecutionOutputInputSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentExecutionsService(c.get('deps')).appendOutput(
            c.get('runnerIdentity'),
            c.req.valid('param').id,
            c.req.valid('json'),
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get('/agent/devices', requireAuth, async (c) => {
    try {
      const deps = c.get('deps')
      const local = deps.localWorkspaces
      const userId = currentUserId(c)
      const devices = await new AgentDevicesService(deps).list(userId)
      const canChoose = local && c.req.header('Host') === local.origin.host
      return ok(c, {
        devices,
        ...(local ? { canChooseLocalWorkspace: Boolean(canChoose) } : {}),
        ...(canChoose ? { localWorkspacePolicies: await local.listPolicies(userId, devices) } : {}),
      })
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .patch(
    '/agent/local-workspace/policy',
    requireAuth,
    zValidator('json', setLocalWorkspacePolicySchema, checkValidation),
    async (c) => {
      const deps = c.get('deps')
      const local = deps.localWorkspaces
      if (
        !local ||
        c.req.header('Host') !== local.origin.host ||
        c.req.header('Origin') !== local.origin.origin
      ) {
        return c.json(
          { error: { code: 'forbidden', message: '请在这台电脑的 Time Manager 网页更改权限' } },
          403,
        )
      }
      try {
        const userId = currentUserId(c)
        const input = c.req.valid('json')
        const device = (await new AgentDevicesService(deps).list(userId)).find(
          (item) => item.id === input.deviceId,
        )
        if (!device || device.revokedAt)
          return c.json({ error: { code: 'not_found', message: '该工作目录的设备不可用' } }, 404)
        c.header('Cache-Control', 'no-store')
        await local.setPolicy(userId, device, input.policy)
        return ok(c, input)
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post('/agent/local-workspace', requireAuth, async (c) => {
    const deps = c.get('deps')
    const local = deps.localWorkspaces
    if (
      !local ||
      c.req.header('Host') !== local.origin.host ||
      c.req.header('Origin') !== local.origin.origin
    ) {
      return c.json(
        { error: { code: 'forbidden', message: '请在这台电脑的 Time Manager 网页选择本机目录' } },
        403,
      )
    }
    try {
      c.header('Cache-Control', 'no-store')
      return ok(c, {
        selection: await local.select(
          new AgentDevicesService(deps),
          currentUserId(c),
          c.get('sessionId'),
          c.req.raw.signal,
        ),
      })
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .post(
    '/agent/devices',
    requireAuth,
    zValidator('json', registerAgentDeviceSchema, checkValidation),
    async (c) => {
      try {
        c.header('Cache-Control', 'no-store')
        return ok(
          c,
          await new AgentDevicesService(c.get('deps')).register(
            currentUserId(c),
            c.req.valid('json'),
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/devices/:id/revoke',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentDevicesService(c.get('deps')).revoke(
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
    '/agent/executions',
    requireAuth,
    zValidator('json', createAgentExecutionSchema, checkValidation),
    async (c) => {
      try {
        const input = c.req.valid('json')
        if (input.spec.kind === 'local_tool' && input.spec.operation.type === 'open_review_file')
          throw new ValidationError('请从学校提交草稿打开原件', null)
        return ok(c, {
          execution: await new AgentExecutionsService(c.get('deps')).create(
            currentUserId(c),
            input,
          ),
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/executions/:id/receipts',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    zValidator(
      'query',
      z.object({ offset: z.coerce.number().int().nonnegative().default(0) }),
      checkValidation,
    ),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentExecutionsService(c.get('deps')).receipts(
            currentUserId(c),
            c.req.valid('param').id,
            c.req.valid('query').offset,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/executions/:id',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    async (c) => {
      try {
        return ok(c, {
          execution: await new AgentExecutionsService(c.get('deps')).get(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/executions/:id/stop',
    requireAuth,
    zValidator('param', idSchema, checkValidation),
    async (c) => {
      try {
        return ok(c, {
          execution: await new AgentExecutionsService(c.get('deps')).stop(
            currentUserId(c),
            c.req.valid('param').id,
          ),
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get('/agent/runner/identity', requireRunner, (c) => {
    const identity = c.get('runnerIdentity')
    c.header('Cache-Control', 'no-store')
    return ok(c, {
      userId: identity.userId,
      deviceId: identity.id,
      localReviewKey: reviewDeviceKey(identity.credentialHash, c.get('deps').env.SESSION_SECRET),
    })
  })
  .post(
    '/agent/runner/heartbeat',
    requireRunner,
    zValidator('json', agentDeviceCapabilitiesSchema, checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps')
        const identity = c.get('runnerIdentity')
        const result = await new AgentExecutionsService(deps).heartbeat(
          identity,
          c.req.valid('json'),
        )
        runInBackground(deps, new AgentTasksService(deps).wakeDevice(identity.userId, identity.id))
        runInBackground(
          deps,
          new AgentAutomationsService(deps).tick({
            userId: identity.userId,
            deviceId: identity.id,
          }),
        )
        return ok(c, result)
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/runner/claim',
    requireRunner,
    zValidator('json', agentRunnerClaimInputSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentExecutionsService(c.get('deps')).claim(
            c.get('runnerIdentity'),
            c.req.valid('json').temporaryExecutions,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get('/agent/runner/active', requireRunner, async (c) => {
    try {
      return ok(c, await new AgentExecutionsService(c.get('deps')).active(c.get('runnerIdentity')))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .post(
    '/agent/runner/executions/:id/renew',
    requireRunner,
    zValidator('param', idSchema, checkValidation),
    zValidator('json', z.strictObject({ attemptId: z.uuid() }), checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentExecutionsService(c.get('deps')).renew(
            c.get('runnerIdentity'),
            c.req.valid('param').id,
            c.req.valid('json').attemptId,
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/runner/executions/:id/checkpoint',
    requireRunner,
    zValidator('param', idSchema, checkValidation),
    zValidator('json', agentExecutionProgressSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          await new AgentExecutionsService(c.get('deps')).checkpoint(
            c.get('runnerIdentity'),
            c.req.valid('param').id,
            c.req.valid('json'),
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/runner/executions/:id/result',
    requireRunner,
    zValidator('param', idSchema, checkValidation),
    zValidator('json', agentExecutionResultSchema, checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps')
        const identity = c.get('runnerIdentity')
        const result = await new AgentExecutionsService(deps).result(
          identity,
          c.req.valid('param').id,
          c.req.valid('json'),
        )
        runInBackground(deps, new AgentTasksService(deps).wakeDevice(identity.userId, identity.id))
        return ok(c, result)
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
