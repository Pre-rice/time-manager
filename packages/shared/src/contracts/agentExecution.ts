import { z } from 'zod'
import {
  agentLocalOperationSchema,
  agentLocalResultSchema,
  agentToolCapabilitySchema,
  agentToolPolicySchema,
} from './agentTools.js'
export * from './agentTools.js'

const shortText = z.string().trim().min(1).max(200)
export const agentDeviceCapabilitiesSchema = z
  .strictObject({
    protocolVersion: z.literal(1),
    platform: z.enum(['win32', 'linux', 'darwin']),
    runnerVersion: shortText,
    opensReviewFiles: z.literal(true).optional(),
    tools: agentToolCapabilitySchema.optional(),
    programs: z
      .array(
        z.strictObject({ name: shortText, version: shortText, path: z.string().min(1).max(2_000) }),
      )
      .max(50),
    workspaces: z
      .array(
        z
          .strictObject({
            id: z.uuid(),
            path: z.string().min(1).max(2_000),
            available: z.boolean(),
            reason: z.string().min(1).max(2_000).nullable(),
          })
          .refine(
            (value) => (value.available ? value.reason === null : value.reason !== null),
            '不可达须报告原始原因',
          ),
      )
      .max(50),
  })
  .superRefine((value, ctx) => {
    for (const [key, values] of [
      ['programs', value.programs.map((p) => p.name)],
      ['workspaces', value.workspaces.map((w) => w.id)],
    ] as const) {
      if (new Set(values).size !== values.length)
        ctx.addIssue({ code: 'custom', path: [key], message: '能力清单不能有重复标识' })
    }
  })
export type AgentDeviceCapabilities = z.infer<typeof agentDeviceCapabilitiesSchema>

export const registerAgentDeviceSchema = z.strictObject({
  name: shortText,
  kind: z.enum(['local', 'cloud']),
  capabilities: agentDeviceCapabilitiesSchema,
})

