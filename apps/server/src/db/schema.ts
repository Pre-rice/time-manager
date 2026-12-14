import { sql, type SQL } from 'drizzle-orm'
import type { AgentModelState } from '../types.js'
import type {
  AgentTask,
  ItemCommand,
  AssignmentMaterial,
  AgentArtifact,
  AgentMemoryScope,
  AgentDeviceCapabilities,
  AgentExecutionSpec,
  AgentExecutionStatus,
  AgentExecutionResult,
  AgentAutomationDefinition,
  AgentAutomationDraft,
  AgentAutomationRule,
  AgentAutomationRun,
  AgentAssignmentSnapshot,
  AgentSchoolSubmission,
  AgentAssignmentSource,
  SchoolIntakeCard,
  SchoolIntakeRule,
} from '@tm/shared/contracts'
import {
  boolean,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

/**
 * 契约真相源 —— 全部业务表定义。
 *
 * 约定（见 docs/drafts/P0-契约与骨架设计.md 第五节）：
 *   - 每张业务表都有 `user_id`，且查询**必须**带租户条件。
 *   - 时间一律 `timestamptz` 存 UTC；结束时刻由 `endAtExpr` 算出，不存列。
 *   - `updated_at` 由数据库触发器维护（P0 后补），不靠应用层写。
 *   - 枚举用 text + CHECK，不用 pg enum —— 日程类型「后续可扩展」，
 *     加取值时 CHECK 改一行，pg enum 要 ALTER TYPE 且有事务限制。
 *   - 删除一律软删除（`deleted_at`）。
 */

/** 所有带 `updated_at` 的表共用：由数据库触发器维护，应用层写入会被覆盖 */
const updatedAt = timestamp('updated_at', { withTimezone: true, mode: 'date' })
  .notNull()
  .default(sql`now()`)

const createdAt = timestamp('created_at', { withTimezone: true, mode: 'date' })
  .notNull()
  .default(sql`now()`)

/** 日程 Agent 的持久任务；变更前后值与日程在同一事务内保存。 */
export const agentTasks = pgTable(
  'agent_tasks',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => agentConversations.id),
    workItemId: uuid('work_item_id').references(() => agentWorkItems.id),
    workRevision: integer('work_revision').notNull().default(1),
    summary: text('summary'),
    modelState: jsonb('model_state').$type<AgentModelState>(),
    memoryVersions: jsonb('memory_versions')
      .$type<{ id: string; version: number }[]>()
      .notNull()
      .default([]),
    superseded: boolean('superseded').notNull().default(false),
    source: text('source').$type<'feishu'>(),
    status: text('status').$type<AgentTask['status']>().notNull(),
    mode: text('mode').$type<AgentTask['mode']>().notNull(),
    messages: jsonb('messages').$type<AgentTask['messages']>().notNull(),
    activity: jsonb('activity').$type<AgentTask['activity']>().notNull().default([]),
    plan: jsonb('plan').$type<ItemCommand[]>(),
    automationDraft: jsonb('automation_draft').$type<AgentAutomationDraft>(),
    preview: jsonb('preview').$type<AgentTask['preview']>(),
    changes: jsonb('changes').$type<import('../services/items/plan.js').ItemChange[]>(),
    result: jsonb('result').$type<AgentTask['result']>(),
    schoolIntake: jsonb('school_intake').$type<SchoolIntakeCard>(),
    error: text('error'),
    runToken: uuid('run_token'),
    runExpiresAt: timestamp('run_expires_at', { withTimezone: true, mode: 'date' }),
    stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true, mode: 'date' }),
    committedAt: timestamp('committed_at', { withTimezone: true, mode: 'date' }),
    undoneAt: timestamp('undone_at', { withTimezone: true, mode: 'date' }),
    createdAt,
    updatedAt,
  },
  (t) => [
    index('idx_agent_tasks_user').on(t.userId),
    index('idx_agent_tasks_work').on(t.userId, t.workItemId),
    check(
      'ck_agent_tasks_status',
      sql`${t.status} in ('running','needs_input','preview','verified','verification_pending','failed','stopped','interrupted','undone')`,
    ),
    check('ck_agent_tasks_mode', sql`${t.mode} in ('preview','execute')`),
    check('ck_agent_tasks_source', sql`${t.source} is null or ${t.source} = 'feishu'`),
    check('ck_agent_tasks_work_revision', sql`${t.workRevision} > 0`),
    check('ck_agent_tasks_memory_versions', sql`jsonb_typeof(${t.memoryVersions}) = 'array'`),
    check(
      'ck_agent_tasks_automation_draft',
      sql`${t.automationDraft} is null or (jsonb_typeof(${t.automationDraft}) = 'object' and ${t.automationDraft}->>'id' is not null and jsonb_typeof(${t.automationDraft}->'definition') = 'object' and jsonb_typeof(${t.automationDraft}->'target') = 'object')`,
    ),
  ],
)

/** 会话只组织历史；同一会话可以承载多个互不打断的工作事项。 */
export const agentConversations = pgTable(
  'agent_conversations',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    isMain: boolean('is_main').notNull().default(false),
    createdAt,
  },
  (t) => [
    uniqueIndex('uq_agent_conversation_main')
      .on(t.userId)
      .where(sql`${t.isMain} = true`),
  ],
)

export const agentWorkItems = pgTable(
  'agent_work_items',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => agentConversations.id),
    goal: text('goal').notNull(),
    revision: integer('revision').notNull().default(1),
    scopes: jsonb('scopes').$type<AgentMemoryScope[]>().notNull().default([]),
    createdAt,
    updatedAt,
  },
  (t) => [
    index('idx_agent_work_user').on(t.userId, t.conversationId),
    check('ck_agent_work_revision', sql`${t.revision} > 0`),
    check('ck_agent_work_scopes', sql`jsonb_typeof(${t.scopes}) = 'array'`),
  ],
)

export const agentSchoolWorkItems = pgTable(
  'agent_school_work_items',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    courseId: text('course_id').notNull(),
    assignmentId: text('assignment_id').notNull(),
    workItemId: uuid('work_item_id').notNull().references(() => agentWorkItems.id, { onDelete: 'cascade' }),
  },
  (t) => [
    uniqueIndex('uq_agent_school_work_source').on(t.userId, t.courseId, t.assignmentId),
    uniqueIndex('uq_agent_school_work_item').on(t.workItemId),
  ],
)

