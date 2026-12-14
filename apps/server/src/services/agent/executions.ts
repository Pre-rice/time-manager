import { randomUUID } from 'node:crypto'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import {
  AGENT_RUNNER_TEMPORARY_IMPORT_VERSION,
  agentExecutionClaimSchema,
  agentExecutionSchema,
  agentRunnerControlSchema,
  agentExecutionReceiptsSchema,
  type AgentDeviceCapabilities,
  type CreateAgentExecution,
  type AgentExecutionResult,
  type agentExecutionProgressSchema,
  type agentExecutionOutputInputSchema,
} from '@tm/shared/contracts'
import type { z } from 'zod'
import { agentExecutions, agentExecutionReceipts, agentExecutionOutput } from '../../db/schema.js'
import {
  NotFoundError,
  StateConflictError,
  UnauthorizedError,
  ValidationError,
} from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { deviceCredentialGuard, executionTransaction, type AgentDeviceIdentity } from './devices.js'
import { MaterialFileStore, materialStorageRoot } from './materialFiles.js'

export const RUNNER_LEASE_SECONDS = 30

/** w 为事项别名；只保存版本指纹，不向设备传递记忆原文。 */
const memoryFingerprint = sql`md5(jsonb_build_array(w.scopes, coalesce((
  select jsonb_agg(jsonb_build_array(m.id,m.version,m.deleted) order by m.id)
  from agent_memories m where m.user_id = w.user_id and (
    m.scope = '{"kind":"account","key":""}'::jsonb
    or m.scope = jsonb_build_object('kind','work','key',w.id::text)
    or w.scopes @> jsonb_build_array(m.scope)
  )), '[]'::jsonb))::text)`

export const currentExecutionRequirements = sql`(exists(select 1 from agent_work_items w
  where w.id = e.work_item_id and w.user_id = e.user_id and w.revision = e.work_revision
    and ${memoryFingerprint} = e.memory_fingerprint)
  and not exists(select 1 from agent_tasks t join agent_automation_runs ar on ar.id = t.id and ar.user_id = t.user_id
    join agent_automation_rules rule on rule.id = ar.rule_id and rule.user_id = ar.user_id
    where t.work_item_id = e.work_item_id and t.work_revision = e.work_revision and t.user_id = e.user_id
      and (rule.revoked_at is not null or ar.status not in ('starting','running')
        or ((ar.source is not null or rule.definition->'source' is not null) and (ar.input_snapshot is null
          or ar.input_snapshot->>'version' is distinct from ar.latest_snapshot->>'version'
          or ar.latest_snapshot->>'completed' is distinct from 'false'
          or ar.latest_snapshot->>'lockedForUser' is distinct from 'false')))))`
const reviewFile = sql`e.spec->'operation'->>'type' = 'open_review_file'`
const currentRequirements = sql`(case when ${reviewFile} then
  e.status <> 'queued' or e.created_at > now() - interval '30 seconds'
  else ${currentExecutionRequirements} end)`

const matchesToolPolicy = (capabilities: SQL) => sql`(e.spec->>'kind' <> 'local_tool' or (
  ${capabilities}->'tools'->>'executor' = 'windows-job'
  and ${capabilities}->'tools'->>'fileAccess' = e.spec->'policy'->>'fileAccess'
  and ${capabilities}->'tools'->>'approval' = e.spec->'policy'->>'approval'
  and (e.spec->'operation'->>'type' <> 'open_review_file'
    or ${capabilities}->>'opensReviewFiles' = 'true')
  and (e.spec->'operation'->>'temporary' is distinct from 'true'
    or ${capabilities}->>'runnerVersion' = ${AGENT_RUNNER_TEMPORARY_IMPORT_VERSION})))`