const executionBase = z.strictObject({
  kind: z.literal('inspect_environment'),
  workspace: z.strictObject({ id: z.uuid(), path: z.string().min(1).max(2_000) }).nullable(),
  requiredPrograms: z
    .array(z.strictObject({ name: shortText, version: shortText.nullable() }))
    .max(50),
})
export const agentExecutionSpecSchema = z.discriminatedUnion('kind', [
  executionBase,
  executionBase.extend({
    kind: z.literal('local_tool'),
    workspace: z.strictObject({ id: z.uuid(), path: z.string().min(1).max(2_000) }),
    policy: agentToolPolicySchema,
    operation: z.union([
      agentLocalOperationSchema,
      z.strictObject({
        type: z.literal('open_review_file'),
        path: z.string().min(1).max(4_000),
        size: z.number().int().nonnegative().safe(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    ]),
    approval: z.strictObject({ id: z.uuid(), scope: z.string().min(1).max(2_000) }).optional(),
  }),
])
export type AgentExecutionSpec = z.infer<typeof agentExecutionSpecSchema>

export const createAgentExecutionSchema = z.strictObject({
  id: z.uuid(),
  workItemId: z.uuid(),
  workRevision: z.number().int().positive(),
  deviceId: z.uuid(),
  toolCallId: shortText,
  spec: agentExecutionSpecSchema,
})
export type CreateAgentExecution = z.infer<typeof createAgentExecutionSchema>

export const agentExecutionStatusSchema = z.enum([
  'queued',
  'running',
  'stop_requested',
  'stopped',
  'succeeded',
  'failed',
  'unknown',
  'invalidated',
])
export type AgentExecutionStatus = z.infer<typeof agentExecutionStatusSchema>

export const agentExecutionCheckpointSchema = z.strictObject({
  phase: z.enum(['claimed', 'inspecting', 'executing', 'stopping']),
  message: z.string().min(1).max(2_000),
})
export const agentExecutionProgressSchema = z.strictObject({
  attemptId: z.uuid(),
  sequence: z.number().int().positive(),
  checkpoint: agentExecutionCheckpointSchema,
})

export const agentExecutionResultSchema = z
  .strictObject({
    receiptId: z.uuid(),
    attemptId: z.uuid(),
    outcome: z.enum(['succeeded', 'failed', 'stopped', 'unknown']),
    processesEnded: z.boolean(),
    message: z.string().min(1).max(2_000),
    report: agentDeviceCapabilitiesSchema.nullable(),
    toolResult: agentLocalResultSchema.optional(),
    logBytes: z
      .strictObject({
        stdout: z.number().int().nonnegative().safe(),
        stderr: z.number().int().nonnegative().safe(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.outcome !== 'unknown' && !value.processesEnded)
      ctx.addIssue({ code: 'custom', message: '结束状态须确认执行范围已结束' })
    if (value.outcome === 'succeeded' && value.report === null && !value.toolResult)
      ctx.addIssue({ code: 'custom', message: '环境核验成功必须包含真实报告' })
  })
export type AgentExecutionResult = z.infer<typeof agentExecutionResultSchema>

export const agentDeviceSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.enum(['local', 'cloud']),
  capabilities: agentDeviceCapabilitiesSchema,
  lastSeenAt: z.iso.datetime({ offset: true }).nullable(),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
})
export type AgentDevice = z.infer<typeof agentDeviceSchema>
export const agentDevicesResponseSchema = z.object({
  devices: z.array(agentDeviceSchema),
  canChooseLocalWorkspace: z.boolean().optional(),
  localWorkspacePolicies: z.record(z.uuid(), agentToolPolicySchema).optional(),
})
export const setLocalWorkspacePolicySchema = z.strictObject({
  deviceId: z.uuid(),
  policy: agentToolPolicySchema,
})
export const selectLocalWorkspaceResponseSchema = z.object({
  selection: z
    .object({ device: agentDeviceSchema, workspaceId: z.uuid(), policy: agentToolPolicySchema })
    .nullable(),
})
export const agentPermissionSchema = z.object({
  id: z.uuid(),
  deviceId: z.uuid(),
  workspace: z.string(),
  operation: agentLocalOperationSchema,
  scope: z.string(),
  reason: z.string(),
  status: z.enum(['pending', 'allowed', 'denied']),
})
export type AgentPermission = z.infer<typeof agentPermissionSchema>
export const agentPermissionDecisionSchema = z.strictObject({
  permissionId: z.uuid(),
  allow: z.boolean(),
})
export const agentExecutionSchema = z.object({
  id: z.uuid(),
  workItemId: z.uuid(),
  workRevision: z.number().int().positive(),
  deviceId: z.uuid(),
  toolCallId: z.string(),
  spec: agentExecutionSpecSchema,
  status: agentExecutionStatusSchema,
  reason: z.string().nullable(),
  sequence: z.number().int().nonnegative(),
  checkpoint: agentExecutionCheckpointSchema.nullable(),
  result: agentExecutionResultSchema.nullable(),
  stopRequestedAt: z.iso.datetime({ offset: true }).nullable(),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
})
export const agentExecutionClaimSchema = z.object({
  execution: agentExecutionSchema,
  attemptId: z.uuid(),
  leaseExpiresAt: z.iso.datetime({ offset: true }),
})
export type AgentExecutionClaim = z.infer<typeof agentExecutionClaimSchema>
export const agentRunnerClaimInputSchema = z.strictObject({
  temporaryExecutions: z.array(z.uuid()).optional(),
})
export const agentRunnerClaimResponseSchema = z.object({
  claim: agentExecutionClaimSchema.nullable(),
  retainTemporaryExecutions: z.array(z.uuid()).optional(),
})
export const agentRunnerControlSchema = z.object({
  control: z.enum(['continue', 'stop', 'unknown']),
  leaseExpiresAt: z.iso.datetime({ offset: true }).nullable(),
})

export const agentExecutionReceiptsSchema = z.object({
  receipts: z.array(
    z.object({
      id: z.uuid(),
      payload: agentExecutionResultSchema,
      accepted: z.boolean(),
      createdAt: z.iso.datetime({ offset: true }),
    }),
  ),
  nextOffset: z.number().int().nonnegative().nullable(),
})