/** 设备仅持有可撤销的协议凭据，不持有用户完整会话。 */
export const agentDevices = pgTable(
  'agent_devices',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').$type<'local' | 'cloud'>().notNull(),
    credentialHash: text('credential_hash').notNull(),
    capabilities: jsonb('capabilities').$type<AgentDeviceCapabilities>().notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt,
    updatedAt,
  },
  (t) => [
    index('idx_agent_devices_user').on(t.userId),
    uniqueIndex('uq_agent_device_credential').on(t.credentialHash),
    check('ck_agent_device_kind', sql`${t.kind} in ('local','cloud')`),
    check('ck_agent_device_name', sql`length(${t.name}) between 1 and 200`),
    check(
      'ck_agent_device_capabilities',
      sql`jsonb_typeof(${t.capabilities}) = 'object' and ${t.capabilities}->>'protocolVersion' = '1'`,
    ),
  ],
)

/** 每行是一份不可改写的规则版本；撤销不删除授权来源。 */
export const agentAutomationRules = pgTable(
  'agent_automation_rules',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').notNull(),
    previousId: uuid('previous_id').references((): AnyPgColumn => agentAutomationRules.id),
    version: integer('version').notNull(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => agentConversations.id),
    definition: jsonb('definition').$type<AgentAutomationDefinition>().notNull(),
    target: jsonb('target').$type<AgentAutomationRule['target']>().notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt,
    updatedAt,
  },
  (t) => [
    index('idx_agent_automation_user').on(t.userId),
    uniqueIndex('uq_agent_automation_version').on(t.userId, t.familyId, t.version),
    uniqueIndex('uq_agent_automation_active')
      .on(t.userId, t.familyId)
      .where(sql`${t.revokedAt} is null`),
    check('ck_agent_automation_version', sql`${t.version} > 0`),
    check(
      'ck_agent_automation_definition',
      sql`jsonb_typeof(${t.definition}) = 'object' and ${t.definition}->>'allowedAction' = 'prepare_local' and (${t.definition}->>'modelSteps')::numeric > 0`,
    ),
    check('ck_agent_automation_target', sql`jsonb_typeof(${t.target}) = 'object'`),
  ],
)

/** 固定运行标识使扫描、服务重启和设备重连不能重复建立副作用任务。 */
export const agentAutomationRuns = pgTable(
  'agent_automation_runs',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => agentAutomationRules.id, { onDelete: 'cascade' }),
    targetKey: text('target_key').notNull(),
    familyId: uuid('family_id'),
    source: jsonb('source').$type<AgentAssignmentSource>(),
    budgetPeriod: timestamp('budget_period', { withTimezone:true, mode:'date' }),
    status: text('status').$type<AgentAutomationRun['status']>().notNull().default('waiting'),
    reason: text('reason'),
    inputSnapshot: jsonb('input_snapshot').$type<AgentAssignmentSnapshot>(),
    latestSnapshot: jsonb('latest_snapshot').$type<AgentAssignmentSnapshot>(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
    checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'date' }),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex('uq_agent_automation_target').on(t.ruleId, t.targetKey),
    uniqueIndex('uq_agent_automation_family_target').on(t.userId,t.familyId,t.targetKey),
    index('idx_agent_automation_due').on(t.status, t.checkedAt),
    index('idx_agent_automation_run_user').on(t.userId, t.ruleId),
    check(
      'ck_agent_automation_run_status',
      sql`${t.status} in ('waiting','starting','running','finished','interrupted','expired','revoked','stop_requested','source_changed','not_needed')`,
    ),
  ],
)

/** 只有完整成功的同步才能生成存量清单；版本不可覆盖，供规则开启时精确选择。 */
export const agentSchoolInventories = pgTable('agent_school_inventories',{
  id:uuid('id').primaryKey(),
  userId:uuid('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),
  termId:text('term_id').notNull(),
  courses:jsonb('courses').$type<{id:string;name:string}[]>().notNull(),
  assignments: jsonb('assignments').$type<{
    courseId: string
    assignmentId: string
    title: string
    completed: boolean
    sourceUrl: string | null
    // 缺字段表示旧版未记录，null 表示平台本次未列出该时间。
    dueAt?: string | null
    lockAt?: string | null
  }[]>().notNull(),
  createdAt,
},t=>[index('idx_agent_school_inventory').on(t.userId,t.termId,t.createdAt)])

/** 精确批准、外部请求发送阶段和真实回执持久保存，未知结果不重放。 */
export const agentSchoolSubmissions = pgTable('agent_school_submissions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  taskId: uuid('task_id').notNull().references(() => agentTasks.id, { onDelete: 'cascade' }),
  definition: jsonb('definition').$type<Pick<AgentSchoolSubmission,
    'source' | 'title' | 'inputSnapshot' | 'baseline' | 'resubmit'>>().notNull(),
  files: jsonb('files').$type<AgentSchoolSubmission['files']>().notNull(),
  status: text('status').$type<AgentSchoolSubmission['status']>().notNull().default('draft'),
  error: text('error'),
  runToken: uuid('run_token'),
  approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
  stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true, mode: 'date' }),
  responseReceipt: jsonb('response_receipt').$type<AgentSchoolSubmission['responseReceipt']>(),
  rawResponse: jsonb('raw_response').$type<unknown>(),
  verifiedReceipt: jsonb('verified_receipt').$type<AgentSchoolSubmission['verifiedReceipt']>(),
  createdAt, updatedAt,
}, t => [
  index('idx_agent_school_submission_user').on(t.userId, t.taskId),
  uniqueIndex('uq_agent_school_submission_active').on(t.userId, sql`(${t.definition}->'source'->>'courseId')`, sql`(${t.definition}->'source'->>'assignmentId')`)
    .where(sql`${t.status} in ('approved','preparing','uploading','uploaded','submitting','unknown')`),
  check('ck_agent_school_submission_status', sql`${t.status} in ('draft','approved','preparing','uploading','uploaded','submitting','unknown','submitted','failed','stopped','invalidated')`),
  check('ck_agent_school_submission_files', sql`jsonb_typeof(${t.files}) = 'array' and jsonb_array_length(${t.files}) > 0`),
  check('ck_agent_school_submission_approval', sql`${t.status} not in ('approved','preparing','uploading','uploaded','submitting','unknown','submitted') or ${t.approvedAt} is not null`),
  check('ck_agent_school_submission_receipt', sql`${t.status} <> 'submitted' or (${t.responseReceipt} is not null and ${t.verifiedReceipt} is not null)`),
])