const matchesCapabilities = (capabilities: SQL) => sql`(
  (e.spec->'workspace'->>'id' is null or exists(select 1 from jsonb_array_elements(${capabilities}->'workspaces') workspace
    where workspace->>'id' = e.spec->'workspace'->>'id' and workspace->>'path' = e.spec->'workspace'->>'path'
      and workspace->>'available' = 'true'))
  and not exists(select 1 from jsonb_array_elements(e.spec->'requiredPrograms') requirement
    where not exists(select 1 from jsonb_array_elements(${capabilities}->'programs') program
      where program->>'name' = requirement->>'name'
        and (requirement->>'version' is null or program->>'version' = requirement->>'version')))
  and ${matchesToolPolicy(capabilities)}
)`
const capabilitiesMatch = matchesCapabilities(sql`d.capabilities`)

/** 传输与工具执行沿用同一份有效授权，不能借文件接口绕过停止或目录／权限变化。 */
export const activeExecutionGuard = (
  identity: AgentDeviceIdentity,
  id: string,
  attemptId: string,
) => sql`
  e.id = ${id}::uuid and e.attempt_id = ${attemptId}::uuid
  and e.device_id = d.id and e.user_id = d.user_id and ${deviceCredentialGuard(identity)}
  and e.status = 'running' and e.stop_requested_at is null and e.lease_expires_at > now()
  and ${currentRequirements} and ${capabilitiesMatch}`

export class AgentExecutionsService {
  constructor(private readonly deps: AppDeps) {}

  private settle(userId: string) {
    return sql`update agent_executions e set
      status = case
        when not ${currentRequirements} or exists(select 1 from agent_devices d where d.id = e.device_id and d.revoked_at is not null)
          then case when e.status = 'queued' then 'invalidated' else 'stop_requested' end
        else 'unknown' end,
      stop_requested_at = case when not ${currentRequirements} then coalesce(e.stop_requested_at,now()) else e.stop_requested_at end,
      ended_at = case when ${reviewFile} and e.status = 'queued' then now() else e.ended_at end,
      reason = case when ${reviewFile} and e.status = 'queued' then '设备未及时打开文件，请确认设备空闲后重试'
        when not ${currentRequirements} then '工作要求或适用约定已变化'
        when exists(select 1 from agent_devices d where d.id = e.device_id and d.revoked_at is not null) then '设备绑定已撤销'
        else '设备租约过期，结果未知；不会自动重跑' end
      where e.user_id = ${userId}::uuid and e.ended_at is null and (
        (e.status in ('queued','running','unknown') and (not ${currentRequirements}
          or exists(select 1 from agent_devices d where d.id = e.device_id and d.revoked_at is not null)))
        or (e.status = 'running' and e.lease_expires_at <= now()))`
  }

  private public(row: unknown) {
    return agentExecutionSchema.parse(row)
  }

  private waiting(userId: string) {
    const reason = sql`case
      when d.last_seen_at is null or d.last_seen_at < now() - ${RUNNER_LEASE_SECONDS} * interval '1 second' then '等待指定设备上线'
      when ${matchesToolPolicy(sql`d.capabilities`)} is not true then '设备当前权限与本步骤授权不符，请停止后按新权限重新发送'
      when not ${capabilitiesMatch} then '等待指定程序版本或工作区可达；执行位置未更换'
      when exists(select 1 from agent_executions busy where busy.device_id = d.id
        and busy.status in ('running','stop_requested','unknown') and busy.ended_at is null) then '等待指定设备确认前一步结束'
      else null end`
    return sql`update agent_executions e set reason = ${reason} from agent_devices d
      where e.user_id = ${userId}::uuid and e.device_id = d.id and d.user_id = e.user_id
        and e.status = 'queued' and e.reason is distinct from ${reason}`
  }

