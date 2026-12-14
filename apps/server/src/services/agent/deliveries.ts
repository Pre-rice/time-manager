import { and, eq, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { agentDeliveryInputSchema } from '@tm/shared/contracts'
import { agentArtifacts } from '../../db/schema.js'
import type { AppDeps } from '../../types.js'
import { StateConflictError, ValidationError } from '../../lib/errors.js'
import { executionTransaction, type AgentDeviceIdentity } from './devices.js'
import { activeExecutionGuard } from './executions.js'
import { ACCOUNT_LIMIT, MaterialFileStore, materialStorageRoot } from './materialFiles.js'
import { AgentMaterialsService } from './materials.js'
import { inspectImage } from '../../lib/images.js'

const MAX_DECODED_IMAGE_TYPES = 128
const decodedImageTypes = new Map<string, string>()

/** 工作文件只复制到托管区；固定步骤结果获接受后才发布，历史版本不随源文件变化。 */
export class AgentDeliveriesService {
  private readonly store: MaterialFileStore
  constructor(private readonly deps: AppDeps) {
    this.store = new MaterialFileStore(materialStorageRoot(deps.env.AGENT_STORAGE_ROOT))
  }

  async receive(
    identity: AgentDeviceIdentity,
    id: string,
    input: z.infer<typeof agentDeliveryInputSchema>,
    response: Response,
    signal: AbortSignal,
  ) {
    const eligible = sql`${activeExecutionGuard(identity, id, input.attemptId)}
      and e.spec->>'kind' = 'local_tool' and (
        (e.spec->'operation'->>'type' = 'publish_file'
          and (e.spec->'operation'->>'name' is null or e.spec->'operation'->>'name' = ${input.name})
          and e.spec->'operation'->>'contentType' = ${input.contentType})
        or (e.spec->'operation'->>'type' = 'read_image'
          and ${input.contentType} in ('image/png','image/jpeg','image/webp','image/gif')))`
    const [existing] = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(and(eq(agentArtifacts.userId, identity.userId), eq(agentArtifacts.executionId, id)))
    if (
      existing?.runToken === input.attemptId &&
      existing.sha256 === input.sha256 &&
      existing.size === input.size &&
      existing.name === input.name &&
      existing.contentType === input.contentType
    ) {
      const valid = await this.deps.db.execute(
        sql`select e.id from agent_executions e,agent_devices d where ${eligible}`,
      )
      // 回执响应丢失时允许复用已发布的同一版本，不重新取得执行资格。
      if (!valid.rows[0] && existing.state !== 'saved')
        throw new StateConflictError('交付资格已变化，未发布文件', {})
      await this.store.verify(identity.userId, existing.storageId ?? id, input)
      await response.body?.cancel()
      return { received: true as const }
    }
    const storageId = randomUUID()
    const reserved = await executionTransaction(this.deps, identity.userId, [
      sql`
      insert into agent_artifacts(id,user_id,execution_id,storage_id,file_id,name,content_type,size,state,run_token)
      select e.id,e.user_id,e.id,${storageId}::uuid,
        case when e.spec->'operation'->>'type' = 'read_image' then 'image' else 'output' end,
        ${input.name},${input.contentType},${input.size},'pending',${input.attemptId}::uuid
      from agent_executions e,agent_devices d where ${eligible}
        and ${input.size} + coalesce((select sum(a.size) from agent_artifacts a
          where a.user_id = e.user_id and a.id <> e.id and a.state in ('pending','saved')),0) <= ${ACCOUNT_LIMIT}
      on conflict (id) do update set state = 'pending',error = null,storage_id = excluded.storage_id
        where agent_artifacts.state <> 'saved' and agent_artifacts.run_token = excluded.run_token
          and agent_artifacts.name = excluded.name and agent_artifacts.content_type = excluded.content_type
          and agent_artifacts.size = excluded.size and agent_artifacts.sha256 is null
      returning id
    `,
    ])
    if (!reserved[1]!.rows[0])
      throw new StateConflictError('交付资格、固定文件元信息或账号托管额度不满足，未发布文件', {
        limitBytes: ACCOUNT_LIMIT,
      })
    try {
      const saved = await this.store.save(identity.userId, storageId, response, input, () =>
        signal.throwIfAborted(),
      )
      signal.throwIfAborted()
      if (saved.sha256 !== input.sha256)
        throw new ValidationError('交付原件摘要与设备记录不符', {
          expected: input.sha256,
          actual: saved.sha256,
        })
      const stored = await executionTransaction(this.deps, identity.userId, [
        sql`
        update agent_artifacts a set sha256 = ${saved.sha256}
        from agent_executions e,agent_devices d where a.id = e.id and a.user_id = e.user_id
          and a.state = 'pending' and a.run_token = e.attempt_id and a.storage_id = ${storageId}::uuid and ${eligible} returning a.id
      `,
      ])
      if (!stored[1]!.rows[0])
        throw new StateConflictError('交付完成前执行资格变化，文件未发布', {})
      return { received: true as const }
    } catch (cause) {
      await this.store.remove(identity.userId, storageId)
      await this.deps.db
        .update(agentArtifacts)
        .set({
          state: 'failed',
          sha256: null,
          error: cause instanceof Error ? cause.message : String(cause),
        })
        .where(
          and(
            eq(agentArtifacts.id, id),
            eq(agentArtifacts.userId, identity.userId),
            eq(agentArtifacts.runToken, input.attemptId),
            eq(agentArtifacts.state, 'pending'),
            eq(agentArtifacts.storageId, storageId),
          ),
        )
      throw cause
    }
  }

  async input(identity: AgentDeviceIdentity, id: string, attemptId: string) {
    const result = await this.deps.db.execute(sql`
      select e.spec->'operation'->>'artifactId' as artifact_id from agent_executions e,agent_devices d
      where ${activeExecutionGuard(identity, id, attemptId)} and e.spec->>'kind' = 'local_tool'
        and e.spec->'operation'->>'type' = 'import_artifact'`)
    const artifactId = result.rows[0]?.['artifact_id']
    if (typeof artifactId !== 'string')
      throw new StateConflictError('原件读取资格已变化或步骤不匹配', {})
    return new AgentMaterialsService(this.deps).downloadSaved(identity.userId, artifactId)
  }

  /** 持久记录只保存引用；每次模型请求前按账号和已接受回执读取固定版本。 */
  async modelImages(userId: string, ids: string[]) {
    const images = new Map<string, { contentType: string; data: string; sha256: string }>()
    if (!ids.length) return images
    const result = await this.deps.db.execute<{
      id: string
      storage_id: string
      size: number
      sha256: string
      content_type: string
    }>(sql`
      select a.id, coalesce(a.storage_id, a.id) as storage_id, a.size, a.sha256, a.content_type
      from agent_artifacts a join agent_executions e
        on e.id = a.execution_id and e.user_id = a.user_id
      where a.id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and a.user_id = ${userId}::uuid and a.state = 'saved'
        and a.material_id is null
        and e.status = 'succeeded' and e.spec->>'kind' = 'local_tool'
        and e.spec->'operation'->>'type' = 'read_image'
        and a.run_token = e.attempt_id
        and a.sha256 = e.result->'toolResult'->'value'->>'sha256'`)
    const savedIds = new Set(result.rows.map(({ id }) => id))
    const missing = ids.find((id) => !savedIds.has(id))
    if (missing) throw new ValidationError('图片没有该账号的有效固定读取回执', { id: missing })

    for (const saved of result.rows) {
      const { id } = saved
      const bytes = await this.store.readBytes(userId, saved.storage_id, saved)
      const digest = saved.sha256
      // 只复用逐字节一致的解码结果。送给模型的实际字节每次仍须核对。
      const cached = decodedImageTypes.get(digest)
      const contentType = cached ?? (await inspectImage(bytes)).contentType
      if (contentType !== saved.content_type)
        throw new ValidationError('图片真实格式与固定附件不符', { id })
      if (!cached) {
        if (decodedImageTypes.size >= MAX_DECODED_IMAGE_TYPES) {
          const oldest = decodedImageTypes.keys().next().value
          if (oldest !== undefined) decodedImageTypes.delete(oldest)
        }
        decodedImageTypes.set(digest, contentType)
      }
      images.set(id, { contentType, data: bytes.toString('base64'), sha256: digest })
    }
    return images
  }
}