/** 执行资格固定到设备、事项修订及记忆版本；过期不重新入队。 */
export const agentExecutions = pgTable(
  'agent_executions',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => agentWorkItems.id, { onDelete: 'cascade' }),
    workRevision: integer('work_revision').notNull(),
    memoryFingerprint: text('memory_fingerprint').notNull(),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => agentDevices.id, { onDelete: 'cascade' }),
    toolCallId: text('tool_call_id').notNull(),
    spec: jsonb('spec').$type<AgentExecutionSpec>().notNull(),
    status: text('status').$type<AgentExecutionStatus>().notNull().default('queued'),
    reason: text('reason'),
    attemptId: uuid('attempt_id'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    sequence: integer('sequence').notNull().default(0),
    checkpoint: jsonb('checkpoint').$type<{
      phase: 'claimed' | 'inspecting' | 'executing' | 'stopping'
      message: string
    }>(),
    result: jsonb('result').$type<AgentExecutionResult>(),
    stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true, mode: 'date' }),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
    createdAt,
    updatedAt,
  },
  (t) => [
    index('idx_agent_execution_user_work').on(t.userId, t.workItemId),
    index('idx_agent_execution_device').on(t.deviceId),
    uniqueIndex('uq_agent_execution_tool').on(t.userId, t.workItemId, t.workRevision, t.toolCallId),
    uniqueIndex('uq_agent_execution_device_active')
      .on(t.deviceId)
      .where(sql`${t.status} in ('running','stop_requested','unknown') and ${t.endedAt} is null`),
    check(
      'ck_agent_execution_status',
      sql`${t.status} in ('queued','running','stop_requested','stopped','succeeded','failed','unknown','invalidated')`,
    ),
    check(
      'ck_agent_execution_spec',
      sql`jsonb_typeof(${t.spec}) = 'object' and ${t.spec}->>'kind' in ('inspect_environment','local_tool')`,
    ),
    check(
      'ck_agent_execution_revision',
      sql`${t.workRevision} > 0 and ${t.sequence} >= 0 and length(${t.toolCallId}) between 1 and 200`,
    ),
    check(
      'ck_agent_execution_attempt',
      sql`(${t.attemptId} is null) = (${t.leaseExpiresAt} is null)
      and (${t.status} not in ('running','stop_requested','succeeded','failed','unknown') or ${t.attemptId} is not null)`,
    ),
  ],
)

/** 日志分块独立保存，游标是原始字节偏移；不把完整日志塞进任务JSON。 */
export const agentExecutionOutput = pgTable(
  'agent_execution_output',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    executionId: uuid('execution_id')
      .notNull()
      .references(() => agentExecutions.id, { onDelete: 'cascade' }),
    stream: text('stream').$type<'stdout' | 'stderr'>().notNull(),
    offset: bigint('offset', { mode: 'number' }).notNull(),
    data: text('data').notNull(),
    byteLength: integer('byte_length').notNull(),
    createdAt,
  },
  (t) => [
    uniqueIndex('uq_agent_execution_output_cursor').on(t.executionId, t.stream, t.offset),
    index('idx_agent_execution_output_user').on(t.userId, t.executionId),
    check(
      'ck_agent_execution_output',
      sql`${t.stream} in ('stdout','stderr') and ${t.offset} >= 0 and ${t.byteLength} between 1 and 32768`,
    ),
  ],
)

/** 回执先存后回应；迟到报告保留诊断，但不能成为正式结果。 */
export const agentExecutionReceipts = pgTable(
  'agent_execution_receipts',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    executionId: uuid('execution_id')
      .notNull()
      .references(() => agentExecutions.id, { onDelete: 'cascade' }),
    payload: jsonb('payload').$type<AgentExecutionResult>().notNull(),
    accepted: boolean('accepted').notNull(),
    createdAt,
  },
  (t) => [
    index('idx_agent_execution_receipts_execution').on(t.userId, t.executionId),
    check(
      'ck_agent_execution_receipt',
      sql`jsonb_typeof(${t.payload}) = 'object' and ${t.payload}->>'outcome' in ('succeeded','failed','stopped','unknown')`,
    ),
  ],
)

/** 现行约定与修订证据分存；遗忘保留墓碑，禁止从旧过程自动复活。 */
export const agentMemories = pgTable(
  'agent_memories',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: jsonb('scope').$type<AgentMemoryScope>().notNull(),
    scopeKey: text('scope_key').notNull(),
    topic: text('topic').notNull(),
    content: text('content'),
    version: integer('version').notNull().default(1),
    deleted: boolean('deleted').notNull().default(false),
    sourceTaskId: uuid('source_task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    sourceRequestId: uuid('source_request_id').notNull(),
    sourceQuote: text('source_quote').notNull(),
    updatedAt,
  },
  (t) => [
    uniqueIndex('uq_agent_memory_topic').on(t.userId, t.scopeKey, t.topic),
    check('ck_agent_memory_version', sql`${t.version} > 0`),
    check(
      'ck_agent_memory_content',
      sql`(${t.deleted} and ${t.content} is null) or (not ${t.deleted} and length(${t.content}) between 1 and 2000)`,
    ),
    check(
      'ck_agent_memory_scope',
      sql`jsonb_typeof(${t.scope}) = 'object'
    and ${t.scope}->>'kind' in ('account','course','project','work')
    and jsonb_typeof(${t.scope}->'key') = 'string' and length(${t.scope}->>'key') <= 200
    and ((${t.scope}->>'kind' = 'account') = (${t.scope}->>'key' = ''))
    and (${t.scope}->>'kind' <> 'work' or ${t.scope}->>'key' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')`,
    ),
    check(
      'ck_agent_memory_source',
      sql`length(${t.topic}) between 1 and 120 and length(${t.sourceQuote}) between 1 and 8000`,
    ),
  ],
)

