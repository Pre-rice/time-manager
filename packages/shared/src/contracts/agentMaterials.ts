import { z } from 'zod'

export const agentUploadInputSchema = z.strictObject({
  id: z.uuid(),
  name: z
    .string()
    .min(1)
    .max(1_000)
    .refine((value) => !/[\r\n\0]/.test(value), '文件名含无效字符'),
  contentType: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/),
  size: z.number().int().nonnegative().safe(),
})
export type AgentUploadInput = z.infer<typeof agentUploadInputSchema>

export const assignmentFileReferenceSchema = z.object({
  fileId: z.string().regex(/^\d+$/),
  label: z.string(),
  kind: z.enum(['file', 'image']),
})
export const assignmentMaterialSchema = z.object({
  courseId: z.string().regex(/^\d+$/),
  assignmentId: z.string().regex(/^\d+$/),
  title: z.string(),
  sourceUrl: z.url(),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
  lockAt: z.iso.datetime({ offset: true }).nullable(),
  submissionTypes: z.array(z.string()),
  text: z.string(),
  files: z.array(assignmentFileReferenceSchema),
  unresolved: z.array(z.object({ url: z.string(), label: z.string() })),
  issues: z.array(z.string()),
})
export type AssignmentMaterial = z.infer<typeof assignmentMaterialSchema>
export const agentArtifactStateSchema = z.enum(['pending', 'saved', 'failed', 'deleted'])
export const agentArtifactSchema = z.object({
  id: z.uuid(),
  materialId: z.uuid().nullable(),
  executionId: z.uuid().nullable(),
  fileId: z.string().nullable(),
  name: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  state: agentArtifactStateSchema,
  error: z.string().nullable(),
  downloadUrl: z.string().nullable(),
  version: z.number().int().positive().optional(),
})
export type AgentArtifact = z.infer<typeof agentArtifactSchema>
export const agentArtifactResponseSchema = z.object({ artifact: agentArtifactSchema })
