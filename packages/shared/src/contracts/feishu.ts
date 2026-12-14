import { z } from 'zod'

export const feishuAddModeSchema = z.enum(['confirm', 'automatic'])
export type FeishuAddMode = z.infer<typeof feishuAddModeSchema>

export const feishuGroupSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  external: z.boolean(),
})

export const feishuGroupsSchema = z.object({
  items: z.array(feishuGroupSchema),
  nextPageToken: z.string().min(1).nullable(),
})

export const feishuAuthorizationSchema = z.object({ url: z.url({ protocol: /^https$/ }) })

export type FeishuGroup = z.infer<typeof feishuGroupSchema>

export const feishuSubscriptionSchema = z.object({
  groupId: z.string().min(1),
  groupName: z.string(),
  mode: feishuAddModeSchema,
  lastError: z.string().nullable(),
})

export const feishuSettingsSchema = z.object({
  configured: z.boolean(),
  authorization: z.enum(['disconnected', 'connected', 'expired']),
  subscriptions: z.array(feishuSubscriptionSchema),
})

export type FeishuSettings = z.infer<typeof feishuSettingsSchema>
export type FeishuSubscription = z.infer<typeof feishuSubscriptionSchema>

export const feishuSubscribeSchema = z
  .object({
    groupId: feishuGroupSchema.shape.id,
    mode: feishuAddModeSchema.default('confirm'),
  })
  .strict()

export const agentFeishuChangeSchema = z.object({
  groupId: feishuGroupSchema.shape.id,
  groupName: feishuGroupSchema.shape.name,
  before: z.object({ id: z.uuid(), mode: feishuAddModeSchema }).nullable(),
  mode: feishuAddModeSchema.nullable(),
  appliedAt: z.iso.datetime({ offset: true }).nullable(),
})
export type AgentFeishuChange = z.infer<typeof agentFeishuChangeSchema>
export const agentFeishuChangesSchema = z.record(z.uuid(), agentFeishuChangeSchema)
