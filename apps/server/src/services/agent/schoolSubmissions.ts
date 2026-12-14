import { randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { tool } from 'ai'
import { z } from 'zod'
import {
  agentSchoolSubmissionSchema,
  prepareAgentSchoolSubmissionSchema,
  type AgentSchoolSubmission,
  type PrepareAgentSchoolSubmission,
} from '@tm/shared/contracts'
import {
  assertSchoolSubmissionAllowed,
  parseSchoolAssignment,
  parseSchoolSubmission,
} from '@tm/shared/elearning/submissions'
import type { FudanSession } from '@tm/shared/elearning/fetch'
import {
  agentArtifacts,
  agentDevices,
  agentExecutions,
  agentSchoolSubmissions,
  agentTasks,
  agentWorkItems,
} from '../../db/schema.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import { versionMatches } from '../../lib/version.js'
import type { AppDeps } from '../../types.js'
import { AgentDevicesService, executionTransaction } from './devices.js'
import { AgentExecutionsService, RUNNER_LEASE_SECONDS } from './executions.js'
import { taskRequirementsGuard } from './dispatch.js'
import { readAssignmentSnapshot } from './automationSources.js'
import { withSchoolSession } from './school.js'
import { AgentMaterialsService } from './materials.js'
import { AgentUploadsService } from './uploads.js'
import { automaticPolicy } from './automationPolicy.js'
import { runBatch, runInBackground } from '../../lib/background.js'
import { reviewDeviceKey, reviewGrant } from '../../runner/reviewFiles.js'
import { materialStorageRoot, MaterialFileStore } from './materialFiles.js'
import {
  assertSchoolReceipt,
  prepareSchoolUpload,
  submitSchoolFiles,
  uploadSchoolFile,
  verifySchoolFile,
} from './schoolTransport.js'

type Row = typeof agentSchoolSubmissions.$inferSelect
const active = new Map<string, AbortController>()
// 这是执行所有权续期，长请求持续续期，不限制请求或文件处理总时长。
const leaseMs = 90_000
const schoolRequirementsGuard = (userId: string, taskId: string) => sql`
  ${taskRequirementsGuard(userId, taskId, true)} and exists(select 1 from agent_tasks current_task
    where current_task.user_id=${userId}::uuid and current_task.id=${taskId}::uuid
      and current_task.stop_requested_at is null and current_task.status not in ('stopped','failed','interrupted'))
`

/** 学校副作用拥有独立批准，不继承本地Shell权限，不让模型直接POST。 */
export class AgentSchoolSubmissions {
  constructor(private readonly deps: AppDeps) {}
  private async row(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentSchoolSubmissions)
      .where(and(eq(agentSchoolSubmissions.userId, userId), eq(agentSchoolSubmissions.id, id)))
    if (!row) throw new NotFoundError('学校提交记录', id)
    return row
  }
  private public(row: Row) {
    return agentSchoolSubmissionSchema.parse({
      ...row,
      ...row.definition,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      stopRequestedAt: row.stopRequestedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })
  }
  async get(userId: string, id: string) {
    return this.public(await this.row(userId, id))
  }
  async list(userId: string, taskId: string) {
    return (await this.listForTasks(userId, [taskId])).get(taskId) ?? []
  }

  async listForTasks(userId: string, taskIds: string[]) {
    const submissions = new Map<string, AgentSchoolSubmission[]>()
    if (!taskIds.length) return submissions
    const rows = await this.deps.db
      .select()
      .from(agentSchoolSubmissions)
      .where(
        and(
          eq(agentSchoolSubmissions.userId, userId),
          inArray(agentSchoolSubmissions.taskId, taskIds),
        ),
      )
      .orderBy(agentSchoolSubmissions.createdAt, agentSchoolSubmissions.id)
    const ids = [
      ...new Set(
        rows.flatMap((row) =>
          row.files.filter((file) => file.openOnDevice).map((file) => file.artifactId),
        ),
      ),
    ]
    const originals = new Map(
      (await this.publications(userId, ids)).map((source) => [source.artifactId, source]),
    )
    for (const row of rows) {
      const submission = this.public({
        ...row,
        files: row.files.map((file) => {
          const source = originals.get(file.artifactId)
          if (!file.openOnDevice || !source || source.revokedAt || source.deviceKind !== 'local')
            return file
          return {
            ...file,
            localReview: reviewGrant(
              source.execution.deviceId,
              reviewDeviceKey(source.credentialHash, this.deps.env.SESSION_SECRET),
              {
                workspace: source.workspace,
                path: source.path,
                size: file.size,
                sha256: file.sha256,
              },
            ),
          }
        }),
      })
      const previous = submissions.get(row.taskId)
      if (previous) previous.push(submission)
      else submissions.set(row.taskId, [submission])
    }
    return submissions
  }
  private async requirement(userId: string, taskId: string) {
    const [task] = await this.deps.db
      .select()
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.userId, userId),
          eq(agentTasks.id, taskId),
          schoolRequirementsGuard(userId, taskId),
          sql`${agentTasks.stopRequestedAt} is null and ${agentTasks.status} not in ('stopped','failed','interrupted')`,
        ),
      )
    if (!task) throw new StateConflictError('本轮要求已变化或已停止，旧提交批准失效', {})
    return task
  }
  private async publications(userId: string, artifactIds: string[]) {
    if (!artifactIds.length) return []
    const results = await this.deps.db
      .select({
        artifactId: agentArtifacts.id,
        execution: agentExecutions,
        revision: agentWorkItems.revision,
        credentialHash: agentDevices.credentialHash,
        deviceKind: agentDevices.kind,
        revokedAt: agentDevices.revokedAt,
      })
      .from(agentArtifacts)
      .innerJoin(
        agentExecutions,
        and(
          eq(agentExecutions.id, agentArtifacts.executionId),
          eq(agentExecutions.userId, agentArtifacts.userId),
          eq(agentExecutions.attemptId, agentArtifacts.runToken),
        ),
      )
      .innerJoin(agentWorkItems, eq(agentWorkItems.id, agentExecutions.workItemId))
      .innerJoin(
        agentDevices,
        and(
          eq(agentDevices.id, agentExecutions.deviceId),
          eq(agentDevices.userId, agentExecutions.userId),
        ),
      )
      .where(
        and(
          inArray(agentArtifacts.id, artifactIds),
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.state, 'saved'),
          eq(agentExecutions.status, 'succeeded'),
        ),
      )
    return results.flatMap((source) => {
      const spec = source.execution.spec
      return spec.kind === 'local_tool' && spec.operation.type === 'publish_file'
        ? [{ ...source, workspace: spec.workspace, path: spec.operation.path }]
        : []
    })
  }
  private async publication(userId: string, artifactId: string) {
    return (await this.publications(userId, [artifactId]))[0] ?? null
  }
  private async files(userId: string, taskId: string, ids: string[], fixed?: Row['files']) {
    const task = await this.requirement(userId, taskId)
    const allowed = new Set([
      ...(await new AgentUploadsService(this.deps).artifacts(userId, taskId)).map(
        (file) => file.id,
      ),
      ...task.messages.flatMap((message) =>
        message.role === 'user' ? (message.attachments?.map((file) => file.id) ?? []) : [],
      ),
    ])
    if (ids.some((id) => !allowed.has(id)))
      throw new ValidationError('只能提交当前事项明确关联的成果或用户附件', null)
    const rows = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          inArray(agentArtifacts.id, ids),
          eq(agentArtifacts.state, 'saved'),
        ),
      )
    if (rows.length !== ids.length) throw new StateConflictError('成果文件已删除或不可用', {})
    const store = new MaterialFileStore(materialStorageRoot(this.deps.env.AGENT_STORAGE_ROOT))
    const result: AgentSchoolSubmission['files'] = []
    for (const id of ids) {
      const row = rows.find((file) => file.id === id)!
      if (!row.sha256) throw new ValidationError('成果缺少真实内容摘要', null)
      await store.verify(userId, row.storageId ?? row.id, { size: row.size, sha256: row.sha256 })
      const source =
        row.contentType === 'application/pdf' &&
        (!fixed || fixed.find((file) => file.artifactId === id)?.openOnDevice)
          ? await this.publication(userId, id)
          : null
      const localName = source ? win32.basename(source.path) : null
      const localPdf = localName && win32.extname(localName).toLowerCase() === '.pdf'
      result.push({
        artifactId: id,
        name: localPdf ? localName : row.name,
        contentType: row.contentType,
        size: row.size,
        ...(localPdf ? { openOnDevice: true as const } : {}),
        sha256: row.sha256,
        stage: 'pending',
        schoolFileId: null,
        schoolIdentity: null,
      })
    }
    return result
  }
  async openFile(userId: string, submissionId: string, artifactId: string) {
    const row = await this.row(userId, submissionId)
    const file = row.files.find((item) => item.artifactId === artifactId && item.openOnDevice)
    if (!file) throw new NotFoundError('审核原件', artifactId)
    const source = await this.publication(userId, artifactId)
    if (!source) throw new StateConflictError('本机原件的发布记录已不可用', {})
    const device = (await new AgentDevicesService(this.deps).list(userId)).find(
      (item) => item.id === source.execution.deviceId && item.kind === 'local' && !item.revokedAt,
    )
    if (
      !device ||
      !device.lastSeenAt ||
      Date.parse(device.lastSeenAt) <= Date.now() - RUNNER_LEASE_SECONDS * 1_000
    )
      throw new StateConflictError('生成这份作业的设备离线，请启动本地服务后重试', {})
    const { tools, opensReviewFiles, workspaces } = device.capabilities
    if (!tools || !opensReviewFiles)
      throw new StateConflictError('请更新生成这份作业的本地服务，然后重试', {})
    if (
      !workspaces.some(
        ({ id, path, available }) =>
          id === source.workspace.id && path === source.workspace.path && available,
      )
    )
      throw new StateConflictError('生成这份作业的工作区不可用', {})
    const id = randomUUID()
    return new AgentExecutionsService(this.deps).create(userId, {
      id,
      workItemId: source.execution.workItemId,
      workRevision: source.revision,
      toolCallId: id,
      deviceId: device.id,
      spec: {
        kind: 'local_tool',
        workspace: source.workspace,
        requiredPrograms: [],
        policy: { fileAccess: tools.fileAccess, approval: tools.approval },
        operation: {
          type: 'open_review_file',
          path: source.path,
          size: file.size,
          sha256: file.sha256,
        },
      },
    })
  }
  private async schoolState(session: FudanSession, source: PrepareAgentSchoolSubmission['source']) {
    const base = `${session.target.baseUrl}/api/v1/courses/${source.courseId}/assignments/${source.assignmentId}`
    const raw = await session.fetchJson(base + '?include[]=submission', '核验学校提交条件')
    const assignment = parseSchoolAssignment(raw, source.courseId, source.assignmentId)
    const { snapshot } = await readAssignmentSnapshot(session, source, raw)
    const receipt = parseSchoolSubmission(
      await session.fetchJson(base + '/submissions/self', '回读当前学校提交'),
      source.assignmentId,
    )
    return { assignment, snapshot, receipt }
  }
  async prepare(userId: string, taskId: string, input: PrepareAgentSchoolSubmission) {
    input = prepareAgentSchoolSubmissionSchema.parse(input)
    const automatic = await automaticPolicy(this.deps, userId, taskId)
    if (
      automatic &&
      (!automatic.definition.courseSource ||
        input.resubmit ||
        !isDeepStrictEqual(input.source, automatic.definition.source))
    )
      throw new StateConflictError('自动规则未授权对该作业提交或重交', {})
    const inputVersion = await new AgentMaterialsService(this.deps).submissionVersion(
      userId,
      taskId,
      input.source,
    )
    const files = await this.files(userId, taskId, input.artifactIds)
    const signal = new AbortController().signal
    return withSchoolSession(
      this.deps,
      userId,
      signal,
      () => signal.throwIfAborted(),
      async (session) => {
        const { assignment, snapshot, receipt } = await this.schoolState(session, input.source)
        if (inputVersion !== null && snapshot.version !== inputVersion)
          throw new StateConflictError(
            '作业要求或附件版本已变化，已保留成果。请核对新版后再准备提交',
            {},
          )
        assertSchoolSubmissionAllowed(
          assignment,
          receipt,
          files.map((file) => file.name),
          input.resubmit,
        )
        const definition = {
          source: input.source,
          title: assignment.name,
          inputSnapshot: snapshot,
          baseline: receipt,
          resubmit: input.resubmit,
        }
        const id = randomUUID()
        const [, result] = await executionTransaction(this.deps, userId, [
          sql`
        insert into agent_school_submissions (id,user_id,task_id,definition,files)
        select ${id}::uuid,${userId}::uuid,${taskId}::uuid,${JSON.stringify(definition)}::jsonb,${JSON.stringify(files)}::jsonb
        where ${schoolRequirementsGuard(userId, taskId)} returning id`,
        ])
        if (!result!.rows.length) throw new StateConflictError('要求已变化，未发布提交草稿', {})
        return this.get(userId, id)
      },
    )
  }
  async approve(userId: string, id: string, clientUpdatedAt: string) {
    const row = await this.row(userId, id)
    if (row.status !== 'draft') return this.get(userId, id)
    await this.checkFiles(row)
    await this.requirement(userId, row.taskId)
    const [, result] = await executionTransaction(this.deps, userId, [
      sql`
      update agent_school_submissions set status='approved',approved_at=now(),error=null
      where id=${id}::uuid and user_id=${userId}::uuid and status='draft'
        and ${versionMatches(agentSchoolSubmissions.updatedAt, clientUpdatedAt)}
        and not exists (select 1 from agent_school_submissions other
          where other.user_id=${userId}::uuid and other.id<>${id}::uuid
            and other.definition->'source'->>'courseId'=${row.definition.source.courseId}
            and other.definition->'source'->>'assignmentId'=${row.definition.source.assignmentId}
            and other.status in ('approved','preparing','uploading','uploaded','submitting','unknown'))
        and ${schoolRequirementsGuard(userId, row.taskId)} returning id`,
    ])
    if (!result!.rows.length) {
      const latest = await this.row(userId, id)
      if (latest.approvedAt) return this.public(latest)
      throw new StateConflictError('草稿已变化或该作业另有执行中／结果未知的提交，未批准旧版本', {})
    }
    return this.get(userId, id)
  }
  private async checkFiles(row: Row) {
    const fresh = await this.files(
      row.userId,
      row.taskId,
      row.files.map((file) => file.artifactId),
      row.files,
    )
    if (
      !isDeepStrictEqual(
        fresh.map(({ stage, schoolFileId, schoolIdentity, ...file }) => file),
        row.files.map(({ stage, schoolFileId, schoolIdentity, ...file }) => file),
      )
    )
      throw new StateConflictError('成果版本已变化，旧提交批准失效', {})
  }
  private async guard(row: Row, token: string) {
    const fresh = await this.row(row.userId, row.id)
    if (
      fresh.runToken !== token ||
      fresh.stopRequestedAt ||
      !['preparing', 'uploading', 'uploaded', 'submitting'].includes(fresh.status)
    )
      throw new StateConflictError('学校提交已停止或执行资格变化', {})
    await this.requirement(row.userId, row.taskId)
  }
  private async save(
    row: Row,
    token: string,
    changes: Partial<typeof agentSchoolSubmissions.$inferInsert>,
    check = true,
  ) {
    const label =
      changes.status === 'uploading'
        ? '正在上传学校作业文件'
        : changes.status === 'uploaded'
          ? '学校文件已上传并核对内容'
          : changes.status === 'submitting'
            ? '正在提交学校作业'
            : changes.status === 'submitted'
              ? '学校提交回执与回读核验一致'
              : changes.status === 'unknown'
                ? '学校请求结果未知，等待只读回查'
                : changes.status === 'stopped'
                  ? '学校后续提交已停止'
                  : changes.status === 'invalidated'
                    ? '学校提交批准已失效，已有成果保留'
                    : changes.status === 'failed'
                      ? '学校提交失败'
                      : null
    const activity = label
      ? [
          {
            id: randomUUID(),
            at: new Date().toISOString(),
            kind:
              changes.status === 'submitted'
                ? 'verified'
                : changes.status === 'stopped'
                  ? 'stopped'
                  : ['unknown', 'invalidated', 'failed'].includes(changes.status!)
                    ? 'failed'
                    : 'saving',
            label,
            details: { submissionId: row.id, status: changes.status, error: changes.error ?? null },
          },
        ]
      : []
    const [, rows] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id=${row.userId}::uuid for update`),
      this.deps.db
        .update(agentSchoolSubmissions)
        .set(changes)
        .where(
          and(
            eq(agentSchoolSubmissions.userId, row.userId),
            eq(agentSchoolSubmissions.id, row.id),
            eq(agentSchoolSubmissions.runToken, token),
            ...(check
              ? [
                  sql`${agentSchoolSubmissions.stopRequestedAt} is null`,
                  schoolRequirementsGuard(row.userId, row.taskId),
                ]
              : []),
          ),
        )
        .returning(),
      this.deps.db.execute(sql`
        update agent_tasks t set activity=t.activity || ${JSON.stringify(activity)}::jsonb
        where t.id=${row.taskId}::uuid and t.user_id=${row.userId}::uuid and ${!!label}
          and exists(select 1 from agent_school_submissions s where s.id=${row.id}::uuid
            and s.user_id=t.user_id and s.run_token=${token}::uuid and s.status=${changes.status ?? null})
      `),
    ])
    if (!rows[0]) throw new StateConflictError('提交资格已变化，未发出下一步学校请求', {})
    return rows[0]
  }
  private async preflight(row: Row, session: FudanSession) {
    const state = await this.schoolState(session, row.definition.source)
    if (
      state.snapshot.version !== row.definition.inputSnapshot.version ||
      !isDeepStrictEqual(state.receipt, row.definition.baseline)
    )
      throw new StateConflictError('学校要求或已有提交已变化，旧批准失效；已有成果保留', {})
    assertSchoolSubmissionAllowed(
      state.assignment,
      state.receipt,
      row.files.map((file) => file.name),
      row.definition.resubmit,
    )
    await this.checkFiles(row)
  }
  async execute(userId: string, id: string) {
    const token = randomUUID()
    const [row] = await this.deps.db
      .update(agentSchoolSubmissions)
      .set({ status: 'preparing', runToken: token })
      .where(
        and(
          eq(agentSchoolSubmissions.userId, userId),
          eq(agentSchoolSubmissions.id, id),
          eq(agentSchoolSubmissions.status, 'approved'),
          sql`${agentSchoolSubmissions.stopRequestedAt} is null`,
        ),
      )
      .returning()
    if (!row) return this.get(userId, id)
    const controller = new AbortController()
    active.set(id, controller)
    let heartbeat: Promise<unknown> | null = null
    const timer = setInterval(() => {
      if (heartbeat) return
      heartbeat = this.deps.db
        .update(agentSchoolSubmissions)
        .set({ updatedAt: new Date() })
        .where(
          and(
            eq(agentSchoolSubmissions.id, id),
            eq(agentSchoolSubmissions.userId, userId),
            eq(agentSchoolSubmissions.runToken, token),
            sql`${agentSchoolSubmissions.stopRequestedAt} is null`,
            schoolRequirementsGuard(userId, row.taskId),
            inArray(agentSchoolSubmissions.status, [
              'preparing',
              'uploading',
              'uploaded',
              'submitting',
            ]),
          ),
        )
        .returning({ id: agentSchoolSubmissions.id })
        .then((rows) => {
          if (!rows.length)
            controller.abort(
              new StateConflictError('学校执行资格已变化，停止后续写入并等待只读回查', {}),
            )
        })
        .catch((cause) => {
          // 原始数据库诊断由后台统一脱敏记录，不能只留下一个无原因的续期失败。
          runInBackground(this.deps, Promise.reject(cause))
          controller.abort(new Error('学校执行资格续期失败，停止后续写入并等待只读回查', { cause }))
        })
        .finally(() => {
          heartbeat = null
        })
    }, 15_000)
    timer.unref()
    let sent = false
    let current = row
    try {
      await withSchoolSession(
        this.deps,
        userId,
        controller.signal,
        () => controller.signal.throwIfAborted(),
        async (session, scrub) => {
          const { courseId, assignmentId } = row.definition.source
          await this.preflight(current, session)
          for (let index = 0; index < current.files.length; index++) {
            await this.guard(current, token)
            if (index) await this.preflight(current, session)
            const file = { ...current.files[index]! }
            file.stage = 'preparing'
            current.files[index] = file
            current = await this.save(current, token, { status: 'uploading', files: current.files })
            sent = true
            const preparation = await prepareSchoolUpload(
              session,
              courseId,
              assignmentId,
              row.definition.baseline.userId,
              file,
              controller.signal,
            )
            await this.guard(current, token)
            file.stage = 'uploading'
            current.files[index] = file
            current = await this.save(current, token, { files: current.files })
            const saved = await new AgentMaterialsService(this.deps).downloadSaved(
              userId,
              file.artifactId,
            )
            try {
              const remote = await uploadSchoolFile(
                session,
                preparation,
                file,
                saved.stream,
                controller.signal,
              )
              file.schoolFileId = remote.id
              file.stage = 'uploaded'
              const { url: _signature, ...identity } = remote
              file.schoolIdentity = identity
              current.files[index] = file
              // 已发出的请求回执必须保留，停止也不能擦掉真实学校结果。
              current = await this.save(current, token, { files: current.files }, false)
            } finally {
              await saved.stream.cancel().catch(() => undefined)
            }
            await this.guard(current, token)
            file.schoolIdentity = await verifySchoolFile(
              session,
              file.schoolFileId!,
              file,
              controller.signal,
            )
            file.stage = 'verified'
            current.files[index] = file
            current = await this.save(current, token, { files: current.files })
            sent = false
          }
          current = await this.save(current, token, { status: 'uploaded' })
          await this.guard(current, token)
          await this.preflight(current, session)
          await this.guard(current, token)
          current = await this.save(current, token, { status: 'submitting' })
          sent = true
          const fileIds = current.files.map((file) => file.schoolFileId!)
          const receipt = await submitSchoolFiles(
            session,
            courseId,
            assignmentId,
            row.definition.baseline.userId,
            fileIds,
            controller.signal,
            async (raw) => {
              const scrubValue = (value: unknown): unknown =>
                typeof value === 'string'
                  ? scrub(value)
                  : Array.isArray(value)
                    ? value.map(scrubValue)
                    : value && typeof value === 'object'
                      ? Object.fromEntries(
                          Object.entries(value).map(([key, value]) => [key, scrubValue(value)]),
                        )
                      : value
              current = await this.save(current, token, { rawResponse: scrubValue(raw) }, false)
            },
          )
          current = await this.save(current, token, { responseReceipt: receipt }, false)
          assertSchoolReceipt(receipt, row.definition.baseline, fileIds)
          const verified = parseSchoolSubmission(
            await session.fetchJson(
              `${session.target.baseUrl}/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions/self`,
              '核验本次学校提交回执',
            ),
            assignmentId,
            row.definition.baseline.userId,
          )
          assertSchoolReceipt(verified, row.definition.baseline, fileIds)
          if (!isDeepStrictEqual(receipt, verified))
            throw new ValidationError('学校提交回执与回读不同，结果仍需核对', null)
          current = await this.save(
            current,
            token,
            { status: 'submitted', verifiedReceipt: verified, error: null },
            false,
          )
          sent = false
        },
      )
    } catch (error) {
      const message =
        error instanceof ValidationError
          ? JSON.stringify({ message: error.message, details: error.details })
          : error instanceof Error
            ? error.message
            : String(error)
      const latest = await this.row(userId, id)
      await this.save(
        latest,
        token,
        {
          status: sent
            ? 'unknown'
            : latest.stopRequestedAt
              ? 'stopped'
              : error instanceof StateConflictError
                ? 'invalidated'
                : 'failed',
          error: message,
        },
        false,
      )
    } finally {
      clearInterval(timer)
      await heartbeat
      active.delete(id)
    }
    return this.get(userId, id)
  }
  async stop(userId: string, id: string) {
    const row = await this.row(userId, id)
    if (['submitted', 'failed', 'stopped', 'invalidated'].includes(row.status))
      return this.public(row)
    await this.deps.db
      .update(agentSchoolSubmissions)
      .set({
        stopRequestedAt: new Date(),
        ...(['draft', 'approved'].includes(row.status) ? { status: 'stopped' as const } : {}),
      })
      .where(
        and(
          eq(agentSchoolSubmissions.userId, userId),
          eq(agentSchoolSubmissions.id, id),
          sql`${agentSchoolSubmissions.status} not in ('submitted','failed','stopped','invalidated')`,
        ),
      )
    active.get(id)?.abort(new DOMException('用户停止学校提交', 'AbortError'))
    return this.get(userId, id)
  }
  async stopTask(userId: string, taskId: string) {
    const records = await this.list(userId, taskId)
    await Promise.all(records.map((record) => this.stop(userId, record.id)))
  }
  /** 恢复入口只领取尚未发送的批准，或回查租约过期的执行；unknown不自动重放。 */
  async recover() {
    const rows = await this.deps.db
      .select()
      .from(agentSchoolSubmissions)
      .where(
        sql`
      ${agentSchoolSubmissions.status}='approved' or (
        ${agentSchoolSubmissions.status} in ('preparing','uploading','uploaded','submitting')
        and ${agentSchoolSubmissions.updatedAt} <= ${new Date(Date.now() - leaseMs)})
    `,
      )
      .orderBy(agentSchoolSubmissions.updatedAt, agentSchoolSubmissions.id)
      .limit(20)
    await runBatch(
      rows,
      async (row) => {
        if (row.status === 'approved') await this.execute(row.userId, row.id)
        else await this.reconcile(row.userId, row.id)
      },
      '多份学校提交恢复失败',
    )
    return { checked: rows.length }
  }
  /** 重启或断线只回查。没有精确文件ID或回执时保留unknown，绝不重新POST。 */
  async reconcile(userId: string, id: string) {
    const row = await this.row(userId, id)
    if (
      active.has(id) ||
      ['draft', 'approved', 'submitted', 'stopped', 'failed', 'invalidated'].includes(row.status)
    )
      return this.public(row)
    // 其他服务进程仍在续期时，不把它正在进行的学校POST改成unknown。
    if (row.status !== 'unknown' && +row.updatedAt > Date.now() - leaseMs) return this.public(row)
    const signal = new AbortController().signal
    return withSchoolSession(
      this.deps,
      userId,
      signal,
      () => signal.throwIfAborted(),
      async (session) => {
        const { courseId, assignmentId } = row.definition.source
        const actual = parseSchoolSubmission(
          await session.fetchJson(
            `${session.target.baseUrl}/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions/self`,
            '恢复学校提交时只读回查',
          ),
          assignmentId,
          row.definition.baseline.userId,
        )
        const ids = row.files.flatMap((file) => (file.schoolFileId ? [file.schoolFileId] : []))
        let matched = false
        if (ids.length === row.files.length) {
          try {
            assertSchoolReceipt(actual, row.definition.baseline, ids)
            matched = true
          } catch {
            /* 仅匹配失败，不将其他错误降级为未提交。 */
          }
        }
        if (matched) {
          for (const file of row.files)
            await verifySchoolFile(session, file.schoolFileId!, file, signal)
          if (row.responseReceipt) {
            try {
              assertSchoolReceipt(row.responseReceipt, row.definition.baseline, ids)
              matched = isDeepStrictEqual(row.responseReceipt, actual)
            } catch {
              matched = false
            }
          }
        }
        // 无POST回执时可保存回查事实，但不能把它冒充原始POST成功回执。
        await this.deps.db
          .update(agentSchoolSubmissions)
          .set(
            matched && row.responseReceipt
              ? { status: 'submitted', verifiedReceipt: actual, error: null }
              : {
                  status: 'unknown',
                  verifiedReceipt: actual,
                  error: matched
                    ? '回查找到对应学校提交，原始POST回执缺失，未自动重交'
                    : '回查未能确定本次请求结果，未自动重交；已有成果与上传记录保留',
                },
          )
          .where(
            and(
              eq(agentSchoolSubmissions.userId, userId),
              eq(agentSchoolSubmissions.id, id),
              versionMatches(agentSchoolSubmissions.updatedAt, row.updatedAt.toISOString()),
            ),
          )
        return this.get(userId, id)
      },
    )
  }
}

export function createSchoolSubmissionTools(
  deps: AppDeps,
  userId: string,
  taskId: string,
  assertActive: () => void,
) {
  return {
    prepare_school_submission: tool({
      description:
        '准备学校原生文件提交。materialId直接复制本轮get_assignment或download_assignment_file的materialId字段，由服务端确定提交对象。用户直接给出成果和作业原链接时可用source。普通对话及需确认的课程规则只生成草稿；仅用户已开启且明确允许自动提交的课程规则会批准并执行上传和提交。只允许已发布成果或本轮用户附件；已有提交须明确重交，自动规则不允许重交。',
      inputSchema: z.union([
        z.strictObject({
          materialId: z.uuid(),
          artifactIds: z.array(z.uuid()).min(1),
          resubmit: z.boolean(),
        }),
        prepareAgentSchoolSubmissionSchema,
      ]),
      execute: async (input) => {
        assertActive()
        const service = new AgentSchoolSubmissions(deps)
        const { artifactIds, resubmit } = input
        const source =
          'materialId' in input
            ? await new AgentMaterialsService(deps).submissionSource(
                userId,
                taskId,
                input.materialId,
              )
            : input.source
        assertActive()
        const draft = await service.prepare(userId, taskId, { source, artifactIds, resubmit })
        assertActive()
        const rule = await automaticPolicy(deps, userId, taskId)
        if (rule?.definition.courseSource?.submission === 'automatic') {
          const approved = await service.approve(userId, draft.id, draft.updatedAt)
          runInBackground(deps, service.execute(userId, draft.id))
          return approved
        }
        return draft
      },
    }),
  }
}
