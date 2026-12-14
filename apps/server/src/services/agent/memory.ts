import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, sql, type SQLWrapper } from 'drizzle-orm'
import { tool } from 'ai'
import {
  agentMemorySchema,
  type AgentMemoryScope,
  type SaveAgentMemory,
  listAgentMemoriesSchema,
} from '@tm/shared/contracts'
import { z } from 'zod'
import { agentMemories, agentMemoryRevisions } from '../../db/schema.js'
import { NotFoundError, StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'

export type MemorySource = { taskId: string; requestId: string; token: string; message: string }
export class AgentMemoryContextLimitError extends ValidationError {}
export const memoryScopeKey = (scope: AgentMemoryScope) => JSON.stringify([scope.kind, scope.key])

export const hasStaleMemoryVersions = (versions: SQLWrapper, userId: SQLWrapper) => sql`exists (
  select 1 from jsonb_array_elements(${versions}) v
  left join agent_memories m on m.id = (v->>'id')::uuid and m.user_id = ${userId}
  where m.id is null or m.deleted or m.version <> (v->>'version')::int
)`

const publicMemory = (row: typeof agentMemories.$inferSelect) =>
  agentMemorySchema.parse({
    ...row,
    updatedAt: row.updatedAt.toISOString(),
  })

function activeMemories(rows: (typeof agentMemories.$inferSelect)[]) {
  const memories = rows.filter((row) => !row.deleted).map(publicMemory)
  if (JSON.stringify(memories).length > 20_000)
    throw new AgentMemoryContextLimitError(
      '本次范围内的有效约定超过上下文预算，须缩小工作范围或整理约定；未截断',
      { count: memories.length },
    )
  return memories
}

export class AgentMemoryService {
  constructor(private readonly deps: AppDeps) {}

  private source(userId: string, source: MemorySource, quote: string, scope?: AgentMemoryScope) {
    if (!source.message.includes(quote))
      throw new ValidationError('记忆来源必须逐字引用本条用户消息，不能取自旧历史或文件', {})
    return sql`exists(select 1 from agent_tasks t where t.id = ${source.taskId}::uuid
      and t.user_id = ${userId}::uuid and t.run_token = ${source.token}::uuid
      and t.status = 'running' and t.stop_requested_at is null and t.run_expires_at > now()
      and not t.superseded
      and (${scope?.kind === 'work' ? sql`t.work_item_id = ${scope.key}::uuid` : sql`true`})
      and (t.work_item_id is null or exists(select 1 from agent_work_items w
        where w.id = t.work_item_id and w.user_id = t.user_id and w.revision = t.work_revision))
      and exists(select 1 from jsonb_array_elements(t.messages) m where m->>'role' = 'user'
        and m->>'requestId' = ${source.requestId} and m->>'text' = ${source.message}) for update of t)`
  }

  async get(userId: string, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentMemories)
      .where(and(eq(agentMemories.userId, userId), eq(agentMemories.id, id)))
    if (!row) throw new NotFoundError('记忆', id)
    return publicMemory(row)
  }

  async list(userId: string, query: z.infer<typeof listAgentMemoriesSchema>) {
    const rows = await this.deps.db
      .select()
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.userId, userId),
          eq(agentMemories.deleted, false),
          query.kind ? sql`${agentMemories.scope}->>'kind' = ${query.kind}` : undefined,
          query.key !== undefined ? sql`${agentMemories.scope}->>'key' = ${query.key}` : undefined,
          query.search
            ? sql`strpos(lower(${agentMemories.topic} || ' ' || ${agentMemories.content}), lower(${query.search})) > 0`
            : undefined,
        ),
      )
      .orderBy(desc(agentMemories.updatedAt), desc(agentMemories.id))
      .offset(query.offset)
      .limit(21)
    const items = []
    for (const row of rows.slice(0, 20)) {
      const value = publicMemory(row)
      if (items.length && JSON.stringify([...items, value]).length > 20_000) break
      items.push(value)
    }
    return {
      memories: items,
      nextOffset: rows.length > items.length ? query.offset + items.length : null,
    }
  }

  private async scopedMemories(
    userId: string,
    scopes: AgentMemoryScope[],
    includeForgotten: boolean,
  ) {
    const keys = [...new Set(scopes.map(memoryScopeKey))]
    if (!keys.length) return []
    return this.deps.db
      .select()
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.userId, userId),
          includeForgotten ? undefined : eq(agentMemories.deleted, false),
          inArray(agentMemories.scopeKey, keys),
        ),
      )
      .orderBy(agentMemories.scopeKey, agentMemories.topic)
  }

  async context(userId: string, scopes: AgentMemoryScope[]) {
    return activeMemories(await this.scopedMemories(userId, scopes, false))
  }

  /** 只用本账号的已有名称匹配；课／课程是课程名称的可选称呼。 */
  async namedScope(userId: string, message: string) {
    const key = sql<string>`${agentMemories.scope}->>'key'`
    const name = sql<string>`case when ${agentMemories.scope}->>'kind' = 'course'
      then regexp_replace(${key}, '(课程|课)$', '') else ${key} end`
    const scopes = await this.deps.db
      .selectDistinct({ scope: agentMemories.scope, name })
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.userId, userId),
          sql`${agentMemories.scope}->>'kind' in ('course', 'project')`,
          sql`(strpos(${message}, ${key}) > 0 or strpos(${message}, ${name}) > 0)`,
        ),
      )
    const matchesName = (name: string) => {
      if (name.length < 2 || !/\p{L}/u.test(name) || z.uuid().safeParse(name).success) return false
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const left = /^\w/.test(name) ? '(?<!\\w)' : ''
      const right = /\w$/.test(name) ? '(?!\\w)' : ''
      return new RegExp(`${left}${literal}${right}`, 'u').test(message)
    }
    const matches = scopes.filter(({ scope, name }) => matchesName(scope.key) || matchesName(name))
    return matches.length === 1 ? matches[0]!.scope : null
  }

  /** 遗忘依据只带主题与版本，不能把被遗忘内容重新注入为有效约定。 */
  async forModel(userId: string, scopes: AgentMemoryScope[]) {
    // 同一数据库快照读取现行约定与遗忘依据，避免并发遗忘或恢复时出现矛盾版本。
    const rows = await this.scopedMemories(userId, scopes, true)
    const context = {
      memories: activeMemories(rows),
      forgotten: rows
        .filter((row) => row.deleted)
        .map(({ id, scope, topic, version }) => ({ id, scope, topic, version })),
    }
    if (JSON.stringify(context).length > 20_000)
      throw new AgentMemoryContextLimitError(
        '有效约定及遗忘依据超过上下文预算，须缩小范围；未截断',
        {},
      )
    return context
  }

  async outdatedHistory(
    userId: string,
    tasks: { id: string; memoryVersions: { id: string; version: number }[] }[],
  ) {
    const ids = [...new Set(tasks.flatMap((task) => task.memoryVersions.map((item) => item.id)))]
    if (!ids.length) return new Set<string>()
    const rows = await this.deps.db
      .select({
        id: agentMemories.id,
        version: agentMemories.version,
        deleted: agentMemories.deleted,
      })
      .from(agentMemories)
      .where(and(eq(agentMemories.userId, userId), inArray(agentMemories.id, ids)))
    const current = new Map(rows.map((row) => [row.id, row]))
    return new Set(
      tasks
        .filter((task) =>
          task.memoryVersions.some((used) => {
            const memory = current.get(used.id)
            return !memory || memory.deleted || memory.version !== used.version
          }),
        )
        .map((task) => task.id),
    )
  }

  async save(userId: string, input: SaveAgentMemory, source: MemorySource) {
    const guard = this.source(userId, source, input.sourceQuote, input.scope)
    const scopeKey = memoryScopeKey(input.scope)
    const [existing] = await this.deps.db
      .select()
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.userId, userId),
          eq(agentMemories.scopeKey, scopeKey),
          eq(agentMemories.topic, input.topic),
        ),
      )
    if (existing && !input.replace) {
      if (!existing.deleted && existing.content === input.content) {
        const check = await this.deps.db
          .execute(sql`select id from agent_memories where id = ${existing.id}::uuid
          and user_id = ${userId}::uuid and version = ${existing.version} and ${guard}`)
        if (!check.rows.length)
          throw new StateConflictError('记忆或执行资格已变化，不能确认本次约定', {})
        return this.get(userId, existing.id)
      }
      throw new StateConflictError('该范围已有同主题约定或遗忘记录，须读取后明确替代或重新记住', {
        id: existing.id,
        version: existing.version,
      })
    }
    if (input.replace && (!existing || existing.id !== input.replace.id))
      throw new StateConflictError('替代对象与约定范围或主题不一致', {})
    const id = existing?.id ?? randomUUID()
    const version = existing ? input.replace!.version + 1 : 1
    const change = existing
      ? sql`update agent_memories set content = ${input.content}, version = version + 1, deleted = false,
          source_task_id = ${source.taskId}::uuid, source_request_id = ${source.requestId}::uuid,
          source_quote = ${input.sourceQuote}
          where id = ${id}::uuid and user_id = ${userId}::uuid and version = ${input.replace!.version} and ${guard}
          returning *`
      : sql`insert into agent_memories(id,user_id,scope,scope_key,topic,content,version,deleted,source_task_id,source_request_id,source_quote)
          select ${id}::uuid,${userId}::uuid,${JSON.stringify(input.scope)}::jsonb,${scopeKey},${input.topic},${input.content},1,false,
            ${source.taskId}::uuid,${source.requestId}::uuid,${input.sourceQuote} where ${guard}
          on conflict do nothing returning *`
    const [, result] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.deps.db.execute(sql`with changed as (${change})
      insert into agent_memory_revisions(id,user_id,memory_id,version,content,operation,source_task_id,source_request_id,source_quote)
      select ${randomUUID()}::uuid,user_id,id,version,content,${existing ? 'replace' : 'save'},source_task_id,source_request_id,source_quote
      from changed returning memory_id`),
    ])
    if (!result.rows.length)
      throw new StateConflictError('记忆或执行资格已变化，本次约定未保存', { id, version })
    return this.get(userId, id)
  }

  async forget(
    userId: string,
    input: { id: string; version: number; sourceQuote: string },
    source: MemorySource,
  ) {
    const current = await this.get(userId, input.id)
    const guard = this.source(userId, source, input.sourceQuote, current.scope)
    if (current.deleted) {
      const check = await this.deps.db
        .execute(sql`select id from agent_memories where id = ${input.id}::uuid
        and user_id = ${userId}::uuid and deleted and version = ${input.version} and ${guard}`)
      if (!check.rows.length)
        throw new StateConflictError('记忆或执行资格已变化，不能确认本次遗忘', {})
      return current
    }
    const [, result] = await this.deps.db.batch([
      this.deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.deps.db.execute(sql`with changed as (
      update agent_memories set content = null, deleted = true, version = version + 1,
        source_task_id = ${source.taskId}::uuid, source_request_id = ${source.requestId}::uuid, source_quote = ${input.sourceQuote}
      where id = ${input.id}::uuid and user_id = ${userId}::uuid and version = ${input.version} and ${guard}
      returning *
    ) insert into agent_memory_revisions(id,user_id,memory_id,version,content,operation,source_task_id,source_request_id,source_quote)
      select ${randomUUID()}::uuid,user_id,id,version,null,'forget',source_task_id,source_request_id,source_quote
      from changed returning memory_id`),
    ])
    if (!result.rows.length)
      throw new StateConflictError('记忆或执行资格已变化，本次遗忘未保存', {})
    return this.get(userId, input.id)
  }

  async revisions(userId: string, id: string, offset = 0) {
    await this.get(userId, id)
    const rows = await this.deps.db
      .select()
      .from(agentMemoryRevisions)
      .where(and(eq(agentMemoryRevisions.userId, userId), eq(agentMemoryRevisions.memoryId, id)))
      .orderBy(desc(agentMemoryRevisions.version))
      .offset(offset)
      .limit(6)
    const revisions = []
    for (const row of rows.slice(0, 5)) {
      const { userId: _userId, ...revision } = row
      const value = { ...revision, createdAt: row.createdAt.toISOString() }
      if (revisions.length && JSON.stringify([...revisions, value]).length > 20_000) break
      revisions.push(value)
    }
    return {
      revisions,
      nextOffset: rows.length > revisions.length ? offset + revisions.length : null,
    }
  }
}

