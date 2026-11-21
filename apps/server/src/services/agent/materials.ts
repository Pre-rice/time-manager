import { randomUUID } from 'node:crypto'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { tool } from 'ai'
import { z } from 'zod'
import { agentArtifactSchema, type AgentArtifact } from '@tm/shared/contracts'
import {
  ELEARNING_TARGET,
  fetchWithElearningSession,
  type FudanSession,
} from '@tm/shared/elearning/fetch'
import { parseAssignmentFile, parseAssignmentMaterial } from '@tm/shared/elearning/materials'
import { agentArtifacts, agentMaterials, agentTasks, tasks } from '../../db/schema.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import { SemestersService } from '../semesters.js'
import { elearningExternalId } from '../fudanSync/rules.js'
import {
  ACCOUNT_LIMIT,
  MaterialFileStore,
  materialStorageRoot,
  withFileResponse,
} from './materialFiles.js'
import type { AppDeps } from '../../types.js'
import { executionTransaction } from './devices.js'
import { withSchoolSession } from './school.js'
import { automationGuard } from './automationPolicy.js'
import { AgentAutomationSources } from './automationSources.js'

type Run = {
  taskId: string
  token: string
  signal: AbortSignal
  assertActive: () => void
  authorization?: SQL
}
type ArtifactRow = typeof agentArtifacts.$inferSelect

export const downloadAssignmentFileSchema = z.strictObject({
  materialId: z.uuid(),
  fileId: z.string().regex(/^\d+$/),
})

function firstItems<T>(items: T[], budget: number) {
  const result: T[] = []
  for (const item of items) {
    if (JSON.stringify([...result, item]).length > budget) break
    result.push(item)
  }
  return result
}

/** 预算按实际 JSON 字符计算，续读游标始终指向原文，不丢弃超长条目。 */
function textPage<T extends Record<string, unknown>>(text: string, offset: number, extra: T) {
  if (offset > text.length)
    throw new ValidationError('续读位置超过全文长度', { total: text.length })
  let end = Math.min(text.length, offset + 8_000)
  const page = () => ({
    ...extra,
    text: text.slice(offset, end),
    offset,
    totalChars: text.length,
    nextOffset: end < text.length ? end : null,
  })
  while (JSON.stringify(page()).length > 22_000 && end > offset)
    end = offset + Math.floor((end - offset) / 2)
  return page()
}

/** 受控作业资料：学校只读，本机副本的每次发布仍须通过当前执行令牌。 */
export class AgentMaterialsService {
  private readonly store: MaterialFileStore
  private readonly reconciledUsers = new Set<string>()
  constructor(private readonly deps: AppDeps) {
    this.store = new MaterialFileStore(materialStorageRoot(deps.env.AGENT_STORAGE_ROOT))
  }

  private guard(userId: string, run: Run) {
    return sql`exists(select 1 from ${agentTasks} where ${agentTasks.id} = ${run.taskId} and ${agentTasks.userId} = ${userId} and ${agentTasks.runToken} = ${run.token} and ${agentTasks.status} = 'running' and ${agentTasks.stopRequestedAt} is null and ${run.authorization ?? sql`${agentTasks.runExpiresAt} > now()`} and ${automationGuard(userId, run.taskId)})`
  }

  private async active(userId: string, run: Run) {
    run.assertActive()
    const rows = await this.deps.db
      .select({ id: agentTasks.id })
      .from(agentTasks)
      .where(and(eq(agentTasks.id, run.taskId), this.guard(userId, run)))
    if (!rows[0]) throw new StateConflictError('本轮已停止或失去执行资格，不能发布资料', null)
    run.assertActive()
  }

  private async school<T>(
    userId: string,
    run: Run,
    work: (session: FudanSession, scrub: (text: string) => string) => Promise<T>,
  ) {
    await this.active(userId, run)
    return withSchoolSession(this.deps, userId, run.signal, run.assertActive, work)
  }