  async create(userId: string, input: CreateAgentExecution, taskGuard?: SQL) {
    const approvalGuard =
      input.spec.kind === 'local_tool' && input.spec.approval
        ? sql`exists(select 1 from agent_tasks t, jsonb_array_elements(t.model_state->'pending') p
          where t.user_id = ${userId}::uuid and t.work_item_id = w.id and t.work_revision = w.revision
          and t.status = 'running' and t.stop_requested_at is null and not t.superseded
          and p->>'id' = ${input.id} and p->'permission'->>'status' = 'allowed'
          and p->'spec' = ${JSON.stringify(input.spec)}::jsonb)`
        : sql`true`
    const results = await executionTransaction(this.deps, userId, [
      sql`
      insert into agent_executions(id,user_id,work_item_id,work_revision,memory_fingerprint,device_id,tool_call_id,spec)
      select ${input.id}::uuid,${userId}::uuid,w.id,w.revision,${memoryFingerprint},d.id,${input.toolCallId},${JSON.stringify(input.spec)}::jsonb
      from agent_work_items w join agent_devices d on d.id = ${input.deviceId}::uuid
        and d.user_id = w.user_id and d.revoked_at is null
      where w.id = ${input.workItemId}::uuid and w.user_id = ${userId}::uuid and w.revision = ${input.workRevision}
        and ${taskGuard ?? sql`true`}
        and ${approvalGuard}
      on conflict do nothing
    `,
      sql`select e.work_item_id = ${input.workItemId}::uuid and e.work_revision = ${input.workRevision}
        and e.device_id = ${input.deviceId}::uuid and e.tool_call_id = ${input.toolCallId}
        and e.spec = ${JSON.stringify(input.spec)}::jsonb as same
        from agent_executions e where e.id = ${input.id}::uuid and e.user_id = ${userId}::uuid`,
    ])
    const row = results[2]!.rows[0]
    if (!row) throw new StateConflictError('设备、事项修订或工具调用标识不可用于此步骤', {})
    if (row['same'] !== true) throw new StateConflictError('同一执行标识不能更改参数', {})
    return this.get(userId, input.id)
  }

  async get(userId: string, id: string) {
    await executionTransaction(this.deps, userId, [this.settle(userId), this.waiting(userId)])
    const [row] = await this.deps.db
      .select()
      .from(agentExecutions)
      .where(and(eq(agentExecutions.id, id), eq(agentExecutions.userId, userId)))
    if (!row) throw new NotFoundError('执行步骤', id)
    return this.public(JSON.parse(JSON.stringify(row)))
  }

  async receipts(userId: string, id: string, offset: number) {
    await this.get(userId, id)
    const rows = await this.deps.db
      .select()
      .from(agentExecutionReceipts)
      .where(
        and(eq(agentExecutionReceipts.userId, userId), eq(agentExecutionReceipts.executionId, id)),
      )
      .orderBy(agentExecutionReceipts.createdAt, agentExecutionReceipts.id)
      .offset(offset)
      .limit(21)
    return agentExecutionReceiptsSchema.parse({
      receipts: JSON.parse(JSON.stringify(rows.slice(0, 20))),
      nextOffset: rows.length > 20 ? offset + 20 : null,
    })
  }

  async stop(userId: string, id: string) {
    await executionTransaction(this.deps, userId, [
      sql`
      update agent_executions set
        status = case when status = 'queued' then 'stopped' else 'stop_requested' end,
        stop_requested_at = coalesce(stop_requested_at,now()), reason = '用户请求停止',
        ended_at = case when status = 'queued' then now() else ended_at end
      where id = ${id}::uuid and user_id = ${userId}::uuid and ended_at is null
        and status in ('queued','running','stop_requested','unknown') returning id
    `,
    ])
    return this.get(userId, id)
  }

  async heartbeat(identity: AgentDeviceIdentity, capabilities: AgentDeviceCapabilities) {
    const results = await executionTransaction(this.deps, identity.userId, [
      this.settle(identity.userId),
      sql`
      update agent_devices d set last_seen_at = now(), capabilities = ${JSON.stringify(capabilities)}::jsonb
      where ${deviceCredentialGuard(identity)} returning id
    `,
    ])
    if (!results[2]!.rows[0]) throw new UnauthorizedError('设备凭据已撤销')
    return { received: true as const }
  }