export const agentMemoryRevisions = pgTable(
  'agent_memory_revisions',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    memoryId: uuid('memory_id')
      .notNull()
      .references(() => agentMemories.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    content: text('content'),
    operation: text('operation').$type<'save' | 'replace' | 'forget'>().notNull(),
    sourceTaskId: uuid('source_task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    sourceRequestId: uuid('source_request_id').notNull(),
    sourceQuote: text('source_quote').notNull(),
    createdAt,
  },
  (t) => [
    uniqueIndex('uq_agent_memory_revision').on(t.memoryId, t.version),
    check(
      'ck_agent_memory_revision',
      sql`${t.version} > 0 and ${t.operation} in ('save','replace','forget')
    and length(${t.sourceQuote}) between 1 and 8000
    and ((${t.operation} = 'forget' and ${t.content} is null)
      or (${t.operation} <> 'forget' and length(${t.content}) between 1 and 2000))`,
    ),
  ],
)

/** 作业正文快照与原件目录；不把学校会话或签名下载地址写入元信息。 */
export const agentMaterials = pgTable(
  'agent_materials',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    sourceId: text('source_id').notNull(),
    detail: jsonb('detail')
      .$type<AssignmentMaterial & { inputSnapshot?: AgentAssignmentSnapshot }>()
      .notNull(),
    createdAt,
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('uq_agent_material_task_source').on(t.taskId, t.sourceId),
    index('idx_agent_material_user').on(t.userId),
  ],
)

export const agentArtifacts = pgTable(
  'agent_artifacts',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    materialId: uuid('material_id').references(() => agentMaterials.id, { onDelete: 'cascade' }),
    executionId: uuid('execution_id').references(() => agentExecutions.id, { onDelete: 'cascade' }),
    storageId: uuid('storage_id'),
    upload: boolean('upload').notNull().default(false),
    uploadExpiresAt: timestamp('upload_expires_at', { withTimezone: true }),
    fileId: text('file_id').notNull(),
    name: text('name').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256'),
    state: text('state').$type<AgentArtifact['state']>().notNull(),
    error: text('error'),
    runToken: uuid('run_token').notNull(),
    createdAt,
  },
  (t) => [
    uniqueIndex('uq_agent_artifact_material_file').on(t.materialId, t.fileId),
    uniqueIndex('uq_agent_artifact_execution').on(t.executionId),
    index('idx_agent_artifact_user').on(t.userId),
    check('ck_agent_artifact_state', sql`${t.state} in ('pending','saved','failed','deleted')`),
    check('ck_agent_artifact_size', sql`${t.size} >= 0`),
    check(
      'ck_agent_artifact_source',
      sql`num_nonnulls(${t.materialId}, ${t.executionId}) + (${t.upload})::int = 1`,
    ),
    check(
      'ck_agent_artifact_saved',
      sql`${t.state} <> 'saved' or (${t.sha256} is not null and ${t.sha256} ~ '^[a-f0-9]{64}$')`,
    ),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 用户与会话
// ─────────────────────────────────────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    username: text('username').notNull(),
    passwordHash: text('password_hash').notNull(),
    schoolIntake: jsonb('school_intake').$type<SchoolIntakeRule[]>().notNull().default([]),
    createdAt,
    updatedAt,
  },
  (t) => [uniqueIndex('uq_users_username').on(sql`lower(${t.username})`)],
)

/**
 * 有状态会话（不用无状态 JWT）—— 为了「登出即失效」与「可撤销」。
 * `token_hash` 存哈希不存明文：数据库泄露时无法直接冒用。
 * 代价（已接受）：无法反查「这个 token 属于哪台设备」，故做不了「查看登录设备」。
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt,
  },
  (t) => [
    uniqueIndex('uq_sessions_token_hash').on(t.tokenHash),
    index('idx_sessions_user').on(t.userId),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 登录限流
// ─────────────────────────────────────────────────────────────────────────────

export const loginAttempts = pgTable(
  'login_attempts',
  {
    key: text('key').primaryKey(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull(),
  },
  (t) => [index('idx_login_attempts_window').on(t.windowStart)],
)

// ─────────────────────────────────────────────────────────────────────────────
// 日程（含准备时段）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 时间存储：`start_at` + `duration_min` 为真相源，**结束时刻由表达式算出**。
 *
 * - 用 duration 而非独立的 end 时刻作为真相源：重复日程每次发生要重算结束时刻，
 *   存时长可避免跨夏令时的结束时刻漂移（见 ARCHITECTURE.md 数据节）。
 * - 后果：界面上改结束时间 → 实际改的是 duration_min。
 * - 全天事件：`is_all_day = true`，`start_at` 为当天 00:00、`duration_min = 1440`。
 */