  private async material(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentMaterials)
      .where(
        and(
          eq(agentMaterials.id, id),
          eq(agentMaterials.userId, userId),
          isNull(agentMaterials.deletedAt),
        ),
      )
    if (!row) throw new NotFoundError('作业资料', id)
    return row
  }

  private async reconcile(userId: string) {
    if (this.reconciledUsers.has(userId)) return
    const abandoned = await this.deps.db
      .update(agentArtifacts)
      .set({
        state: 'failed',
        error: '原执行已停止、中断或过期，文件未完成',
      })
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.state, 'pending'),
          sql`${agentArtifacts.materialId} is not null`,
          sql`not exists(select 1 from ${agentTasks} where ${agentTasks.userId} = ${userId} and ${agentTasks.runToken} = ${agentArtifacts.runToken} and ${agentTasks.status} = 'running' and ${agentTasks.stopRequestedAt} is null
            and (${agentTasks.runExpiresAt} > now() or (${agentTasks.runExpiresAt} is null and exists(
              select 1 from jsonb_array_elements(${agentTasks.modelState}->'pending') p
              where p->'spec'->>'kind' = 'material_download'
                and p->'spec'->>'materialId' = ${agentArtifacts.materialId}::text
                and p->'spec'->>'fileId' = ${agentArtifacts.fileId}
                and p->'download'->>'status' = 'running'
                and (p->'download'->>'expiresAt')::timestamptz > now()))))`,
        ),
      )
      .returning()
    for (const artifact of abandoned) await this.store.discard(userId, artifact.id)
    this.reconciledUsers.add(userId)
  }

  publicArtifact(row: ArtifactRow): AgentArtifact {
    return agentArtifactSchema.parse({
      ...row,
      fileId: row.fileId === 'body' ? null : row.fileId,
      downloadUrl: row.state === 'saved' ? `/api/v1/agent/artifacts/${row.id}/download` : null,
    })
  }

  async read(userId: string, id: string, offset = 0) {
    const row = await this.material(userId, id)
    await this.reconcile(userId)
    const { text, files, unresolved, ...detail } = row.detail
    const artifacts = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(and(eq(agentArtifacts.materialId, id), eq(agentArtifacts.userId, userId)))
    const filePage = firstItems(files, 2500)
    const linkPage = firstItems(unresolved, 1500)
    const artifactPage = firstItems(
      artifacts.map((row) => this.publicArtifact(row)),
      3000,
    )
    const metadataOmitted =
      detail.title.length > 300 ||
      detail.sourceUrl.length > 1000 ||
      JSON.stringify(detail.submissionTypes).length > 500
    return textPage(text, offset, {
      id,
      sourceId: row.sourceId,
      fetchedAt: row.createdAt.toISOString(),
      ...detail,
      title: detail.title.slice(0, 300),
      sourceUrl: detail.sourceUrl.slice(0, 1000),
      submissionTypes:
        JSON.stringify(detail.submissionTypes).length <= 500 ? detail.submissionTypes : [],
      metadataOmitted,
      files: filePage,
      totalFiles: files.length,
      unresolved: linkPage,
      totalUnresolved: unresolved.length,
      manifestOmitted:
        metadataOmitted ||
        filePage.length < files.length ||
        linkPage.length < unresolved.length ||
        artifactPage.length < artifacts.length,
      artifacts: artifactPage,
      attachmentsRead: false,
    })
  }

  async references(userId: string, id: string, offset: number) {
    const row = await this.material(userId, id)
    await this.reconcile(userId)
    const { text: _text, ...manifest } = row.detail
    const artifacts = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(and(eq(agentArtifacts.materialId, id), eq(agentArtifacts.userId, userId)))
    return textPage(
      JSON.stringify({
        ...manifest,
        artifacts: artifacts.map((item) => this.publicArtifact(item)),
      }),
      offset,
      { id, format: 'JSON清单，按字符续读；包含完整元信息、引用与文件状态' },
    )
  }

  async acquire(userId: string, target: string, run: Run) {
    await this.active(userId, run)
    await new AgentAutomationSources(this.deps).checkTask(userId, run.taskId, run.signal)
    let courseId: string | undefined
    let assignmentId: string | undefined
    if (target.startsWith('https://')) {
      const url = new URL(target)
      const match =
        url.origin === new URL(ELEARNING_TARGET.baseUrl).origin
          ? /^\/courses\/(\d+)\/assignments\/(\d+)\/?$/.exec(url.pathname)
          : null
      if (!match) throw new ValidationError('请提供 eLearning 作业原链接', null)
      ;[, courseId, assignmentId] = match
    }
    const owned = await this.deps.db
      .select({ id: tasks.id, externalId: tasks.externalId })
      .from(tasks)
      .where(and(eq(tasks.userId, userId), eq(tasks.source, 'elearning'), isNull(tasks.deletedAt)))
    const match = owned.find(
      (row) =>
        row.id === target ||
        row.externalId === target ||
        (courseId && row.externalId?.endsWith(`|${courseId}|${assignmentId}`)),
    )
    let sourceId = match?.externalId
    if (sourceId) {
      const parts = /^elearning\|(\d+)\|(\d+)\|(\d+)$/.exec(sourceId)
      if (!parts) throw new ValidationError('同步作业来源标识格式异常', { sourceId })
      courseId = parts[2]
      assignmentId = parts[3]
      const [existing] = await this.deps.db
        .select({ id: agentMaterials.id })
        .from(agentMaterials)
        .where(
          and(
            eq(agentMaterials.userId, userId),
            eq(agentMaterials.taskId, run.taskId),
            eq(agentMaterials.sourceId, sourceId),
            isNull(agentMaterials.deletedAt),
          ),
        )
      if (existing) return this.read(userId, existing.id)
    }
    if (!courseId || !assignmentId)
      throw new ValidationError('未找到指定作业，请先查询同步待办或提供原链接', null)
    return this.school(userId, run, async (session, scrub) => {
      if (!sourceId) {
        const semester = await new SemestersService(this.deps).get(userId)
        if (!semester) throw new ValidationError('请先同步当前学期，再定位新作业', null)
        const current = await fetchWithElearningSession(session, semester)
        if (
          !current.term ||
          !current.assignments.some(
            (item) => item.courseId === courseId && item.id === assignmentId,
          )
        )
          throw new ValidationError('指定作业不在当前账号可访问的学期作业中', null)
        sourceId = elearningExternalId(current.term.id, courseId!, assignmentId!)
      }
      const raw = await session.fetchJson(
        `${session.target.baseUrl}/api/v1/courses/${courseId}/assignments/${assignmentId}?include[]=submission`,
        '读取教师作业正文',
      )
      await new AgentAutomationSources(this.deps).checkMaterial(userId, run.taskId, session, raw)
      const parsed = parseAssignmentMaterial(raw, {
        courseId: courseId!,
        assignmentId: assignmentId!,
        baseUrl: session.target.baseUrl,
      })
      // 在分页前脱敏，避免凭据恰好跨页时泄露。
      parsed.detail.text = scrub(parsed.detail.text)
      parsed.detail.title = scrub(parsed.detail.title)
      for (const reference of [...parsed.detail.files, ...parsed.detail.unresolved])
        reference.label = scrub(reference.label)
      run.assertActive()
      const id = randomUUID()
      const inserted = await this.deps.db
        .insert(agentMaterials)
        .select(
          this.deps.db
            .select({
              id: sql<string>`${id}::uuid`.as('id'),
              userId: sql<string>`${userId}::uuid`.as('user_id'),
              taskId: sql<string>`${run.taskId}::uuid`.as('task_id'),
              sourceId: sql<string>`${sourceId}`.as('source_id'),
              detail: sql<typeof parsed.detail>`${JSON.stringify(parsed.detail)}::jsonb`.as(
                'detail',
              ),
              createdAt: sql<Date>`now()`.as('created_at'),
              deletedAt: sql<Date | null>`null::timestamptz`.as('deleted_at'),
            })
            .from(agentTasks)
            .where(and(eq(agentTasks.id, run.taskId), this.guard(userId, run))),
        )
        .onConflictDoNothing()
        .returning()
      if (!inserted[0]) {
        await this.active(userId, run)
        const [existing] = await this.deps.db
          .select()
          .from(agentMaterials)
          .where(
            and(
              eq(agentMaterials.taskId, run.taskId),
              eq(agentMaterials.sourceId, sourceId!),
              eq(agentMaterials.userId, userId),
              isNull(agentMaterials.deletedAt),
            ),
          )
        if (!existing) throw new StateConflictError('资料快照未登记', null)
        return this.read(userId, existing.id)
      }
      const bytes = Buffer.from(parsed.html, 'utf8')
      await this.save(
        userId,
        id,
        { fileId: 'body', name: '教师正文.html', size: bytes.length, contentType: 'text/html' },
        run,
        (consume) => consume(new Response(bytes)),
      )
      return this.read(userId, id)
    })
  }

  private async save(
    userId: string,
    materialId: string,
    file: { fileId: string; name: string; size: number; contentType: string },
    run: Run,
    download: (
      consume: (response: Response) => Promise<{ size: number; sha256: string }>,
    ) => Promise<{ size: number; sha256: string }>,
  ) {
    await this.active(userId, run)
    await this.reconcile(userId)
    const [old] = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.materialId, materialId),
          eq(agentArtifacts.fileId, file.fileId),
        ),
      )
    if (old?.state === 'saved') {
      await this.store.verify(userId, old.id, { size: old.size, sha256: old.sha256! })
      return this.publicArtifact(old)
    }
    const id = randomUUID()
    const reserved = await executionTransaction(this.deps, userId, [
      sql`
      insert into agent_artifacts(id,user_id,material_id,file_id,name,size,content_type,state,run_token)
      select ${id}::uuid,${userId}::uuid,${materialId}::uuid,${file.fileId},${file.name},${file.size},${file.contentType},'pending',${run.token}::uuid
      from agent_tasks where id = ${run.taskId}::uuid and ${this.guard(userId, run)}
        and exists(select 1 from agent_materials m where m.id = ${materialId}::uuid and m.user_id = ${userId}::uuid and m.deleted_at is null)
        and ${file.size} + coalesce((select sum(a.size) from agent_artifacts a
          where a.user_id = ${userId}::uuid and a.state in ('pending','saved')
          and (a.material_id is distinct from ${materialId}::uuid or a.file_id <> ${file.fileId})),0) <= ${ACCOUNT_LIMIT}
      on conflict (material_id,file_id) do update set id = excluded.id,name = excluded.name,size = excluded.size,
        content_type = excluded.content_type,state = 'pending',sha256 = null,error = null,run_token = excluded.run_token
        where agent_artifacts.state <> 'saved'
      returning id
    `,
    ])
    if (!reserved[1]!.rows[0]) {
      await this.active(userId, run)
      throw new ValidationError('账号托管资料额度不足或附件状态已变化，请重新读取资料', {
        limitBytes: ACCOUNT_LIMIT,
      })
    }
    const actualId = id
    try {
      const stored = await download((response) =>
        this.store.save(userId, actualId, response, file, run.assertActive),
      )
      run.assertActive()
      const published = await this.deps.db
        .update(agentArtifacts)
        .set({ state: 'saved', ...stored })
        .where(
          and(
            eq(agentArtifacts.id, actualId),
            eq(agentArtifacts.userId, userId),
            eq(agentArtifacts.runToken, run.token),
            eq(agentArtifacts.state, 'pending'),
            this.guard(userId, run),
            sql`exists(select 1 from ${agentMaterials} where ${agentMaterials.id} = ${materialId} and ${agentMaterials.userId} = ${userId} and ${agentMaterials.deletedAt} is null)`,
          ),
        )
        .returning()
      if (!published[0])
        throw new StateConflictError('附件完成时本轮已停止或资料已删除，未发布', null)
      return this.publicArtifact(published[0])
    } catch (cause) {
      await this.store.remove(userId, actualId)
      await this.deps.db
        .update(agentArtifacts)
        .set({
          state: 'failed',
          error: run.signal.aborted
            ? '本轮已停止或超时，附件未完成'
            : '附件未通过获取或核验，详见所属工具错误',
        })
        .where(
          and(
            eq(agentArtifacts.id, actualId),
            eq(agentArtifacts.userId, userId),
            eq(agentArtifacts.runToken, run.token),
            eq(agentArtifacts.state, 'pending'),
          ),
        )
      throw cause
    }
  }

  async download(userId: string, materialId: string, fileId: string, run: Run) {
    const material = await this.material(userId, materialId)
    if (!material.detail.files.some((file) => file.fileId === fileId))
      throw new NotFoundError('作业直接引用附件', fileId)
    await this.active(userId, run)
    await new AgentAutomationSources(this.deps).checkTask(userId, run.taskId, run.signal)
    const [saved] = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(
        and(
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.materialId, materialId),
          eq(agentArtifacts.fileId, fileId),
          eq(agentArtifacts.state, 'saved'),
        ),
      )
    if (saved) {
      await this.store.verify(userId, saved.id, { size: saved.size, sha256: saved.sha256! })
      return this.publicArtifact(saved)
    }
    return this.school(userId, run, async (session, scrub) => {
      const readMetadata = () =>
        session.fetchJson(
          `${session.target.baseUrl}/api/v1/files/${fileId}`,
          '读取指定作业附件元信息',
        )
      const raw = await readMetadata()
      const sources = new AgentAutomationSources(this.deps)
      await sources.checkFile(userId, run.taskId, fileId, async () => raw, run.signal)
      const metadata = parseAssignmentFile(raw, fileId)
      return this.save(
        userId,
        materialId,
        {
          fileId,
          name: scrub(metadata.name),
          size: metadata.size,
          contentType: metadata.contentType,
        },
        run,
        async (consume) => {
          const result = await withFileResponse(
            session,
            metadata.url,
            run.signal,
            consume,
            this.deps.materialExternalFetch,
          )
          await sources.checkFile(userId, run.taskId, fileId, readMetadata, run.signal)
          return result
        },
      )
    })
  }

  async downloadSaved(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentArtifacts)
      .where(
        and(
          eq(agentArtifacts.id, id),
          eq(agentArtifacts.userId, userId),
          eq(agentArtifacts.state, 'saved'),
        ),
      )
    if (!row || !row.sha256) throw new NotFoundError('资料文件', id)
    if (row.materialId) await this.material(userId, row.materialId)
    return {
      artifact: this.publicArtifact(row),
      stream: await this.store.read(userId, row.storageId ?? id, {
        size: row.size,
        sha256: row.sha256,
      }),
    }
  }

  async remove(userId: string, id: string, run: Run) {
    await this.material(userId, id)
    await this.active(userId, run)
    const [removed] = await this.deps.db
      .update(agentMaterials)
      .set({ deletedAt: new Date() })
      .where(
        and(eq(agentMaterials.id, id), eq(agentMaterials.userId, userId), this.guard(userId, run)),
      )
      .returning()
    if (!removed) throw new StateConflictError('本轮已停止，未删除资料', null)
    const artifacts = await this.deps.db
      .update(agentArtifacts)
      .set({ state: 'deleted' })
      .where(and(eq(agentArtifacts.materialId, id), eq(agentArtifacts.userId, userId)))
      .returning()
    for (const artifact of artifacts) await this.store.remove(userId, artifact.id)
    return {
      materialId: id,
      deleted: true,
      affectedFiles: artifacts.length,
      scope: '仅本应用资料副本，学校作业与对话记录保留',
    }
  }
}

