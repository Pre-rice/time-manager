import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  agentQueryRequestSchema,
  agentQueryResponseSchema,
  agentTaskRequestSchema,
  agentTaskResponseSchema,
  agentConversationQuerySchema,
  agentConversationResponseSchema,
  agentPlanRequestSchema,
  agentApplyRequestSchema,
  agentEditRequestSchema,
  agentConversationCreateSchema,
  agentConversationSchema,
  agentConversationsResponseSchema,
  listAgentMemoriesSchema,
  agentMemoriesResponseSchema,
  agentMemorySchema,
  agentMemoryRevisionsQuerySchema,
  agentMemoryRevisionsResponseSchema,
} from '@tm/shared/contracts'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth.js'
import { AgentService } from '../services/agent.js'
import { AgentTasksService } from '../services/agent/tasks.js'
import { AgentMaterialsService } from '../services/agent/materials.js'
import { AgentWorksService } from '../services/agent/works.js'
import { AgentMemoryService } from '../services/agent/memory.js'
import { AgentUploadsService } from '../services/agent/uploads.js'
import { AgentFeishuDrafts } from '../services/agent/feishuDrafts.js'
import { SchoolIntakeApprovals } from '../services/fudanSync/approvals.js'
import { JobsService } from '../services/jobs.js'
import {
  agentUploadInputSchema,
  agentArtifactResponseSchema,
  agentPermissionDecisionSchema,
} from '@tm/shared/contracts'
import { checkValidation, currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

/** 日程助手的连续对话、状态与执行控制，不复用旧提取占位端点。 */
export const agentRoutes = new Hono<{ Variables: AppVariables }>()
  .post(
    '/agent/tasks/:id/school-intake/confirm',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', z.strictObject({ cardId: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps')
        const userId = currentUserId(c)
        const { id } = c.req.valid('param')
        await new JobsService(deps).reapExpiredLeases(userId, 'daily_sync')
        await new SchoolIntakeApprovals(deps.db).confirm(userId, id, c.req.valid('json').cardId)
        return ok(c, agentTaskResponseSchema.parse({ task: await new AgentTasksService(deps).get(userId, id) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/feishu/confirm',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', z.strictObject({ draftId: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const deps = c.get('deps')
        const userId = currentUserId(c)
        const { id } = c.req.valid('param')
        await new AgentFeishuDrafts(deps).confirm(userId, id, c.req.valid('json').draftId)
        return ok(c, agentTaskResponseSchema.parse({ task: await new AgentTasksService(deps).get(userId, id) }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/uploads',
    requireAuth,
    zValidator('json', agentUploadInputSchema, checkValidation),
    async (c) => {
      try {
        const artifact = await new AgentUploadsService(c.get('deps')).register(
          currentUserId(c),
          c.req.valid('json'),
        )
        return ok(c, agentArtifactResponseSchema.parse({ artifact }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/uploads/:id',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const row = await new AgentUploadsService(c.get('deps')).get(
          currentUserId(c),
          c.req.valid('param').id,
        )
        return ok(
          c,
          agentArtifactResponseSchema.parse({
            artifact: new AgentMaterialsService(c.get('deps')).publicArtifact(row),
          }),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .put(
    '/agent/uploads/:id/content',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const artifact = await new AgentUploadsService(c.get('deps')).receive(
          currentUserId(c),
          c.req.valid('param').id,
          new Response(c.req.raw.body, { headers: c.req.raw.headers }),
          c.req.raw.signal,
        )
        return ok(c, agentArtifactResponseSchema.parse({ artifact }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/permission',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', agentPermissionDecisionSchema, checkValidation),
    async (c) => {
      try {
        const { permissionId, allow } = c.req.valid('json')
        const task = await new AgentTasksService(c.get('deps')).permission(
          currentUserId(c),
          c.req.valid('param').id,
          permissionId,
          allow,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get('/agent/conversations', requireAuth, async (c) => {
    try {
      const rows = await new AgentWorksService(c.get('deps')).conversations(currentUserId(c))
      return ok(
        c,
        agentConversationsResponseSchema.parse({
          conversations: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .post(
    '/agent/conversations',
    requireAuth,
    zValidator('json', agentConversationCreateSchema, checkValidation),
    async (c) => {
      try {
        const row = await new AgentWorksService(c.get('deps')).createConversation(
          currentUserId(c),
          c.req.valid('json').title,
          c.req.valid('json').requestId,
        )
        return ok(c, {
          conversation: agentConversationSchema.parse({
            ...row,
            createdAt: row.createdAt.toISOString(),
          }),
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/memories',
    requireAuth,
    zValidator('query', listAgentMemoriesSchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          agentMemoriesResponseSchema.parse(
            await new AgentMemoryService(c.get('deps')).list(
              currentUserId(c),
              c.req.valid('query'),
            ),
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/memories/:id',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        return ok(c, {
          memory: agentMemorySchema.parse(
            await new AgentMemoryService(c.get('deps')).get(
              currentUserId(c),
              c.req.valid('param').id,
            ),
          ),
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/memories/:id/revisions',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('query', agentMemoryRevisionsQuerySchema, checkValidation),
    async (c) => {
      try {
        return ok(
          c,
          agentMemoryRevisionsResponseSchema.parse(
            await new AgentMemoryService(c.get('deps')).revisions(
              currentUserId(c),
              c.req.valid('param').id,
              c.req.valid('query').offset,
            ),
          ),
        )
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/artifacts/:id/download',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const { artifact, stream } = await new AgentMaterialsService(c.get('deps')).downloadSaved(
          currentUserId(c),
          c.req.valid('param').id,
        )
        return new Response(stream, {
          headers: {
            'content-type': artifact.contentType,
            'content-length': String(artifact.size),
            'content-disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(artifact.name).replace(/['()*]/g, (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "sandbox; default-src 'none'",
          },
        })
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/conversation',
    requireAuth,
    zValidator('query', agentConversationQuerySchema, checkValidation),
    async (c) => {
      try {
        const result = await new AgentTasksService(c.get('deps')).conversation(
          currentUserId(c),
          c.req.valid('query'),
        )
        return ok(c, agentConversationResponseSchema.parse(result))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/conversation/messages',
    requireAuth,
    zValidator('json', agentTaskRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).message(
          currentUserId(c),
          c.req.valid('json'),
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/query',
    requireAuth,
    zValidator('json', agentQueryRequestSchema, checkValidation),
    async (c) => {
      const receivedAt = new Date()
      try {
        const result = await new AgentService(c.get('deps')).query(
          currentUserId(c),
          c.req.valid('json').message,
          receivedAt,
          c.req.raw.signal,
        )
        return ok(c, agentQueryResponseSchema.parse(result))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks',
    requireAuth,
    zValidator('json', agentTaskRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).start(
          currentUserId(c),
          c.req.valid('json'),
          c.req.raw.signal,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get(
    '/agent/tasks/:id',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).get(
          currentUserId(c),
          c.req.valid('param').id,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/messages',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', agentTaskRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).continue(
          currentUserId(c),
          c.req.valid('param').id,
          c.req.valid('json'),
          c.req.raw.signal,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/plan',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', agentPlanRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).revise(
          currentUserId(c),
          c.req.valid('param').id,
          c.req.valid('json'),
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/apply',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', agentApplyRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).apply(
          currentUserId(c),
          c.req.valid('param').id,
          c.req.valid('json').clientUpdatedAt,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/dismiss',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', agentApplyRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).dismissFeishuDraft(
          currentUserId(c),
          c.req.valid('param').id,
          c.req.valid('json').clientUpdatedAt,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/edits',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    zValidator('json', agentEditRequestSchema, checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).edit(
          currentUserId(c),
          c.req.valid('param').id,
          c.req.valid('json'),
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/stop',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).stop(
          currentUserId(c),
          c.req.valid('param').id,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .post(
    '/agent/tasks/:id/undo',
    requireAuth,
    zValidator('param', z.object({ id: z.uuid() }), checkValidation),
    async (c) => {
      try {
        const task = await new AgentTasksService(c.get('deps')).undo(
          currentUserId(c),
          c.req.valid('param').id,
        )
        return ok(c, agentTaskResponseSchema.parse({ task }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