export const events = pgTable(
  'events',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** event | class | exam | preparation（可扩展，故用 text + CHECK） */
    type: text('type').notNull().default('event'),
    title: text('title').notNull(),
    description: text('description'),
    /**
     * **地点。可空** —— 用户要求「日程和待办都加一个地点属性，可选填」。
     *
     * 为什么不做成必填：多数日程本来就没有明确地点，强制填只会让人瞎填一个，
     * 那样这个字段就没有信息量了。契约与界面都按「有值才显示」处理。
     */
    location: text('location'),

    isAllDay: boolean('is_all_day').notNull().default(false),

    /**
     * 重点标记 —— 与 `tasks.is_important` **同构**（都是布尔值，不是优先级数字）。
     *
     * 为什么两处统一用布尔值而不是优先级数字：旧项目最初用 `priority`（0–3），
     * 后来在一次数据模型重构里**专门删掉了它**，换成 `is_important`
     * （见 `docs/架构复核.md`）。理由是多档优先级在实际使用中并不会被认真维护，
     * 而「重要 / 不重要」是真实会被用到的二元判断。日程这里沿用同一结论，
     * 避免出现「待办用布尔、日程用数字」这种无谓的不一致。
     */
    isImportant: boolean('is_important').notNull().default(false),

    /** 可空**仅**表示数据源明确没有时间；解析失败是错误，不入库（落 ingest_failures） */
    startAt: timestamp('start_at', { withTimezone: true, mode: 'date' }),
    durationMin: integer('duration_min'),

    /**
     * IANA 时区标识，展开重复时用于还原本地墙钟时间
     */
    tzid: text('tzid').notNull().default('Asia/Shanghai'),
    /**
     * RFC 5545 重复规则；`null` = 不重复。
     *
     * 准备时段**可以**自己重复（2026-09-14 拆掉了原来那条「准备时段不得带 rrule」）。
     * 例外行**不许**带（`ck_events_occurrence_rrule`）—— 它是某一次的替身，不再展开。
     */
    rrule: text('rrule'),

    /** manual | fudan | feishu */
    source: text('source').notNull().default('manual'),
    /** 抓取数据的外部唯一标识；手动数据为 null */
    externalId: text('external_id'),
    /** 用户改过 → 抓取不再覆盖，记一条冲突 */
    userModified: boolean('user_modified').notNull().default(false),
    /** 用户在教务侧看不到这条了 → 标记而非删除 */
    missingFromSource: boolean('missing_from_source').notNull().default(false),

    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),

    // ── 准备时段的父引用（单父，已定案）──────────────────────────────────
    // 自引用外键必须用 AnyPgColumn 标注返回类型。
    // 写成 `(): typeof events.id => events.id` 会让 TS 报循环推断
    // （TS7022 / TS2577）—— 表类型引用自身的初始化器。这是 Drizzle 的已知陷阱，
    // 已实测确认（见 docs/drafts/P0-契约与骨架设计.md）。
    parentEventId: uuid('parent_event_id').references((): AnyPgColumn => events.id, {
      onDelete: 'cascade',
    }),
    parentTaskId: uuid('parent_task_id'),

    // ── 单次修改（例外行）与准备时段的锚点（2026-09-14 定案）──────────────
    //
    // 一条重复日程 = 一条源记录（带 rrule）。「只改这一次」= 建一条**例外行**：
    // 一条**普通的 events 行**，用下面两列把自己钉在系列里的某一次发生上。
    /**
     * **我属于哪条重复系列**（例外行专用，`null` = 我不是例外行）。
     *
     * ⚠️ **不复用 `parentEventId`**：那一列上挂着 `ck_events_parent_required`
     * （「不是准备时段就必无父」），而那条约束正是防旧项目孤儿准备记录的。
     * 复用会让它变成一条表达两件事的含混约束。
     *
     * 自引用外键**必须用 `AnyPgColumn` 标注返回类型**，理由与 `parentEventId`
     * 完全相同（写成 `(): typeof events.id => events.id` 会报 TS7022 / TS2577）。
     */
    seriesId: uuid('series_id').references((): AnyPgColumn => events.id, {
      onDelete: 'cascade',
    }),
    /**
     * **我是系列里哪一次的替身** —— 值是那一次的**原始**时刻（例外行的锚点）。
     *
     * 用原始时刻而不是新时刻：挪走一次之后锚点不变，`occurrenceId` 也就不变
     * （`occurrenceId` = `<源 id>@<原始时刻>`，契约里已有这一条）。
     */
    recurrenceId: timestamp('recurrence_id', { withTimezone: true, mode: 'date' }),
    /**
     * **我为系列里哪一次准备**（准备时段专用）。
     *
     * 父是**重复**日程时必填 —— 否则同一条准备会出现在每一次发生的详情里，
     * 而它是绝对时刻（第 8 次的准备会显示第一次的日期，没有意义）。
     * 父不重复、或父是待办时**必须为空**。跨行校验写不进 CHECK，由服务端做
     * （见 `services/events.ts` 的 `assertPrepAnchorRules`）。
     */
    forOccurrenceAt: timestamp('for_occurrence_at', { withTimezone: true, mode: 'date' }),
    /**
     * **这一次不上了**（例外行专用）。
     *
     * 为什么不复用 `deleted_at`：软删除的语义是「这条记录没了」，而这里是
     * 「这一次不上了，规则本身一行不动」（所以源记录不会被标 `userModified`，
     * 教务照常同步）。两者混用之后，`alive()` 这个到处都在用的过滤器
     * 会突然变成「也过滤掉被取消的发生」，而那不是它该管的事。
     *
     * 为什么加列而不是约定 `title` 之类的哨兵值：哨兵值等于让「用户真的把标题
     * 改成那个值」变成一种看不见的取消，而 `applyExceptions` 需要一个**布尔**。
     */
    occurrenceCancelled: boolean('occurrence_cancelled').notNull().default(false),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_events_type', sql`${t.type} in ('event','class','exam','preparation')`),
    check('ck_events_source', sql`${t.source} in ('manual','fudan','elearning','feishu')`),

    // ① 互斥：不得同时挂两个父（旧项目只有这一条）
    check('ck_events_parent_mutex', sql`${t.parentEventId} is null or ${t.parentTaskId} is null`),
    // ② 双向存在性：是准备时段就必有父；不是准备时段就必无父。
    //    旧项目缺这一条，于是「标记为准备却没有父」的孤儿记录可以写进库。
    check(
      'ck_events_parent_required',
      sql`(${t.type} = 'preparation' and (${t.parentEventId} is not null or ${t.parentTaskId} is not null))
          or (${t.type} <> 'preparation' and ${t.parentEventId} is null and ${t.parentTaskId} is null)`,
    ),
    // 准备时段是具体时刻，本身不重复
    //
    // ⚠️ **2026-09-14 拆掉了这条**（原 `ck_events_preparation_no_rrule`）：
    // 用户定案「准备日程可以自己重复」——旧项目硬写 `rrule = None`，
    // 导致重复日程的准备只落一次。现在的规则是**三选一**：
    // 父不重复 → 准备可重复可不重复；父重复 → 准备带锚点（`for_occurrence_at`）
    // 且自己不带规则。锚点与规则互斥由下面的 `ck_events_prep_anchor` 保证，
    // 「父重复时锚点必填」是跨行判断，写不进 CHECK，由服务端做。
    //
    // 例外行不许再带规则（防嵌套：例外行是「某一次的替身」，本身不再展开）
    check('ck_events_occurrence_rrule', sql`${t.seriesId} is null or ${t.rrule} is null`),
    // 「每次都要准备」与「只为某一次准备」互斥：同时给两者，第 8 次的准备
    // 会既按规则出现、又挂在第 1 次上 —— 那是两件事挤在一个字段里。
    check('ck_events_prep_anchor', sql`${t.rrule} is null or ${t.forOccurrenceAt} is null`),
    // 父是待办时锚点必须为空：待办没有「发生」，没有可供锚定的时刻
    check(
      'ck_events_for_occurrence_task',
      sql`${t.parentTaskId} is null or ${t.forOccurrenceAt} is null`,
    ),
    // 有时间就必须有时长（结束时刻由两者算出，缺一就算不出来）
    check(
      'ck_events_time_pair',
      sql`(${t.startAt} is null and ${t.durationMin} is null)
          or (${t.startAt} is not null and ${t.durationMin} is not null and ${t.durationMin} > 0)`,
    ),

    // 抓取数据的唯一键：建在数据库层，不用应用层「先查后插」（并发下必有竞态）
    uniqueIndex('uq_events_external')
      .on(t.userId, t.source, t.externalId)
      .where(sql`${t.externalId} is not null`),

    // ⚠️ 这里**不能**为结束时刻建表达式索引。
    //
    // 实测确认（见 docs/drafts/P0-契约与骨架设计.md §5.4 的修订）：
    // `timestamptz + interval` 在 Postgres 里是 **STABLE**，不是 IMMUTABLE ——
    // 结果依赖会话时区（DST 下 `+1 day` ≠ `+24 hours`）。
    // 因此 Postgres 拒绝把它放进索引表达式：
    //   ERROR: functions in index expression must be marked IMMUTABLE
    // 换成 `make_interval`、`interval '60 seconds'`、字符串拼接转换等写法**同样不行**，
    // 因为根子在 `timestamptz_pl_interval` 的易变性。这是 Postgres 的语义限制。
    //
    // 所以「与窗口相交」查询改为（见 docs/drafts/数据一致性与任务可靠性设计.md §八）：
    //   start_at < windowEnd                              -- 走这个索引
    //   and start_at + duration_min * interval '1 minute' > windowStart  -- 堆上过滤
    // 个人级数据量（几年几千条）下这是标准做法。
    index('idx_events_user_start').on(t.userId, t.startAt, t.durationMin),
    index('idx_events_user_alive')
      .on(t.userId)
      .where(sql`${t.deletedAt} is null`),
    // 父列必须建索引：PG 外键不自动建索引，缺了会让级联删除全表扫描
    index('idx_events_parent_event').on(t.parentEventId),
    index('idx_events_parent_task').on(t.parentTaskId),
    // 同上：`series_id` 也是自引用外键，不建索引同样会让级联删除全表扫描
    index('idx_events_series').on(t.seriesId),
    /**
     * **同一次发生只允许有一条例外行**（活着的那些）。
     *
     * 为什么必须有：`applyExceptions` 在同一锚点撞见两条例外时**直接抛错**
     * （「哪一条算数是数据问题，本模块不替它选」）—— 也就是说重复的例外行
     * 会让整个日历查询 400。所以这条唯一性是**数据完整性**，不是优化。
     *
     * 为什么带 `deleted_at is null` 的部分条件：软删除是「撤销单次修改」的
     * 落地方式（见 `services/events.ts` 的 `deleteOccurrence`），撤销之后
     * 用户还可以再改这一次。不带这个条件的话，那条例外行会被**永久占位**，
     * 后续的 upsert 全部撞唯一键 —— 表现为「撤销过一次就再也改不了这一次」。
     */
    uniqueIndex('uq_events_series_recurrence')
      .on(t.seriesId, t.recurrenceId)
      .where(sql`${t.seriesId} is not null and ${t.deletedAt} is null`),
  ],
)