export function createMaterialTools(deps: AppDeps, userId: string, run: Run) {
  const service = new AgentMaterialsService(deps)
  const execute = async <T>(work: () => Promise<T>) => {
    run.assertActive()
    const value = await work()
    run.assertActive()
    if (JSON.stringify(value).length > 24_000)
      throw new ValidationError('资料结果超过24000字符，请分段读取正文或引用', null)
    return value
  }
  return {
    get_assignment: tool({
      description:
        '获取指定 eLearning 作业的教师正文快照、直接附件与未获取引用。target 为真实同步待办id、externalId或作业原链接；同轮重复调用复用快照。附件尚未读内容。正文nextOffset非空须续读；manifestOmitted须分页读取引用。',
      inputSchema: z.strictObject({ target: z.string().min(1).max(500) }),
      execute: ({ target }) => execute(() => service.acquire(userId, target, run)),
    }),
    read_assignment: tool({
      description:
        '续读当前用户已获取的教师正文或完整资料清单。section=text 按nextOffset分段读正文；section=references 的text是JSON清单片段，按字符nextOffset续读并拼接，含完整元信息、文件／未获取引用与附件状态。未读完不得声称完整。',
      inputSchema: z.strictObject({
        id: z.uuid(),
        section: z.enum(['text', 'references']),
        offset: z.number().int().nonnegative().optional(),
      }),
      execute: ({ id, section, offset }) =>
        execute(async () =>
          section === 'text'
            ? service.read(userId, id, offset)
            : service.references(userId, id, offset ?? 0),
        ),
    }),
    download_assignment_file: tool({
      description:
        '持久下载作业正文直接引用的指定Canvas附件，独立等待并核验后续接，返回本应用鉴权下载链接；每个文件单独调用，只保存原件，不读取附件内部。失败文件不能当作保存成功。',
      inputSchema: downloadAssignmentFileSchema,
      outputSchema: z.unknown(),
    }),
    delete_assignment_material: tool({
      description:
        '仅在当前用户明确要求删除指定资料副本时调用，删除指定快照及本地文件，保留对话删除事实；不修改学校数据。普通查询、下载、停止或修改日程不得调用。',
      inputSchema: z.strictObject({ materialId: z.uuid() }),
      execute: ({ materialId }) => execute(() => service.remove(userId, materialId, run)),
    }),
  }
}