  async claim(identity: AgentDeviceIdentity, temporaryExecutions?: string[]) {
    const results = await executionTransaction(this.deps, identity.userId, [
      this.settle(identity.userId),
      sql`
      with eligible as (
        select e.id from agent_executions e join agent_devices d on d.id = e.device_id
        where ${deviceCredentialGuard(identity)} and e.user_id = d.user_id and e.status = 'queued'
          and ${currentRequirements} and ${capabilitiesMatch}
          and not exists(select 1 from agent_executions busy where busy.device_id = d.id
            and busy.status in ('running','stop_requested','unknown') and busy.ended_at is null)
        order by e.created_at,e.id limit 1 for update of e
      ) update agent_executions e set status = 'running', reason = null, attempt_id = ${randomUUID()}::uuid,
        lease_expires_at = now() + ${RUNNER_LEASE_SECONDS} * interval '1 second'
      where e.id in (select id from eligible) returning e.id
    `,
      sql`select id from agent_devices d where ${deviceCredentialGuard(identity)}`,
      ...(temporaryExecutions?.length
        ? [
            sql`
          select e.id from agent_executions e join agent_devices d on d.id = e.device_id
          where e.id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(temporaryExecutions)}::jsonb))
            and ${deviceCredentialGuard(identity)} and e.user_id = d.user_id
            and e.status in ('succeeded','failed') and e.ended_at is not null
            and (e.spec->'operation'->>'type' = 'run_command'
              or (e.spec->'operation'->>'type' = 'import_artifact'
                and e.spec->'operation'->>'temporary' = 'true'))
            and ${currentRequirements} and ${capabilitiesMatch}
            and exists(select 1 from agent_tasks t where t.user_id = e.user_id
              and t.work_item_id = e.work_item_id and t.work_revision = e.work_revision
              and t.status = 'running' and not t.superseded and t.stop_requested_at is null
              and (t.run_expires_at is null or t.run_expires_at > now()))
        `,
          ]
        : []),
    ])
    if (!results[3]!.rows[0]) throw new UnauthorizedError('设备凭据已撤销')
    const id = results[2]!.rows[0]?.['id'] as string | undefined
    return {
      claim: id ? await this.claimView(identity, id) : null,
      ...(temporaryExecutions === undefined
        ? {}
        : { retainTemporaryExecutions: results[4]?.rows.map((row) => row['id'] as string) ?? [] }),
    }
  }

  private async claimView(identity: AgentDeviceIdentity, id: string) {
    const [row] = await this.deps.db
      .select()
      .from(agentExecutions)
      .where(
        and(
          eq(agentExecutions.id, id),
          eq(agentExecutions.userId, identity.userId),
          eq(agentExecutions.deviceId, identity.id),
        ),
      )
    if (!row) throw new NotFoundError('设备步骤', id)
    return agentExecutionClaimSchema.parse({
      execution: this.public(JSON.parse(JSON.stringify(row))),
      attemptId: row.attemptId,
      leaseExpiresAt: row.leaseExpiresAt?.toISOString(),
    })
  }

  async active(identity: AgentDeviceIdentity) {
    await executionTransaction(this.deps, identity.userId, [this.settle(identity.userId)])
    const [row] = await this.deps.db
      .select()
      .from(agentExecutions)
      .where(
        and(
          eq(agentExecutions.userId, identity.userId),
          eq(agentExecutions.deviceId, identity.id),
          sql`${agentExecutions.attemptId} is not null and ${agentExecutions.endedAt} is null`,
        ),
      )
      .limit(1)
    return { claim: row ? await this.claimView(identity, row.id) : null }
  }

  async renew(identity: AgentDeviceIdentity, id: string, attemptId: string) {
    const results = await executionTransaction(this.deps, identity.userId, [
      this.settle(identity.userId),
      sql`
      with renewed as (
        update agent_executions e set lease_expires_at = now() + ${RUNNER_LEASE_SECONDS} * interval '1 second'
        from agent_devices d where e.id = ${id}::uuid and e.attempt_id = ${attemptId}::uuid
          and e.device_id = d.id and e.user_id = d.user_id and ${deviceCredentialGuard(identity)}
          and e.status = 'running' and e.stop_requested_at is null and e.lease_expires_at > now()
          and ${currentRequirements} returning e.device_id, e.lease_expires_at
      )
      update agent_devices d set last_seen_at = now()
      from renewed where d.id = renewed.device_id returning renewed.lease_expires_at
    `,
      sql`select e.status,e.lease_expires_at from agent_executions e join agent_devices d on d.id = e.device_id
      where e.id = ${id}::uuid and e.attempt_id = ${attemptId}::uuid and e.user_id = d.user_id
        and ${deviceCredentialGuard(identity)}`,
    ])
    const renewed = results[2]!.rows[0]
    const row = results[3]!.rows[0]
    if (!row) throw new NotFoundError('设备步骤', id)
    return agentRunnerControlSchema.parse({
      control: renewed
        ? 'continue'
        : row['status'] === 'stop_requested' || row['status'] === 'stopped'
          ? 'stop'
          : 'unknown',
      leaseExpiresAt: renewed
        ? new Date(renewed['lease_expires_at'] as string).toISOString()
        : null,
    })
  }