/**
 * 事件的**结束时刻**表达式 —— 用于**查询与堆上过滤**，不用于建索引。
 *
 * 为什么不用 `end_at` 列（三种做法中已定案选第三种）：
 *   - **生成列**：Postgres 支持（`GENERATED ALWAYS AS (...) STORED`），
 *     但 **Drizzle 0.45.2 的 timestamp 列没有 `generatedAlwaysAs`** ——
 *     实测该 API 只存在于通用列 builder 与整数列。硬写会造成「类型上可写、
 *     数据库却拒绝写入」的不一致。
 *   - **普通列 + 触发器**：可行，但要维护一份冗余数据。
 *   - **不存该列、用表达式**（已选）：`end_at` 完全能由 `start_at` 与
 *     `duration_min` 算出，**存它就是存冗余**。能算出来的就不该另存一份 ——
 *     这与「禁止用估算值顶替真实数据」同源。
 *
 * ⚠️ **重要修订（实测得出）**：本表达式**不能**用于索引。
 * `timestamptz + interval` 是 STABLE 而非 IMMUTABLE（依赖会话时区，DST 下
 * `+1 day` ≠ `+24 hours`），Postgres 因此拒绝它入索引表达式：
 *   ERROR: functions in index expression must be marked IMMUTABLE
 * 换 `make_interval` 等写法无效 —— 根子在 `timestamptz_pl_interval`。
 * 所以重叠查询的索引侧条件用 `start_at < windowEnd`（走
 * `idx_events_user_start`），本表达式只在堆上过滤。
 */
export const endAtExpr: SQL = sql`${events.startAt} + ${events.durationMin} * interval '1 minute'`

