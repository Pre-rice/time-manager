import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { AgentArtifact, AgentUploadInput } from '@tm/shared/contracts'
import { agentArtifacts, agentExecutions, agentTasks } from '../../db/schema.js'
import type { AppDeps } from '../../types.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import { executionTransaction } from './devices.js'
import { ACCOUNT_LIMIT, MaterialFileStore, materialStorageRoot } from './materialFiles.js'
import { AgentMaterialsService } from './materials.js'

/** 上传标识与原件版本固定，传输租约只保护单次写入，不限制文件总传输时长。 */
export class AgentUploadsService {
  private readonly store: MaterialFileStore
  constructor(private readonly deps: AppDeps) {
    this.store = new MaterialFileStore(materialStorageRoot(deps.env.AGENT_STORAGE_ROOT))
  }

  async get(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.id, id),
          eq(agentArtifacts.upload, true),
        ),
      )
    if (!row) throw new NotFoundError('上传文件', id)
    return row
  }

  async register(userId: string, input: AgentUploadInput) {
    if (input.size > ACCOUNT_LIMIT)
      throw new ValidationError('文件超过账号托管总额度', { limitBytes: ACCOUNT_LIMIT })
    await this.deps.db
      .insert(agentArtifacts)
      .values({
        ...input,
        userId,
        upload: true,
        fileId: 'upload',
        state: 'failed',
        error: '等待上传原件',
        runToken: randomUUID(),
      })
      .onConflictDoNothing()
    const row = await this.get(userId, input.id)
    if (row.name !== input.name || row.size !== input.size || row.contentType !== input.contentType)
      throw new StateConflictError('上传标识已用于其他文件', {})
    return new AgentMaterialsService(this.deps).publicArtifact(row)
  }

  async receive(userId: string, id: string, response: Response, signal: AbortSignal) {
    if (!response.body) throw new ValidationError('上传请求没有文件内容', null)
    const row = await this.get(userId, id)
    const materials = new AgentMaterialsService(this.deps)
    if (row.state === 'saved') {
      await response.body?.cancel()
      await this.store.verify(userId, row.storageId ?? id, { size: row.size, sha256: row.sha256! })
      return materials.publicArtifact(row)
    }
    const token = randomUUID()
    const storageId = randomUUID()
    const reserved = await executionTransaction(this.deps, userId, [
      sql`
      update agent_artifacts a set state = 'pending', error = null, run_token = ${token}::uuid,
        storage_id = ${storageId}::uuid, upload_expires_at = now() + interval '60 seconds'
      where a.id = ${id}::uuid and a.user_id = ${userId}::uuid and a.upload
        and (a.state = 'failed' or (a.state = 'pending' and a.upload_expires_at <= now()))
        and a.size + coalesce((select sum(b.size) from agent_artifacts b where b.user_id = a.user_id
          and b.id <> a.id and (b.state = 'saved' or (b.state = 'pending'
          and (not b.upload or b.upload_expires_at > now())))),0) <= ${ACCOUNT_LIMIT}
      returning a.id`,
    ])
    if (!reserved[1]!.rows[0])
      throw new StateConflictError('文件正在上传或账号托管额度不足，请回读状态后重试', {
        limitBytes: ACCOUNT_LIMIT,
      })
    const owned = and(
      eq(agentArtifacts.id, id),
      eq(agentArtifacts.userId, userId),
      eq(agentArtifacts.runToken, token),
      eq(agentArtifacts.state, 'pending'),
    )!
    const reader = response.body.getReader()
    const transfer = new AbortController()
    const active = AbortSignal.any([signal, transfer.signal])
    let renewal: Promise<void> | null = null
    const timer = setInterval(() => {
      if (renewal || active.aborted) return
      renewal = (async () => {
        const renewed = await executionTransaction(this.deps, userId, [
          sql`
          update agent_artifacts set upload_expires_at = clock_timestamp() + interval '60 seconds'
          where id = ${id}::uuid and user_id = ${userId}::uuid and run_token = ${token}::uuid
            and state = 'pending' and upload_expires_at > clock_timestamp() returning id`,
        ])
        if (!renewed[1]!.rows[0]) throw new StateConflictError('上传租约已变化，未继续写入', {})
      })()
        .catch((cause) => transfer.abort(cause))
        .finally(() => {
          renewal = null
        })
    }, 10_000)
    const cancel = () => {
      void reader.cancel(active.reason).catch(() => undefined)
    }
    active.addEventListener('abort', cancel, { once: true })
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        active.throwIfAborted()
        const part = await reader.read()
        active.throwIfAborted()
        if (part.done) controller.close()
        else controller.enqueue(part.value)
      },
      cancel: (reason) => reader.cancel(reason),
    })
    try {
      const saved = await this.store.save(
        userId,
        storageId,
        new Response(stream, { headers: response.headers }),
        row,
        () => active.throwIfAborted(),
        false,
      )
      active.throwIfAborted()
      const [, updated] = await this.deps.db.batch([
        this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
        this.deps.db
          .update(agentArtifacts)
          .set({ state: 'saved', sha256: saved.sha256, error: null, uploadExpiresAt: null })
          .where(and(owned, sql`${agentArtifacts.uploadExpiresAt} > clock_timestamp()`))
          .returning(),
      ])
      if (!updated[0]) throw new StateConflictError('上传完成前租约变化，原件未发布', {})
      return materials.publicArtifact(updated[0])
    } catch (cause) {
      await this.store.remove(userId, storageId)
      await this.deps.db
        .update(agentArtifacts)
        .set({
          state: 'failed',
          uploadExpiresAt: null,
          error: cause instanceof Error ? cause.message : String(cause),
        })
        .where(owned)
      throw cause
    } finally {
      clearInterval(timer)
      await renewal
      active.removeEventListener('abort', cancel)
      await reader.cancel().catch(() => {
        /* 原始传输错误由上层返回。 */
      })
    }
  }

  async attachments(userId: string, ids: string[] = []) {
    if (!ids.length) return []
    const rows = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          inArray(agentArtifacts.id, ids),
          eq(agentArtifacts.upload, true),
          eq(agentArtifacts.state, 'saved'),
        ),
      )
    if (new Set(ids).size !== ids.length || rows.length !== ids.length)
      throw new ValidationError('附件不存在、不属于当前账号或尚未上传完成', { ids })
    const materials = new AgentMaterialsService(this.deps)
    return ids.map((id) => materials.publicArtifact(rows.find((row) => row.id === id)!))
  }

  async artifacts(userId: string, taskId: string) {
    return (await this.artifactsForTasks(userId, [taskId])).get(taskId) ?? []
  }

  async artifactsForTasks(userId: string, taskIds: string[]) {
    const artifacts = new Map<string, (AgentArtifact & { version: number })[]>()
    if (!taskIds.length) return artifacts
    const rows = await this.deps.db
      .select({
        taskId: agentTasks.id,
        artifact: agentArtifacts,
        version: sql<number>`(
      select count(*)::int from agent_artifacts earlier join agent_executions previous on previous.id = earlier.execution_id
      join agent_executions current on current.id = agent_artifacts.execution_id
      where earlier.user_id = ${userId}::uuid and earlier.state = 'saved'
        and previous.spec->'operation'->>'type' = 'publish_file'
        and previous.work_item_id = current.work_item_id and earlier.name = agent_artifacts.name
        and (earlier.created_at, earlier.id) <= (agent_artifacts.created_at, agent_artifacts.id))`,
      })
      .from(agentArtifacts)
      .innerJoin(agentExecutions, eq(agentExecutions.id, agentArtifacts.executionId))
      .innerJoin(
        agentTasks,
        and(
          eq(agentTasks.workItemId, agentExecutions.workItemId),
          eq(agentTasks.workRevision, agentExecutions.workRevision),
          eq(agentTasks.userId, agentExecutions.userId),
        ),
      )
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.state, 'saved'),
          eq(agentTasks.userId, userId),
          inArray(agentTasks.id, taskIds),
          sql`${agentExecutions.spec}->'operation'->>'type' = 'publish_file'`,
          sql`exists(select 1 from jsonb_array_elements(${agentTasks.activity}) entry
          where entry->'details'->'output'->>'executionId' = ${agentExecutions.id}::text)`,
        ),
      )
      .orderBy(agentArtifacts.createdAt, agentArtifacts.id)
    const materials = new AgentMaterialsService(this.deps)
    for (const row of rows) {
      const artifact = { ...materials.publicArtifact(row.artifact), version: row.version }
      const previous = artifacts.get(row.taskId)
      if (previous) previous.push(artifact)
      else artifacts.set(row.taskId, [artifact])
    }
    return artifacts
  }
}