  async checkpoint(
    identity: AgentDeviceIdentity,
    id: string,
    input: z.infer<typeof agentExecutionProgressSchema>,
  ) {
    const results = await executionTransaction(this.deps, identity.userId, [
      this.settle(identity.userId),
      sql`
      update agent_executions e set sequence = ${input.sequence}, checkpoint = ${JSON.stringify(input.checkpoint)}::jsonb
      from agent_devices d where e.id = ${id}::uuid and e.attempt_id = ${input.attemptId}::uuid
        and e.device_id = d.id and e.user_id = d.user_id and ${deviceCredentialGuard(identity)}
        and e.status = 'running' and e.stop_requested_at is null and e.lease_expires_at > now() and ${currentRequirements}
        and (e.sequence < ${input.sequence} or (e.sequence = ${input.sequence} and e.checkpoint = ${JSON.stringify(input.checkpoint)}::jsonb))
      returning e.id
    `,
    ])
    if (!results[2]!.rows[0])
      throw new StateConflictError('检查点过期、序号倒退或执行资格已撤销', {})
    return { received: true as const }
  }

  async result(identity: AgentDeviceIdentity, id: string, input: AgentExecutionResult) {
    const payload = JSON.stringify(input)
    const reportMatches = matchesCapabilities(sql`${JSON.stringify(input.report)}::jsonb`)
    const results = await executionTransaction(this.deps, identity.userId, [
      this.settle(identity.userId),
      sql`
      with receipt as (
      insert into agent_execution_receipts(id,user_id,execution_id,payload,accepted)
      select ${input.receiptId}::uuid,e.user_id,e.id,${payload}::jsonb,
        e.status = 'running' and e.stop_requested_at is null and e.lease_expires_at > now()
          and ${currentRequirements} and ${input.outcome} in ('succeeded','failed')
          and (${input.outcome} <> 'succeeded' or ${reportMatches})
          and (e.spec->>'kind' <> 'local_tool' or (${input.processesEnded}
            and ${input.toolResult?.type ?? null} = e.spec->'operation'->>'type'))
          and (${input.outcome} <> 'succeeded' or e.spec->'operation'->>'type' not in ('publish_file','read_image')
            or e.spec->'operation'->>'type' is null
            or exists(select 1 from agent_artifacts a where a.execution_id = e.id and a.user_id = e.user_id
              and a.run_token = e.attempt_id and a.sha256 = ${JSON.stringify(input.toolResult?.value ?? null)}::jsonb->>'sha256'
              and a.size = (${JSON.stringify(input.toolResult?.value ?? null)}::jsonb->>'size')::bigint
              and a.state in ('pending','saved')))
      from agent_executions e join agent_devices d on d.id = e.device_id and d.user_id = e.user_id
      where e.id = ${id}::uuid and e.attempt_id = ${input.attemptId}::uuid
        and ${deviceCredentialGuard(identity)}
      on conflict do nothing returning *
      )
      update agent_executions e set
        status = case when r.accepted then ${input.outcome}
          when ${input.outcome} = 'unknown' and e.status in ('running','stop_requested') then 'unknown'
          when e.status = 'stop_requested' and ${input.processesEnded} then 'stopped'
          when e.status = 'running' then 'unknown' else e.status end,
        result = case when r.accepted then r.payload else e.result end,
        ended_at = case when ${input.processesEnded} then now() else e.ended_at end,
        reason = case when r.accepted then null
          when ${input.outcome} = 'unknown' and e.status in ('running','unknown','stop_requested')
            then coalesce(e.reason, '设备报告结果未知，未接受为正式结果') || '；原始诊断：' || ${input.message}
          when e.status = 'running' then '设备报告结果未知或不满足固定要求，未接受为正式结果'
          else e.reason end
      from receipt r,agent_devices d where e.id = ${id}::uuid and e.device_id = d.id
        and e.user_id = d.user_id and ${deviceCredentialGuard(identity)} and e.ended_at is null
        and r.id = ${input.receiptId}::uuid and r.execution_id = e.id and r.user_id = e.user_id
        and r.payload = ${payload}::jsonb
    `,
      sql`select r.accepted, r.payload = ${payload}::jsonb as same from agent_execution_receipts r
      join agent_devices d on d.id = ${identity.id}::uuid and r.user_id = d.user_id
      where r.id = ${input.receiptId}::uuid and r.execution_id = ${id}::uuid and ${deviceCredentialGuard(identity)}`,
      sql`update agent_artifacts a set state = 'saved',error = null
        from agent_executions e,agent_execution_receipts r where a.execution_id = e.id and a.user_id = e.user_id
          and e.id = ${id}::uuid and e.user_id = ${identity.userId}::uuid and e.device_id = ${identity.id}::uuid
          and a.run_token = ${input.attemptId}::uuid and a.state = 'pending'
          and e.status = 'succeeded' and r.execution_id = e.id and r.user_id = e.user_id
          and r.id = ${input.receiptId}::uuid and r.accepted and e.result = r.payload`,
      sql`update agent_artifacts a set state = 'failed',error = '执行结束时交付资格无效，文件未发布'
        from agent_executions e,agent_execution_receipts r where a.execution_id = e.id and a.user_id = e.user_id
          and e.id = ${id}::uuid and e.user_id = ${identity.userId}::uuid and e.device_id = ${identity.id}::uuid
          and a.run_token = ${input.attemptId}::uuid and a.state in ('pending','failed')
          and e.status in ('failed','stopped','unknown','invalidated')
          and r.id = ${input.receiptId}::uuid and r.execution_id = e.id and r.user_id = e.user_id
          and r.payload = ${payload}::jsonb returning a.storage_id`,
    ])
    const row = results[3]!.rows[0]
    if (!row || row['same'] !== true)
      throw new StateConflictError('回执标识、尝试或设备资格不匹配', {})
    const store = new MaterialFileStore(materialStorageRoot(this.deps.env.AGENT_STORAGE_ROOT))
    for (const artifact of results[5]!.rows)
      if (typeof artifact['storage_id'] === 'string')
        await store.remove(identity.userId, artifact['storage_id'])
    return { received: true as const, accepted: row['accepted'] as boolean }
  }