// ─────────────────────────────────────────────────────────────────────────────
// 待办
// ─────────────────────────────────────────────────────────────────────────────

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    title: text('title').notNull(),
    description: text('description'),
    /** 地点。**可空**（理由见 `events.location`） */
    location: text('location'),

    /** DDL 可选：没有 DDL 的不进日历，只出现在列表里 */
    deadline: timestamp('deadline', { withTimezone: true, mode: 'date' }),
    isImportant: boolean('is_important').notNull().default(false),
    /** todo | in_progress | done | cancelled */
    status: text('status').notNull().default('todo'),

    source: text('source').notNull().default('manual'),
    externalId: text('external_id'),
    userModified: boolean('user_modified').notNull().default(false),
    missingFromSource: boolean('missing_from_source').notNull().default(false),

    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),

    createdAt,
    updatedAt,
  },
  (t) => [
    check(
      'ck_tasks_status',
      /*
       * 取值必须与 `TASK_STATUSES` 逐字一致。
       * `missed` = 「该做但没做成」（界面上的「取消」按钮），与 `cancelled` 不同：
       * 前者计入完成率的分母，后者不计入。见 `docs/视图与交互设计.md` §8.3.1。
       */
      sql`${t.status} in ('todo','in_progress','done','cancelled','missed')`,
    ),
    check('ck_tasks_source', sql`${t.source} in ('manual','fudan','elearning','feishu')`),
    uniqueIndex('uq_tasks_external')
      .on(t.userId, t.source, t.externalId)
      .where(sql`${t.externalId} is not null`),
    index('idx_tasks_user_status').on(t.userId, t.status),
    index('idx_tasks_user_deadline').on(t.userId, t.deadline),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 长期目标
// ─────────────────────────────────────────────────────────────────────────────

export const goals = pgTable(
  'goals',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    title: text('title').notNull(),
    description: text('description'),
    targetValue: integer('target_value'),
    currentValue: integer('current_value').notNull().default(0),
    unit: text('unit'),

    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),

    createdAt,
    updatedAt,
  },
  (t) => [
    index('idx_goals_user_alive')
      .on(t.userId)
      .where(sql`${t.deletedAt} is null`),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 日历标识（节日预设 + 自定义特殊日期）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * **当前学期** —— 每个用户一行，由**最近一次成功同步**写入（教务给出）。
 *
 * ## 为什么不塞进 `job_runs`
 *
 * `job_runs` 是**运行留痕**（失败可见性的载体，将来会被清理/轮转），
 * 而「学期起始日」是**业务数据**：今天页每天都要拿它算「第 N 教学周」。
 * 把业务数据挂在运行记录上，等于让「今天页显示什么」取决于留痕还在不在。
 *
 * ## 为什么 `start_date` / `end_date` 是 **text** 而不是 timestamptz
 *
 * 与 `calendar_markers.date` 的取舍不同（那里存的是 timestamptz + 当日 00:00，
 * 因为它要按年份做区间查询）。这里的两列是**教务给的业务日期字符串**
 * （`2026-09-06`），我们从不拿它做 SQL 日期运算，只用它算「第几周」——
 * 存成 text 就是**原样保留**：不经过任何时区换算，也就没有「差一天」的可能。
 * `packages/shared/src/fudan/types.ts` 的 `FudanSemester` 也是这么处理的。
 *
 * 用账号和教务学期限定快照。同一学期只保留各来源的最后一份可用数据。
 */
export interface SchoolSnapshotEntry {
  id: string
  kind: 'course' | 'exam' | 'paper' | 'unscheduled'
  title: string
  detail: string
  references: string[]
  absent?: true
  fingerprint?: string
  descriptionFingerprint?: string
}

export interface SchoolSnapshot {
  courses?: SchoolSnapshotEntry[]
  assessments?: SchoolSnapshotEntry[]
  checkedOn?: { courses?: string; assessments?: string }
  approvals?: import('../services/fudanSync/approvals.js').SchoolApproval[]
}

export const semesters = pgTable(
  'semesters',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** 教务侧的学期 id（如 `527`）—— 与 `events.external_id` 的第一段同源 */
    externalId: text('external_id').notNull(),
    /** 如 `2026-2027学年1学期` */
    name: text('name').notNull(),
    /** 第 1 周的**周日**（`YYYY-MM-DD`，业务日期原文） */
    startDate: text('start_date').notNull(),
    /** 学期最后一天（`YYYY-MM-DD`） */
    endDate: text('end_date').notNull(),
    /** 总周数；教务未给时为 null */
    weekCount: integer('week_count'),
    schoolSnapshot: jsonb('school_snapshot').$type<SchoolSnapshot>(),

    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex('uq_semesters_user_external').on(t.userId, t.externalId),
    check('ck_semesters_week_count', sql`${t.weekCount} is null or ${t.weekCount} > 0`),
  ],
)

/**
 * `user_id` 为 null = **系统预设**（全局共享一份）；非空 = **用户自定义**。
 *
 * 这样一条规则同时表达两种，且结构性地解决了旧项目 `SpecialDate` 无 user_id
 * 导致的「隔离不彻底」——预设本来就不该有 user_id，自定义必须有。
 *
 * `kind = 'custom'` 时可能同一天多条，故自定义唯一键**必须包含 label**，
 * 否则「同一天两个自定义标识」会被唯一约束挡住。
 * 预设（holiday / adjusted_workday）同一天只会有一条，唯一键不含 label。
 */
export const calendarMarkers = pgTable(
  'calendar_markers',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** null = 系统预设 */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),

    /** 只存日期，不存时刻 —— 用 date 语义的 timestamptz（当日 UTC 00:00） */
    date: timestamp('date', { withTimezone: true, mode: 'date' }).notNull(),
    /** holiday | adjusted_workday | custom */
    kind: text('kind').notNull(),
    label: text('label').notNull(),

    /** 预设数据集的版本号；自定义为 null */
    presetVersion: text('preset_version'),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_markers_kind', sql`${t.kind} in ('holiday','adjusted_workday','custom')`),
    // 预设：全局唯一（同一天同类型只有一条）
    uniqueIndex('uq_markers_preset')
      .on(t.date, t.kind)
      .where(sql`${t.userId} is null`),
    // 自定义：按用户 + 日期 + 类型 + 名称唯一
    uniqueIndex('uq_markers_user')
      .on(t.userId, t.date, t.kind, t.label)
      .where(sql`${t.userId} is not null`),
    // 预设不该带版本以外的私有信息；版本号只有预设才有
    check(
      'ck_markers_preset_version',
      sql`(${t.userId} is null and ${t.presetVersion} is not null)
          or (${t.userId} is not null and ${t.presetVersion} is null)`,
    ),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 凭据（复旦密码、AI api_key）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 加密后的凭据。**只进不出**：接口只接受写入，任何接口都不返回内容。
 * 主密钥在环境变量里，绝不入库（数据库泄露时拿到的是解不开的密文）。
 */
