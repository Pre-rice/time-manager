import { z } from 'zod'
import { agentAssignmentSnapshotSchema, agentAssignmentSourceSchema } from './agentAutomation.js'

const id = z.string().regex(/^\d+$/)
const instant = z.iso.datetime({ offset: true })
export const schoolIntakeKindSchema = z.enum(['course', 'exam', 'paper'])
export const schoolIntakeModeSchema = z.enum(['automatic', 'confirm'])
export const schoolIntakeRuleSchema = z.object({
  kind: schoolIntakeKindSchema,
  mode: schoolIntakeModeSchema,
  revision: z.number().int().nonnegative(),
})
export const schoolIntakeCardSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('policy'),
    id: z.uuid(),
    before: z.array(schoolIntakeRuleSchema),
    mode: z.union([
      schoolIntakeModeSchema,
      z.record(schoolIntakeKindSchema, schoolIntakeModeSchema),
    ]),
    appliedAt: instant.nullable(),
  }),
  z.object({
    type: z.literal('review'),
    id: z.uuid(),
    kind: schoolIntakeKindSchema,
    semesterId: z.string(),
    semesterName: z.string(),
    entries: z.array(z.object({ title: z.string(), detail: z.string(), removed: z.boolean() })),
    appliedAt: instant.nullable(),
    expired: z.boolean().optional(),
    skipped: z.number().int().nonnegative().optional(),
  }),
])
export type SchoolIntakeCard = z.infer<typeof schoolIntakeCardSchema>
export type SchoolIntakeKind = z.infer<typeof schoolIntakeKindSchema>
export type SchoolIntakeRule = z.infer<typeof schoolIntakeRuleSchema>

export const agentSchoolInventorySchema = z.object({
  id: z.uuid(),
  termId: z.string().min(1),
  courses: z.array(z.object({ id, name: z.string() })),
  createdAt: instant,
  assignments: z.array(
    z.object({
      courseId: id,
      assignmentId: id,
      title: z.string(),
      completed: z.boolean(),
      sourceUrl: z.url().nullable(),
    }),
  ),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
})
export type AgentSchoolInventory = z.infer<typeof agentSchoolInventorySchema>
export const schoolSubmissionReceiptSchema = z.object({
  id,
  assignmentId: id,
  userId: id,
  type: z.string().nullable(),
  state: z.enum(['unsubmitted', 'submitted', 'pending_review', 'graded']),
  attempt: z.number().int().nonnegative().nullable(),
  submittedAt: instant.nullable(),
  extraAttempts: z.number().int().nonnegative().nullable(),
  files: z.array(
    z.object({
      id,
      name: z.string(),
      size: z.number().int().nonnegative(),
      contentType: z.string(),
      uuid: z.string().min(1),
    }),
  ),
})
export const localReviewGrantSchema = z.strictObject({
  port: z.number().int().min(49152).max(65535),
  ticket: z
    .string()
    .regex(/^[\w-]+\.[a-f0-9]{64}$/)
    .max(24_000),
})
export type LocalReviewGrant = z.infer<typeof localReviewGrantSchema>

export const schoolSubmissionFileSchema = z.object({
  artifactId: z.uuid(),
  name: z.string().min(1),
  contentType: z.string().min(1),
  size: z.number().int().nonnegative().safe(),
  openOnDevice: z.literal(true).optional(),
  localReview: localReviewGrantSchema.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  stage: z.enum(['pending', 'preparing', 'uploading', 'uploaded', 'verified', 'unknown']),
  schoolFileId: id.nullable(),
  schoolIdentity: z
    .object({
      id,
      name: z.string(),
      size: z.number().int().nonnegative(),
      contentType: z.string(),
      uuid: z.string().min(1),
    })
    .nullable(),
})
export const agentSchoolSubmissionSchema = z.object({
  id: z.uuid(),
  taskId: z.uuid(),
  source: agentAssignmentSourceSchema,
  title: z.string(),
  inputSnapshot: agentAssignmentSnapshotSchema,
  baseline: schoolSubmissionReceiptSchema,
  resubmit: z.boolean(),
  files: z.array(schoolSubmissionFileSchema).min(1),
  status: z.enum([
    'draft',
    'approved',
    'preparing',
    'uploading',
    'uploaded',
    'submitting',
    'unknown',
    'submitted',
    'failed',
    'stopped',
    'invalidated',
  ]),
  error: z.string().nullable(),
  responseReceipt: schoolSubmissionReceiptSchema.nullable(),
  verifiedReceipt: schoolSubmissionReceiptSchema.nullable(),
  approvedAt: instant.nullable(),
  stopRequestedAt: instant.nullable(),
  createdAt: instant,
  updatedAt: instant,
})
export type AgentSchoolSubmission = z.infer<typeof agentSchoolSubmissionSchema>
export const prepareAgentSchoolSubmissionSchema = z
  .strictObject({
    source: agentAssignmentSourceSchema,
    artifactIds: z.array(z.uuid()).min(1),
    resubmit: z.boolean(),
  })
  .refine((value) => new Set(value.artifactIds).size === value.artifactIds.length, {
    message: '同一成果不能重复选择',
  })
export type PrepareAgentSchoolSubmission = z.infer<typeof prepareAgentSchoolSubmissionSchema>
export const approveAgentSchoolSubmissionSchema = z.strictObject({
  clientUpdatedAt: instant,
})