  async appendOutput(
    identity: AgentDeviceIdentity,
    id: string,
    input: z.infer<typeof agentExecutionOutputInputSchema>,
  ) {
    const bytes = Buffer.from(input.data, 'base64')
    if (!bytes.length || bytes.length > 32_768 || bytes.toString('base64') !== input.data)
      throw new StateConflictError('日志块必须是完整且不超过32KiB的原始字节', {})
    const results = await executionTransaction(this.deps, identity.userId, [
      sql`
      insert into agent_execution_output(user_id,execution_id,stream,"offset",data,byte_length)
      select e.user_id,e.id,${input.stream},${input.offset},${input.data},${bytes.length}
      from agent_executions e join agent_devices d on d.id = e.device_id and d.user_id = e.user_id
      where e.id = ${id}::uuid and e.attempt_id = ${input.attemptId}::uuid and ${deviceCredentialGuard(identity)}
        and not exists(select 1 from agent_execution_receipts r where r.execution_id = e.id
          and r.user_id = e.user_id and r.payload->>'attemptId' = ${input.attemptId}
          and r.payload->'logBytes' ? ${input.stream}
          and (r.payload->'logBytes'->>${input.stream})::bigint < ${input.offset + bytes.length})
        and ${input.offset} = coalesce((select max(o."offset"+o.byte_length) from agent_execution_output o
          where o.execution_id = e.id and o.user_id = e.user_id and o.stream = ${input.stream}),0)
      on conflict do nothing
    `,
      sql`select o.data = ${input.data} as same from agent_execution_output o
      join agent_executions e on e.id = o.execution_id and e.user_id = o.user_id
      join agent_devices d on d.id = e.device_id and d.user_id = e.user_id
      where e.id = ${id}::uuid and e.attempt_id = ${input.attemptId}::uuid and ${deviceCredentialGuard(identity)}
        and o.stream = ${input.stream} and o."offset" = ${input.offset}`,
    ])
    if (results[2]!.rows[0]?.['same'] !== true)
      throw new StateConflictError('日志游标、字节或执行资格不匹配', {})
    return { received: true as const }
  }

