import { z } from 'zod'

export const agentMemoryScopeSchema = z
  .strictObject({
    kind: z.enum(['account', 'course', 'project', 'work']),
    key: z.string().trim().max(200),
  })
  .superRefine((scope, ctx) => {
    if ((scope.kind === 'account') !== (scope.key === ''))
      ctx.addIssue({ code: 'custom', message: '账号范围的key须为空，其他范围须有明确标识' })
    if (scope.kind === 'work' && !z.uuid().safeParse(scope.key).success)
      ctx.addIssue({ code: 'custom', message: '工作范围须使用真实工作事项ID' })
  })
export type AgentMemoryScope = z.infer<typeof agentMemoryScopeSchema>

export const agentMemorySchema = z.object({
  id: z.uuid(),
  scope: agentMemoryScopeSchema,
  topic: z.string(),
  content: z.string().nullable(),
  version: z.number().int().positive(),
  deleted: z.boolean(),
  sourceTaskId: z.uuid(),
  sourceRequestId: z.uuid(),
  sourceQuote: z.string(),
  updatedAt: z.iso.datetime({ offset: true }),
})
export type AgentMemory = z.infer<typeof agentMemorySchema>

export const saveAgentMemorySchema = z.strictObject({
  scope: agentMemoryScopeSchema,
  topic: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(2_000),
  sourceQuote: z.string().trim().min(1).max(8_000),
  replace: z.strictObject({ id: z.uuid(), version: z.number().int().positive() }).optional(),
})
export type SaveAgentMemory = z.infer<typeof saveAgentMemorySchema>

export const forgetAgentMemorySchema = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
  sourceQuote: z.string().trim().min(1).max(8_000),
})

export const listAgentMemoriesSchema = z.object({
  kind: z.enum(['account', 'course', 'project', 'work']).optional(),
  key: z.string().max(200).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).default(0),
})

export const agentConversationCreateSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  requestId: z.uuid().optional(),
})
export type AgentConversationCreate = z.infer<typeof agentConversationCreateSchema>

export const agentConversationSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  isMain: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
  active: z.boolean().optional(),
})
export type AgentConversation = z.infer<typeof agentConversationSchema>
export const agentConversationCreatedResponseSchema = z.object({
  conversation: agentConversationSchema,
})
export const agentConversationsResponseSchema = z.object({
  conversations: z.array(agentConversationSchema),
})
export const agentMemoriesResponseSchema = z.object({
  memories: z.array(agentMemorySchema),
  nextOffset: z.number().int().nonnegative().nullable(),
})
export const agentMemoryRevisionsQuerySchema = z.object({
  offset: z.coerce.number().int().nonnegative().default(0),
})
export const agentMemoryRevisionsResponseSchema = z.object({
  revisions: z.array(
    z.object({
      id: z.uuid(),
      memoryId: z.uuid(),
      version: z.number().int().positive(),
      content: z.string().nullable(),
      operation: z.enum(['save', 'replace', 'forget']),
      sourceTaskId: z.uuid(),
      sourceRequestId: z.uuid(),
      sourceQuote: z.string(),
      createdAt: z.iso.datetime({ offset: true }),
    }),
  ),
  nextOffset: z.number().int().nonnegative().nullable(),
})
