import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AgentAssignmentSource, AgentMemoryScope } from '@tm/shared/contracts'
import type { AgentToolTarget, AppDeps } from '../../types.js'

const renderReceipt = z.object({
  method: z.literal('markdown-to-pdf'),
  version: z.literal(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().positive(),
  pages: z.number().int().positive(),
})
// 延续原查询的读取预算，按原始字节计数。
const receiptLogBytes = 3072

/** 只从本课程同一设备与工作区的固定交付中提取方法，不重放历史命令。 */
export function coursePdfExperience(
  deps: AppDeps,
  userId: string,
  source: AgentAssignmentSource,
  target: AgentToolTarget | null,
) {
  return verifiedPdfExperience(
    deps,
    userId,
    target,
    sql`
    exists (select 1 from agent_materials m where m.user_id = e.user_id and m.task_id = t.id
      and m.deleted_at is null and m.detail->>'courseId' = ${source.courseId}
      and m.detail->>'assignmentId' <> ${source.assignmentId} and m.created_at <= e.created_at
      and not exists (select 1 from agent_materials other where other.user_id = m.user_id
        and other.task_id = m.task_id and other.deleted_at is null
        and (other.detail->>'courseId', other.detail->>'assignmentId')
          is distinct from (m.detail->>'courseId', m.detail->>'assignmentId')))
  `,
  )
}

/** 只复用唯一且明确的本机课程或项目范围，不用校内标识或名称相似度推断。 */
export async function workspacePdfExperience(
  deps: AppDeps,
  userId: string,
  work: { id: string; scopes: AgentMemoryScope[] },
  target: AgentToolTarget | null,
) {
  const scopes = work.scopes.filter(({ kind }) => kind === 'course' || kind === 'project')
  if (scopes.length !== 1) return null
  const [scope] = scopes
  return verifiedPdfExperience(
    deps,
    userId,
    target,
    sql`
    e.work_item_id <> ${work.id}::uuid and not t.superseded
    and not exists (select 1 from agent_materials m where m.user_id = e.user_id and m.task_id = t.id)
    and not exists (select 1 from agent_school_work_items s
      where s.user_id = e.user_id and s.work_item_id in (e.work_item_id, ${work.id}::uuid))
    and exists (select 1 from agent_work_items w
      where w.id = e.work_item_id and w.user_id = e.user_id and w.revision = e.work_revision
      and w.scopes @> ${JSON.stringify([scope])}::jsonb
      and (select count(*) from jsonb_array_elements(w.scopes) s
        where s->>'kind' in ('course', 'project')) = 1)
  `,
  )
}

async function verifiedPdfExperience(
  deps: AppDeps,
  userId: string,
  target: AgentToolTarget | null,
  matches: ReturnType<typeof sql>,
) {
  if (!target) return null
  const result = await deps.db.execute<{
    id: string
    verifiedAt: string
    sha256: string
    size: number
    log: string
  }>(sql`
    with published as materialized (
      select a.id, a.created_at, a.sha256, a.size, e.work_item_id, e.work_revision, e.created_at as queued_at
      from agent_executions e join agent_artifacts a
        on a.user_id = e.user_id and a.execution_id = e.id and a.run_token = e.attempt_id
      join agent_tasks t on t.user_id = e.user_id and t.work_item_id = e.work_item_id
        and t.work_revision = e.work_revision and t.status in ('verified', 'needs_input')
      where e.user_id = ${userId}::uuid and e.device_id = ${target.deviceId}::uuid
        and e.spec->'workspace'->>'id' = ${target.workspaceId}
        and e.spec->'workspace'->>'path' = ${target.workspace.path}
        and e.status = 'succeeded' and e.spec->'operation'->>'type' = 'publish_file'
        and a.state = 'saved' and a.content_type = 'application/pdf'
        and (${matches})
      order by a.created_at desc, a.id desc limit 12
    )
    select p.id, to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "verifiedAt",
      p.sha256, p.size, proof.log
    from published p cross join lateral (
      select e.id, e.user_id
      from agent_executions e
      where e.user_id = ${userId}::uuid and e.device_id = ${target.deviceId}::uuid
        and e.work_item_id = p.work_item_id and e.work_revision = p.work_revision
        and e.ended_at <= p.queued_at and e.status = 'succeeded'
        and e.spec->'workspace'->>'id' = ${target.workspaceId}
        and e.spec->'workspace'->>'path' = ${target.workspace.path}
        and e.spec->'operation'->>'type' = 'run_command'
        and e.spec->'operation'->>'command' like '%markdown-to-pdf%render.mjs%'
        and e.result->'toolResult'->'value'->>'exitCode' = '0'
        and exists (select 1 from agent_execution_output o
          where o.user_id = e.user_id and o.execution_id = e.id and o.stream = 'stdout' and o."offset" = 0)
      order by e.ended_at desc, e.id desc limit 4
    ) cmd cross join lateral (
      select encode(string_agg(
        substring(decode(o.data, 'base64') from 1 for (${receiptLogBytes} - o."offset")::int),
        ''::bytea order by o."offset"
      ), 'base64') as log
      from agent_execution_output o
      where o.user_id = cmd.user_id and o.execution_id = cmd.id
        and o.stream = 'stdout' and o."offset" < ${receiptLogBytes}
    ) proof order by p.created_at desc, p.id desc
  `)
  for (const { id, verifiedAt, sha256, size, log } of result.rows) {
    // 日志来自本机命令，只提取固定结构并与已发布字节核对，不把日志文本送入模型。
    for (const line of Buffer.from(log, 'base64').toString('utf8').split(/\r?\n/)) {
      if (!line.startsWith('{')) continue
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        continue
      }
      const receipt = renderReceipt.safeParse(value).data
      if (receipt?.sha256 === sha256 && receipt.bytes === size)
        return {
          skill: receipt.method,
          receiptVersion: receipt.version,
          artifactId: id,
          verifiedAt,
        }
    }
  }
  return null
}