  async textOutput(
    userId: string,
    id: string,
    stream: 'stdout' | 'stderr',
    offset: number,
    length = 12_000,
  ) {
    const result = await this.output(userId, id, stream, offset, length)
    const bytes = Buffer.from(result.data, 'base64')
    let end = bytes.length
    // 不完整的 UTF-8 尾字节留给下一页，绝不以替换字符掩盖原日志编码。
    if (!result.complete) {
      let start = end - 1
      while (start >= 0 && (bytes[start]! & 0xc0) === 0x80) start--
      if (start >= 0) {
        const lead = bytes[start]!
        const size = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
        if (end - start < size) end = start
      }
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
    } catch {
      throw new ValidationError(
        '日志包含非UTF-8字节，原始日志仍按字节保存；请使用实际程序按编码转换',
        { id, stream, offset },
      )
    }
    return {
      executionId: id,
      stream,
      offset,
      text,
      nextOffset: offset + end,
      complete: result.complete,
    }
  }

  async output(
    userId: string,
    id: string,
    stream: 'stdout' | 'stderr',
    offset: number,
    length = 12_000,
  ) {
    const execution = await this.get(userId, id)
    const chunks = await this.deps.db
      .select()
      .from(agentExecutionOutput)
      .where(
        and(
          eq(agentExecutionOutput.userId, userId),
          eq(agentExecutionOutput.executionId, id),
          eq(agentExecutionOutput.stream, stream),
          sql`${agentExecutionOutput.offset}+${agentExecutionOutput.byteLength} > ${offset}`,
        ),
      )
      .orderBy(agentExecutionOutput.offset)
      // 每块最少1字节，至少读4块才能让拆开的UTF-8字符继续前进。
      .limit(4)
    const parts = chunks.map((chunk) =>
      Buffer.from(chunk.data, 'base64').subarray(Math.max(0, offset - chunk.offset)),
    )
    const bytes = Buffer.concat(parts).subarray(0, length)
    const nextOffset = offset + bytes.length
    const [tail] = await this.deps.db
      .select({
        end: sql<number>`coalesce(max(${agentExecutionOutput.offset}+${agentExecutionOutput.byteLength}),0)`,
      })
      .from(agentExecutionOutput)
      .where(
        and(
          eq(agentExecutionOutput.userId, userId),
          eq(agentExecutionOutput.executionId, id),
          eq(agentExecutionOutput.stream, stream),
        ),
      )
    if (offset > Number(tail!.end)) throw new StateConflictError('日志游标超过已保存字节数', {})
    const [receipt] = await this.deps.db
      .select({ payload: agentExecutionReceipts.payload })
      .from(agentExecutionReceipts)
      .where(
        and(
          eq(agentExecutionReceipts.userId, userId),
          eq(agentExecutionReceipts.executionId, id),
          sql`${agentExecutionReceipts.payload}->>'processesEnded' = 'true' and ${agentExecutionReceipts.payload}->'logBytes' is not null`,
        ),
      )
      .orderBy(sql`${agentExecutionReceipts.createdAt} desc`)
      .limit(1)
    const total =
      receipt?.payload.logBytes?.[stream] ??
      (execution.spec.kind === 'inspect_environment' ? 0 : null)
    return {
      stream,
      offset,
      data: bytes.toString('base64'),
      nextOffset,
      complete:
        execution.endedAt !== null &&
        total !== null &&
        Number(tail!.end) === total &&
        nextOffset >= total,
    }
  }
}