/** 大记录按同一份 JSON 快照续读，字符游标与列表、修订的行游标独立。 */
export function createMemoryReadTools(
  memories: AgentMemoryService,
  userId: string,
  read: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
) {
  const snapshots = new Map<string, { value: unknown; content: string; capturedAt: string }>()
  const characterOffsetSchema = z.number().int().nonnegative().default(0)
  const paging =
    '若返回contentFormat=json，content为capturedAt时刻的固定快照分段；保持其他参数相同，以nextCharacterOffset作为characterOffset续读，拼接content后解析JSON。nextCharacterOffset为空才读完，再使用JSON内的nextOffset翻记录页。从characterOffset=0重读刷新快照。'
  const page = (key: string, characterOffset: number, load: () => Promise<unknown>) =>
    read(async () => {
      if (characterOffset === 0) {
        const value = await load()
        snapshots.set(key, {
          value,
          content: JSON.stringify(value),
          capturedAt: new Date().toISOString(),
        })
      }
      const snapshot = snapshots.get(key)
      if (!snapshot)
        throw new ValidationError('请先从characterOffset=0读取记忆，再按返回位置续读', {})
      const { value, content, capturedAt } = snapshot
      if (characterOffset > content.length)
        throw new ValidationError('记忆字符读取位置超过总长度，请从起点重新读取', {
          characterOffset,
          totalCharacters: content.length,
        })
      if (characterOffset === 0 && content.length <= 20_000) return value
      const end = Math.min(characterOffset + 8_000, content.length)
      return {
        contentFormat: 'json',
        capturedAt,
        characterOffset,
        totalCharacters: content.length,
        nextCharacterOffset: end < content.length ? end : null,
        content: content.slice(characterOffset, end),
      }
    })
  return {
    list_memories: tool({
      description: `分页查账号有效共享约定，可按kind、key、关键词筛选。返回范围、来源及版本；列表不代表绑定范围，nextOffset非空须继续查询。${paging}`,
      inputSchema: listAgentMemoriesSchema.extend({ characterOffset: characterOffsetSchema }),
      execute: ({ characterOffset, ...query }) =>
        page(`list:${JSON.stringify(query)}`, characterOffset, () => memories.list(userId, query)),
    }),
    get_memory: tool({
      description: `读取真实记忆id的当前版本；deleted为true表示已遗忘，不能按旧历史恢复。${paging}`,
      inputSchema: z.strictObject({ id: z.uuid(), characterOffset: characterOffsetSchema }),
      execute: ({ id, characterOffset }) =>
        page(`get:${id}`, characterOffset, () => memories.get(userId, id)),
    }),
    read_memory_revisions: tool({
      description: `按真实记忆id分页查看来源和修订，历史约定不是现行约定或恢复授权。offset是修订行位置。${paging}`,
      inputSchema: z.strictObject({
        id: z.uuid(),
        offset: z.number().int().nonnegative().default(0),
        characterOffset: characterOffsetSchema,
      }),
      execute: ({ id, offset, characterOffset }) =>
        page(`revisions:${id}:${offset}`, characterOffset, () =>
          memories.revisions(userId, id, offset),
        ),
    }),
  }
}
