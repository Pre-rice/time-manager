import { z } from 'zod'

export const agentFileAccessSchema = z.enum(['read-only', 'workspace-write', 'full-access'])
export const agentToolPolicySchema = z.strictObject({
  fileAccess: agentFileAccessSchema,
  approval: z.enum(['ask', 'never']),
})
export type AgentToolPolicy = z.infer<typeof agentToolPolicySchema>

const path = z.string().min(1).max(4_000)
const offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const AGENT_RUNNER_TEMPORARY_IMPORT_VERSION = '0.1.0'
export const agentRunCommandSchema = z.strictObject({
  type: z.literal('run_command'),
  command: z
    .string()
    .min(1)
    .max(128_000)
    .describe(
      'Windows PowerShell 命令。计算脚本、检查文本和页图等临时文件用 Join-Path $env:TEMP 取路径。',
    ),
  cwd: path
    .optional()
    .describe(
      '默认使用已选工作区，通常省略。受限模式下可填写工作区内的子目录。调用技能脚本时用脚本绝对路径，工作目录仍用工作区。',
    ),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(2_147_483_647)
    .optional()
    .describe('仅用户明确要求命令时限时填写，其他情况必须省略，默认持续执行直到结束或用户停止'),
})
export const agentRunCommandInputSchema = agentRunCommandSchema.omit({ type: true })
/** 每页限制控制上下文和传输内存，不限制文件总大小。 */
export const agentLocalOperationSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list_files'), path, offset: offset.default(0) }),
  z.strictObject({ type: z.literal('read_image'), path }),
  z.strictObject({
    type: z.literal('read_file'),
    path,
    offset: offset.default(0),
    length: z.number().int().min(1).max(16_384).default(12_000),
  }),
  z.strictObject({
    type: z.literal('write_file'),
    path,
    content: z
      .string()
      .max(128_000)
      .describe(
        String.raw`原样写入。JSON 参数示例 {"content":"$\\frac{1}{2}$"} 写出的公式为 $\frac{1}{2}$。`,
      ),
    // 创建时为null；覆盖或追加须先读取真实指纹，避免意外覆盖用户修改。
    expectedSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    append: z.boolean().default(false),
  }),
  agentRunCommandSchema,
  z.strictObject({ type: z.literal('list_skills'), offset: offset.default(0) }),
  z.strictObject({
    type: z.literal('read_skill'),
    name: z.string().min(1).max(200),
    offset: offset.default(0),
  }),
  z.strictObject({
    type: z.literal('import_artifact'),
    artifactId: z.uuid(),
    path,
    temporary: z
      .literal(true)
      .optional()
      .describe('临时读题时取 true，path 只填文件名且 expectedSha256 取 null'),
    expectedSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  z.strictObject({
    type: z.literal('publish_file'),
    path,
    name: z
      .string()
      .min(1)
      .max(1_000)
      .optional()
      .describe('通常省略，自动使用实际文件名。只有用户明确要求给网页副本改名时才填写。'),
    contentType: z.string().min(1).max(200),
  }),
])
export const agentDeliveryInputSchema = z.strictObject({
  attemptId: z.uuid(),
  name: z.string().min(1).max(1_000),
  contentType: z.string().min(1).max(200),
  size: z.number().int().nonnegative().safe(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
export type AgentLocalOperation = z.infer<typeof agentLocalOperationSchema>

export const agentToolCapabilitySchema = agentToolPolicySchema.extend({
  executor: z.literal('windows-job'),
  enforcement: z.enum(['partial', 'unrestricted']),
})

export const agentExecutionOutputInputSchema = z.strictObject({
  attemptId: z.uuid(),
  stream: z.enum(['stdout', 'stderr']),
  offset,
  data: z
    .string()
    .max(43_692)
    .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
})
export const agentExecutionOutputSchema = z.object({
  stream: z.enum(['stdout', 'stderr']),
  offset,
  data: z.string(),
  nextOffset: offset,
  complete: z.boolean(),
})

export const agentLocalResultSchema = z.strictObject({
  type: z.string(),
  // 文件内容和输出均为一页；完整内容留在原文件和分页接口。
  value: z.unknown(),
})
