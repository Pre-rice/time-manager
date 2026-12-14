import { z } from 'zod'
import { agentToolPolicySchema } from './agentTools.js'

const isoTime = z.iso.datetime({ offset: true })
export const agentAssignmentSourceSchema = z.strictObject({
  kind: z.literal('elearning_assignment'),
  courseId: z.string().regex(/^\d+$/),
  assignmentId: z.string().regex(/^\d+$/),
})
export type AgentAssignmentSource = z.infer<typeof agentAssignmentSourceSchema>
export const agentAssignmentSnapshotSchema = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/),
  checkedAt: isoTime,
  teacherUpdatedAt: isoTime,
  sourceUrl: z.url(),
  submissionState: z.enum(['unsubmitted', 'submitted', 'pending_review', 'graded']),
  submittedAt: isoTime.nullable(),
  completed: z.boolean(),
  lockedForUser: z.boolean(),
  fileVersions: z.array(
    z.object({
      id: z.string().regex(/^\d+$/),
      name: z.string(),
      size: z.number().int().nonnegative(),
      contentType: z.string(),
      uuid: z.string().min(1),
      modifiedAt: isoTime,
    }),
  ),
})
export type AgentAssignmentSnapshot = z.infer<typeof agentAssignmentSnapshotSchema>
export const agentCourseSourceSchema = z
  .strictObject({
    termId: z.string().min(1),
    courseIds: z.array(z.string().regex(/^\d+$/)).min(1),
    inventoryId: z.uuid(),
    includeExisting: z.array(agentAssignmentSourceSchema),
    submission: z.enum(['confirm', 'automatic']),
    budget: z.strictObject({
      startsAt: isoTime,
      periodHours: z.number().int().positive().safe(),
      maxStarts: z.number().int().positive().safe(),
    }),
  })
  .refine((value) => new Set(value.courseIds).size === value.courseIds.length, {
    message: '课程不能重复',
  })
export const agentAutomationDefinitionSchema = z
  .strictObject({
    instruction: z.string().trim().min(1).max(8_000),
    outputPath: z.string().trim().min(1).max(4_000).optional(),
    sourceText: z.string().trim().min(1).max(8_000),
    source: agentAssignmentSourceSchema.optional(),
    courseSource: agentCourseSourceSchema.optional(),
    startAt: isoTime,
    startBefore: isoTime.nullable(),
    executionTarget: z.strictObject({ deviceId: z.uuid(), workspaceId: z.uuid() }),
    allowedAction: z.literal('prepare_local'),
    modelSteps: z.number().int().positive().safe(),
  })
  .refine((value) => !(value.source && value.courseSource), {
    message: '单份作业与持续课程范围不能同时设置',
  })
  .refine(
    (value) =>
      value.startBefore === null || Date.parse(value.startBefore) > Date.parse(value.startAt),
    {
      path: ['startBefore'],
      message: '最晚开始时间必须晚于触发时间',
    },
  )
export type AgentAutomationDefinition = z.infer<typeof agentAutomationDefinitionSchema>

export const createAgentAutomationSchema = z.strictObject({
  id: z.uuid(),
  previousId: z.uuid().optional(),
  conversationId: z.uuid().optional(),
  definition: agentAutomationDefinitionSchema,
})
export type CreateAgentAutomation = z.infer<typeof createAgentAutomationSchema>

export const agentAutomationTargetSchema = z.strictObject({
  deviceId: z.uuid(),
  workspaceId: z.uuid(),
  workspace: z.strictObject({ id: z.uuid(), path: z.string().min(1) }),
  policy: agentToolPolicySchema,
  temporaryImport: z.literal(true).optional(),
})
export type AgentAutomationTarget = z.infer<typeof agentAutomationTargetSchema>

export const agentAutomationRuleSchema = z.object({
  id: z.uuid(),
  familyId: z.uuid(),
  previousId: z.uuid().nullable(),
  version: z.number().int().positive(),
  conversationId: z.uuid(),
  definition: agentAutomationDefinitionSchema,
  target: agentAutomationTargetSchema,
  revokedAt: isoTime.nullable(),
  createdAt: isoTime,
  updatedAt: isoTime,
})
export type AgentAutomationRule = z.infer<typeof agentAutomationRuleSchema>

export const agentAutomationRunStatusSchema = z.enum([
  'waiting',
  'starting',
  'running',
  'finished',
  'interrupted',
  'expired',
  'revoked',
  'stop_requested',
  'source_changed',
  'not_needed',
])
export const agentAutomationRunSchema = z.object({
  id: z.uuid(),
  ruleId: z.uuid(),
  targetKey: z.string(),
  source: agentAssignmentSourceSchema.nullable().optional(),
  budgetPeriod: isoTime.nullable().optional(),
  status: agentAutomationRunStatusSchema,
  reason: z.string().nullable(),
  inputSnapshot: agentAssignmentSnapshotSchema.nullable(),
  latestSnapshot: agentAssignmentSnapshotSchema.nullable(),
  startedAt: isoTime.nullable(),
  endedAt: isoTime.nullable(),
  checkedAt: isoTime.nullable(),
  createdAt: isoTime,
  updatedAt: isoTime,
})
export type AgentAutomationRun = z.infer<typeof agentAutomationRunSchema>

export const agentAutomationDraftSchema = z.strictObject({
  id: z.uuid(),
  previousId: z.uuid().optional(),
  definition: agentAutomationDefinitionSchema,
  target: agentAutomationTargetSchema,
})
export type AgentAutomationDraft = z.infer<typeof agentAutomationDraftSchema>
export const agentAutomationStateSchema = z.object({
  draft: agentAutomationDraftSchema,
  saved: z
    .object({
      rule: agentAutomationRuleSchema,
      runs: z.array(agentAutomationRunSchema),
      budgetUsage: z
        .object({ startsAt: isoTime, endsAt: isoTime, used: z.number().int().nonnegative() })
        .optional(),
    })
    .nullable(),
})
export const reviseAgentAutomationDraftSchema = z.strictObject({
  id: z.uuid(),
  clientUpdatedAt: isoTime,
  definition: agentAutomationDefinitionSchema.safeExtend({
    outputPath: agentAutomationDefinitionSchema.shape.outputPath.unwrap(),
  }),
})
export type ReviseAgentAutomationDraft = z.infer<typeof reviseAgentAutomationDraftSchema>