export const feishuAuthorizations = pgTable('feishu_authorizations', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  id: uuid('id').notNull().defaultRandom(),
  openId: text('open_id').notNull(),
  encryptedPayload: text('encrypted_payload').notNull(),
  accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }).notNull(),
  refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }).notNull(),
  refreshLeaseUntil: timestamp('refresh_lease_until', { withTimezone: true }),
})

export const feishuOAuthStates = pgTable('feishu_oauth_states', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  stateHash: text('state_hash').notNull(),
  verifier: text('verifier').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

export const feishuSubscriptions = pgTable(
  'feishu_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => feishuAuthorizations.userId, { onDelete: 'cascade' }),
    groupId: text('group_id').notNull(),
    groupName: text('group_name').notNull(),
    mode: text('mode').$type<'confirm' | 'automatic'>().notNull().default('confirm'),
    cursor: timestamp('cursor', { withTimezone: true }).notNull(),
    lastError: text('last_error'),
  },
  (t) => [
    uniqueIndex('uq_feishu_subscription_group').on(t.userId, t.groupId),
    check('ck_feishu_subscription_mode', sql`${t.mode} in ('confirm','automatic')`),
  ],
)

export const feishuInbox = pgTable(
  'feishu_inbox',
  {
    subscriptionId: uuid('subscription_id').notNull().references(() => feishuSubscriptions.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
    text: text('text').notNull(),
    file: jsonb('file').$type<{ key: string; name: string }>(),
    lastError: text('last_error'),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    retryAt: timestamp('retry_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.subscriptionId, t.messageId] }),
    index('idx_feishu_inbox_pending').on(t.sentAt).where(sql`${t.processedAt} is null`),
  ],
)

export const credentials = pgTable(
  'credentials',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** fudan | ai */
    kind: text('kind').notNull(),
    /** 认证加密（AES-256-GCM），密文含 nonce 与 auth tag */
    encryptedPayload: text('encrypted_payload').notNull(),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_credentials_kind', sql`${t.kind} in ('fudan','ai')`),
    uniqueIndex('uq_credentials_user_kind').on(t.userId, t.kind),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 任务执行记录与失败条目
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 每次任务执行一条。cron 失败不重试、best effort 投递、Vercel 日志只留 1 小时，
 * 所以「失败可见性」必须由这张表承担（见 ARCHITECTURE.md 安全与数据完整性约定）。
 */
export const jobRuns = pgTable(
  'job_runs',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** null = 全局任务（如每日 cron）；非空 = 针对某用户的任务（如抓取） */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),

    /** daily_sync | elearning_dispatch | morning_push | feishu_poll */
    kind: text('kind').notNull(),
    /** cron | manual */
    trigger: text('trigger').notNull(),

    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`now()`),
    /** null = 运行中 */
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    /** running | success | partial | failed | skipped */
    status: text('status').notNull().default('running'),

    /** 结构化统计，例如 { coursesCreated: 3, failures: 1 } */
    stats: jsonb('stats'),
    errorSummary: text('error_summary'),
    detail: jsonb('detail'),

    createdAt,
  },
  (t) => [
    check(
      'ck_job_runs_status',
      sql`${t.status} in ('running','success','partial','failed','skipped')`,
    ),
    check('ck_job_runs_trigger', sql`${t.trigger} in ('cron','manual')`),
    check(
      'ck_job_runs_kind',
      sql`${t.kind} in ('daily_sync','elearning_dispatch','morning_push','feishu_poll')`,
    ),
    index('idx_job_runs_kind_started').on(t.kind, t.startedAt),
    // 幂等锁的实现基础：同一 kind 同时只允许一次 running，租约靠 started_at 判过期
    uniqueIndex('uq_job_runs_running')
      .on(t.kind, sql`coalesce(${t.userId}, '00000000-0000-0000-0000-000000000000'::uuid)`)
      .where(sql`${t.status} = 'running'`),
  ],
)

/** 每条失败一条记录 —— 铁律要求「把原始出错内容交给人」，一句话摘要做不到 */
export const ingestFailures = pgTable(
  'ingest_failures',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    jobRunId: uuid('job_run_id').references(() => jobRuns.id, { onDelete: 'cascade' }),

    /** fudan_course | fudan_exam | fudan_elearning | ai_extract | feishu */
    source: text('source').notNull(),
    /** fetch | auth | parse | validate | ai_generate */
    stage: text('stage').notNull(),
    /** 该条数据的可识别标识（课程名、考试名）；解析失败时可为空 */
    itemRef: text('item_ref'),

    expected: text('expected'),
    /** 出错位置上下文片段，**≤ 4 KB**；截断时必须显式标注原始长度 */
    actual: text('actual'),
    /** 原始内容总长度（字节）；有值即表示 actual 被截断过 */
    actualFullLength: integer('actual_full_length'),

    message: text('message').notNull(),

    createdAt,
  },
  (t) => [
    check(
      'ck_failures_stage',
      sql`${t.stage} in ('fetch','auth','parse','validate','ai_generate')`,
    ),
    index('idx_failures_job_run').on(t.jobRunId),
    index('idx_failures_source_created').on(t.source, t.createdAt),
    // 截断标注必须是「要么没截断、要么标了长度」，不允许悄悄截断
    check(
      'ck_failures_truncation_labeled',
      sql`${t.actualFullLength} is null or ${t.actualFullLength} > 0`,
    ),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 飞书待确认区（P3 用，P0 先建表把契约定下来）
// ─────────────────────────────────────────────────────────────────────────────

export const pendingItems = pgTable(
  'pending_items',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** event | task */
    itemType: text('item_type').notNull(),
    /** AI 提取出的原始结构，等待用户确认后才写入 events / tasks */
    payload: jsonb('payload').notNull(),
    /** 来源原文，供用户判断 */
    rawText: text('raw_text'),
    /** 飞书消息 id，用于去重 */
    externalId: text('external_id'),

    /** pending | confirmed | rejected */
    status: text('status').notNull().default('pending'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_pending_item_type', sql`${t.itemType} in ('event','task')`),
    check('ck_pending_status', sql`${t.status} in ('pending','confirmed','rejected')`),
    uniqueIndex('uq_pending_external')
      .on(t.userId, t.externalId)
      .where(sql`${t.externalId} is not null`),
    index('idx_pending_user_status').on(t.userId, t.status),
  ],
)
