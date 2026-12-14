import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import type { CreateAgentAutomation, AgentAutomationDraft } from '@tm/shared/contracts'
import { ELEARNING_TARGET } from '@tm/shared/elearning/fetch'
import {
  agentAutomationRules,
  agentAutomationRuns,
  agentTasks,
  agentExecutions,
} from '../../db/schema.js'
import { NotFoundError, StateConflictError } from '../../lib/errors.js'
import { runBatch } from '../../lib/background.js'
import type { AppDeps } from '../../types.js'
import { executionTransaction } from './devices.js'
import { resolveToolTarget } from './localTools.js'
import { AgentWorksService } from './works.js'
import { AgentTasksService } from './tasks.js'
import { automationRule, getAutomation, listAutomations } from './automationQueries.js'
import { AgentAutomationSources } from './automationSources.js'
import { taskRequirementsGuard } from './dispatch.js'
import { memoryContextGuard } from './context.js'
import { AutomaticStartConflict, automaticInstruction } from './automationPolicy.js'
import { AgentCourseAutomations, validateAutomationRevision } from './courseAutomations.js'
import { AgentSchoolSubmissions } from './schoolSubmissions.js'

type Rule = typeof agentAutomationRules.$inferSelect
type Run = typeof agentAutomationRuns.$inferSelect
const openStatuses = ['waiting', 'starting', 'running', 'stop_requested'] as const
const targetKey = (definition: CreateAgentAutomation['definition']) =>
  definition.source
    ? `elearning:${definition.source.courseId}:${definition.source.assignmentId}`
    : `at:${new Date(definition.startAt).toISOString()}`

/** 规则不执行命令；它只在资格满足时以固定标识唤起同一个Agent。 */
export class AgentAutomationsService {
  constructor(private readonly deps: AppDeps) {}

  private rule(userId: string, id: string) {
    return automationRule(this.deps, userId, id)
  }

  get(userId: string, id: string) {
    return getAutomation(this.deps, userId, id)
  }

  list(userId: string, offset = 0) {
    return listAutomations(this.deps, userId, offset)
  }

  private async ensureRun(rule: Rule) {
    if (rule.definition.courseSource) {
      await new AgentCourseAutomations(this.deps).initialize(rule.userId, rule.id)
      return
    }
    await this.deps.db
      .insert(agentAutomationRuns)
      .values({
        id: randomUUID(),
        userId: rule.userId,
        ruleId: rule.id,
        targetKey: targetKey(rule.definition),
        status: rule.revokedAt ? 'revoked' : 'waiting',
        reason: rule.revokedAt ? '规则已撤销' : '等待触发时间',
      })
      .onConflictDoNothing()
  }

  async create(
    userId: string,
    input: CreateAgentAutomation,
    approval?: { taskId: string; draft: AgentAutomationDraft },
  ) {
    const [existing] = await this.deps.db
      .select()
      .from(agentAutomationRules)
      .where(and(eq(agentAutomationRules.userId, userId), eq(agentAutomationRules.id, input.id)))
    if (existing) {
      if (
        !isDeepStrictEqual(existing.definition, input.definition) ||
        existing.previousId !== (input.previousId ?? null) ||
        (input.conversationId && existing.conversationId !== input.conversationId)
      )
        throw new StateConflictError('同一规则请求标识不能更改授权或参数', {})
      await this.ensureRun(existing)
      return this.get(userId, existing.id)
    }
    const previous = input.previousId ? await this.rule(userId, input.previousId) : null
    if (previous) validateAutomationRevision(previous.definition, input.definition)
    await new AgentCourseAutomations(this.deps).validate(userId, input.definition)
    const works = new AgentWorksService(this.deps)
    const conversation = await (input.conversationId
      ? works.conversation(userId, input.conversationId)
      : previous
        ? works.conversation(userId, previous.conversationId)
        : works.main(userId))
    const target = await resolveToolTarget(
      this.deps,
      userId,
      input.definition.executionTarget,
      approval?.draft.target,
    )
    if (!target) throw new StateConflictError('自动任务必须明确绑定设备与工作区', {})
    const familyId = previous?.familyId ?? input.id
    const version = (previous?.version ?? 0) + 1
    const course = input.definition.courseSource
    await executionTransaction(this.deps, userId, [
      sql`
      with eligible as materialized (
        select 1 where not exists(select 1 from agent_automation_rules where id = ${input.id}::uuid)
          and not exists(select 1 from agent_automation_rules where user_id = ${userId}::uuid and family_id = ${familyId}::uuid and version >= ${version})
          and ${
            approval
              ? sql`exists(select 1 from agent_tasks t where t.id = ${approval.taskId}::uuid
            and t.user_id = ${userId}::uuid and t.automation_draft = ${JSON.stringify(approval.draft)}::jsonb
            and t.status in ('needs_input','preview','verified'))
            and ${taskRequirementsGuard(userId, approval.taskId)}
            and ${memoryContextGuard(approval.taskId, userId)}
            and exists(select 1 from agent_devices d where d.id = ${target.deviceId}::uuid
              and d.user_id = ${userId}::uuid and d.revoked_at is null
              and d.capabilities->'tools'->>'fileAccess' = ${target.policy.fileAccess}
              and d.capabilities->'tools'->>'approval' = ${target.policy.approval}
              and exists(select 1 from jsonb_array_elements(d.capabilities->'workspaces') w
                where w->>'id' = ${target.workspaceId} and w->>'path' = ${target.workspace.path}))`
              : sql`true`
          }
      ), revoked as (
        update agent_automation_rules set revoked_at = coalesce(revoked_at,now())
        where user_id = ${userId}::uuid and family_id = ${familyId}::uuid and revoked_at is null and exists(select 1 from eligible)
        returning id
      ) insert into agent_automation_rules(id,user_id,family_id,previous_id,version,conversation_id,definition,target)
        select ${input.id}::uuid,${userId}::uuid,${familyId}::uuid,${previous?.id ?? null}::uuid,${version},${conversation.id}::uuid,
          ${JSON.stringify(input.definition)}::jsonb,${JSON.stringify(target)}::jsonb
        from eligible cross join (select count(*) from revoked) barrier on conflict do nothing
    `,
      sql`
      update agent_automation_runs ar set rule_id = ${input.id}::uuid, checked_at = null,
        reason = '规则已修订，按新授权等待开工'
      where ar.user_id = ${userId}::uuid and ar.family_id = ${familyId}::uuid
        and ar.status = 'waiting' and ar.started_at is null
        and not exists(select 1 from agent_tasks t where t.id = ar.id and t.user_id = ar.user_id)
        and exists(select 1 from agent_automation_rules live where live.id = ${input.id}::uuid
          and live.user_id = ar.user_id and live.revoked_at is null)
        and exists(select 1 from agent_automation_rules old where old.id = ar.rule_id
          and old.user_id = ar.user_id and old.definition->'courseSource'->>'termId' = ${course?.termId ?? null})
        and ar.source->>'courseId' in (select jsonb_array_elements_text(${JSON.stringify(course?.courseIds ?? [])}::jsonb))
        and exists(select 1 from agent_school_inventories inventory where inventory.id = ${course?.inventoryId ?? null}::uuid
          and inventory.user_id = ar.user_id and (not exists(select 1 from jsonb_array_elements(inventory.assignments) item
            where item->>'courseId' = ar.source->>'courseId' and item->>'assignmentId' = ar.source->>'assignmentId')
          or exists(select 1 from jsonb_array_elements(${JSON.stringify(course?.includeExisting ?? [])}::jsonb) item
            where item->>'courseId' = ar.source->>'courseId' and item->>'assignmentId' = ar.source->>'assignmentId')))
    `,
      sql`
      insert into agent_automation_runs(id,user_id,rule_id,target_key,status,reason)
        select ${randomUUID()}::uuid, user_id, id,
          ${targetKey(input.definition)},
          case when revoked_at is null then 'waiting' else 'revoked' end,
          case when revoked_at is null then '等待触发时间' else '规则已撤销' end
        from agent_automation_rules where id = ${input.id}::uuid and user_id = ${userId}::uuid
          and definition->'courseSource' is null
        on conflict do nothing
    `,
    ])
    const created = await this.rule(userId, input.id).catch((cause) => {
      if (cause instanceof NotFoundError)
        throw new StateConflictError(
          approval
            ? '草稿、要求、适用约定或执行状态已变化，未开启旧版本'
            : '规则已被修订，请按最新版本修改',
          {},
        )
      throw cause
    })
    if (
      !isDeepStrictEqual(created.definition, input.definition) ||
      created.previousId !== (input.previousId ?? null) ||
      created.conversationId !== conversation.id
    )
      throw new StateConflictError('规则请求标识已用于其他参数', {})
    await this.ensureRun(created)
    if (previous) await this.stopRevoked(userId, familyId)
    return this.get(userId, created.id)
  }

  async revoke(userId: string, id: string) {
    const rule = await this.rule(userId, id)
    await executionTransaction(this.deps, userId, [
      sql`
      update agent_automation_rules set revoked_at = coalesce(revoked_at,now())
      where user_id = ${userId}::uuid and id = ${id}::uuid
    `,
    ])
    await this.stopRevoked(userId, rule.familyId)
    return this.get(userId, id)
  }

  private async stopRevoked(userId: string, familyId: string) {
    const rows = await this.deps.db
      .select({ run: agentAutomationRuns })
      .from(agentAutomationRuns)
      .innerJoin(agentAutomationRules, eq(agentAutomationRules.id, agentAutomationRuns.ruleId))
      .where(
        and(
          eq(agentAutomationRuns.userId, userId),
          eq(agentAutomationRules.familyId, familyId),
          sql`${agentAutomationRules.revokedAt} is not null`,
          inArray(agentAutomationRuns.status, [...openStatuses]),
        ),
      )
    for (const { run } of rows) await this.advance(run)
    const school = await this.deps.db
      .select({ taskId: agentTasks.id })
      .from(agentTasks)
      .innerJoin(agentAutomationRuns, eq(agentAutomationRuns.id, agentTasks.id))
      .innerJoin(agentAutomationRules, eq(agentAutomationRules.id, agentAutomationRuns.ruleId))
      .where(
        and(
          eq(agentTasks.userId, userId),
          eq(agentAutomationRules.familyId, familyId),
          sql`${agentAutomationRules.revokedAt} is not null`,
        ),
      )
    for (const task of school)
      await new AgentSchoolSubmissions(this.deps).stopTask(userId, task.taskId)
  }

  /** 常驻进程和 cron 共用恢复顺序，某一环节失败仍继续其余环节。 */
  async maintain() {
    const [, , automations] = await runBatch(
      [
        () => new AgentTasksService(this.deps).wakeSchoolTools(),
        () => new AgentSchoolSubmissions(this.deps).recover(),
        () => this.tick(),
      ],
      (check) => check(),
      '多项助手后台检查失败',
    )
    return automations!
  }

  /** 分批轮转；离线规则不占住其他规则的扫描位置。 */
  async tick(filter: { userId?: string; deviceId?: string } = {}) {
    const rows = await this.deps.db
      .select({ run: agentAutomationRuns })
      .from(agentAutomationRuns)
      .innerJoin(agentAutomationRules, eq(agentAutomationRules.id, agentAutomationRuns.ruleId))
      .where(
        and(
          inArray(agentAutomationRuns.status, [...openStatuses]),
          filter.userId ? eq(agentAutomationRuns.userId, filter.userId) : undefined,
          filter.deviceId
            ? sql`${agentAutomationRules.target}->>'deviceId' = ${filter.deviceId}`
            : undefined,
        ),
      )
      .orderBy(
        sql`${agentAutomationRuns.checkedAt} asc nulls first`,
        asc(agentAutomationRuns.createdAt),
      )
      .limit(50)
    await runBatch(rows, ({ run }) => this.advance(run), '多份自动作业处理失败')
    return { checked: rows.length }
  }

  private async update(run: Run, values: Partial<Run>) {
    await this.deps.db
      .update(agentAutomationRuns)
      .set({ ...values, checkedAt: new Date() })
      .where(
        and(
          eq(agentAutomationRuns.id, run.id),
          eq(agentAutomationRuns.userId, run.userId),
          eq(agentAutomationRuns.ruleId, run.ruleId),
          eq(agentAutomationRuns.status, run.status),
        ),
      )
  }

  private async endBeforeStart(
    run: Run,
    notice: { status: 'expired' | 'interrupted'; reason: string; text: string; summary: string },
  ) {
    // 学校回读失败时，同步可能已经确认了更新的状态，等下一轮按新状态判断。
    const sameSnapshot =
      notice.status === 'interrupted'
        ? sql`and ar.latest_snapshot is not distinct from ${run.latestSnapshot ? sql`${JSON.stringify(run.latestSnapshot)}::jsonb` : sql`null::jsonb`}`
        : sql``
    const [, result] = await executionTransaction(this.deps, run.userId, [
      sql`
      with ended as (
        update agent_automation_runs ar set status = ${notice.status}, reason = ${notice.reason},
          ended_at = now(), checked_at = now()
        from agent_automation_rules rule
        where ar.id = ${run.id}::uuid and ar.user_id = ${run.userId}::uuid and ar.rule_id = ${run.ruleId}::uuid and ar.status = ${run.status}
          and rule.id = ar.rule_id and rule.user_id = ar.user_id and rule.revoked_at is null
          and not exists(select 1 from agent_tasks t where t.id = ar.id and t.user_id = ar.user_id)
          ${sameSnapshot}
        returning ar.user_id, rule.conversation_id
      ) insert into agent_tasks(id,user_id,conversation_id,status,mode,messages,summary)
        select ${randomUUID()}::uuid,user_id,conversation_id,'needs_input','preview',
          ${JSON.stringify([{ requestId: run.id, role: 'assistant', text: notice.text }])}::jsonb,
          ${notice.summary}
        from ended returning id
    `,
    ])
    return result!.rows.length > 0
  }

  private budgetPeriod(rule: Rule, now: number) {
    const budget = rule.definition.courseSource?.budget
    if (!budget) return null
    const width = budget.periodHours * 3_600_000,
      start = Date.parse(budget.startsAt)
    const offset = Math.max(0, Math.floor((now - start) / width))
    const date = new Date(start + offset * width)
    if (!Number.isFinite(width) || !Number.isFinite(+date))
      throw new StateConflictError('预算统计周期超出有效日期范围', {})
    return date.toISOString()
  }
  private budgetAvailable(run: Run, rule: Rule, period: string | null): SQL {
    const budget = rule.definition.courseSource?.budget
    if (!budget) return sql`true`
    return sql`(exists(select 1 from agent_automation_runs occupied where occupied.id=${run.id}::uuid
      and occupied.user_id=${run.userId}::uuid and occupied.started_at is not null) or (now() >= ${period}::timestamptz
      and now() < ${period}::timestamptz+${budget.periodHours}*interval '1 hour' and
      (select count(*) from agent_automation_runs used join agent_automation_rules owner
        on owner.id=used.rule_id and owner.user_id=used.user_id
        where used.user_id=${run.userId}::uuid and owner.family_id=${rule.familyId}::uuid
          and used.started_at>=${period}::timestamptz
          and used.started_at<${period}::timestamptz+${budget.periodHours}*interval '1 hour')<${budget.maxStarts}))`
  }

  private readinessReason(run: Run, rule: Rule, period: string | null): SQL {
    return sql`case
      when not exists(select 1 from agent_devices d where d.id = (rule.target->>'deviceId')::uuid and d.user_id = rule.user_id and d.revoked_at is null)
        then '指定设备绑定已撤销，等待修订规则'
      when not exists(select 1 from agent_devices d where d.id = (rule.target->>'deviceId')::uuid and d.user_id = rule.user_id and d.last_seen_at > now() - interval '30 seconds')
        then '等待指定设备上线'
      when not exists(select 1 from agent_devices d cross join lateral jsonb_array_elements(d.capabilities->'workspaces') ws
        where d.id = (rule.target->>'deviceId')::uuid and d.user_id = rule.user_id
          and ws->>'id' = rule.target->'workspace'->>'id' and ws->>'path' = rule.target->'workspace'->>'path' and ws->>'available' = 'true'
          and d.capabilities->'tools'->>'fileAccess' = rule.target->'policy'->>'fileAccess'
          and d.capabilities->'tools'->>'approval' = rule.target->'policy'->>'approval'
          and d.capabilities->'tools'->>'executor' = 'windows-job')
        then '等待工作区可达且权限与原授权一致'
      when exists(select 1 from agent_executions e where e.device_id = (rule.target->>'deviceId')::uuid and e.user_id = rule.user_id
        and e.ended_at is null and e.status in ('running','stop_requested','unknown')) then '等待指定设备确认前一步结束'
      when rule.definition->'courseSource' is not null and not ${this.budgetAvailable(run, rule, period)}
        then '本周期启动额度已用尽，等待下一周期；未调用模型'
      else null end`
  }

  private async advance(run: Run) {
    const rule = await this.rule(run.userId, run.ruleId)
    if (run.source) rule.definition = { ...rule.definition, source: run.source }
    const tasks = new AgentTasksService(this.deps)
    const [stored] = await this.deps.db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, run.userId), eq(agentTasks.id, run.id)))
    if (stored) {
      const task =
        rule.revokedAt && stored.status === 'running'
          ? await tasks.stop(run.userId, run.id)
          : await tasks.get(run.userId, run.id)
      if (rule.revokedAt) {
        const [unconfirmed] = await this.deps.db
          .select({ id: agentExecutions.id })
          .from(agentExecutions)
          .where(
            and(
              eq(agentExecutions.userId, run.userId),
              eq(agentExecutions.workItemId, stored.workItemId!),
              isNull(agentExecutions.endedAt),
              inArray(agentExecutions.status, ['running', 'stop_requested', 'unknown']),
            ),
          )
          .limit(1)
        await this.update(run, {
          status: task.status === 'running' || unconfirmed ? 'stop_requested' : 'revoked',
          reason:
            task.status === 'running' || unconfirmed
              ? '规则已撤销，等待设备确认停止'
              : '规则已撤销；已发生影响保留原记录',
          ...(task.status === 'running' || unconfirmed ? {} : { endedAt: new Date() }),
        })
      } else if (task.status !== 'running' && task.status !== 'verification_pending') {
        await this.update(run, {
          status: ['failed', 'interrupted'].includes(task.status) ? 'interrupted' : 'finished',
          reason: task.error,
          endedAt: new Date(),
        })
      } else await this.update(run, { status: 'running', reason: task.error })
      return
    }
    if (rule.revokedAt) {
      await this.update(run, {
        status: 'revoked',
        reason: '规则已撤销，尚未开始',
        endedAt: new Date(),
      })
      return
    }
    const now = Date.now()
    const budgetPeriod = this.budgetPeriod(rule, now)
    if (rule.definition.startBefore && now >= Date.parse(rule.definition.startBefore)) {
      await this.endBeforeStart(run, {
        status: 'expired',
        reason: '已超过最晚开始时间，未补跑',
        text: `自动任务已超过约定的最晚开始时间，本次未执行。\n\n${rule.definition.instruction}`,
        summary: '自动任务已过期，未执行',
      })
      return
    }
    if (now < Date.parse(rule.definition.startAt)) {
      await this.update(run, { reason: '等待触发时间' })
      return
    }
    let sourceVersion: string | null = null
    const readinessReason = this.readinessReason(run, rule, budgetPeriod)
    if (rule.definition.source) {
      // 只在具备开工条件时请求学校，保留事务内的同一组校验处理并发变化。
      const result = await this.deps.db.execute<{ reason: string | null }>(sql`
        select ${readinessReason} as reason from agent_automation_rules rule
        where rule.id = ${run.ruleId}::uuid and rule.user_id = ${run.userId}::uuid and rule.revoked_at is null
      `)
      const ready = result.rows[0]
      if (!ready) return
      if (ready.reason !== null) {
        await this.update(run, { reason: ready.reason })
        return
      }
      try {
        const snapshot = await new AgentAutomationSources(this.deps).refresh(run.userId, run.id)
        if (!snapshot || snapshot.completed || snapshot.lockedForUser) return
        sourceVersion = snapshot.version
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause)
        const source = rule.definition.source
        const interrupted = await this.endBeforeStart(run, {
          status: 'interrupted',
          reason,
          text: `自动作业开工核验失败，等待你继续。\n\n${reason}\n\n${ELEARNING_TARGET.baseUrl}/courses/${source.courseId}/assignments/${source.assignmentId}`,
          summary: '自动作业开工核验失败，等待用户继续',
        })
        if (interrupted) throw cause
        return
      }
    }
    const [, result] = await executionTransaction(this.deps, run.userId, [
      sql`
      update agent_automation_runs ar set checked_at = now(),
        status = case when ready.ok then 'starting' else ar.status end,
        started_at = case when ready.ok then coalesce(ar.started_at,now()) else ar.started_at end,
        budget_period = case when ready.ok then coalesce(ar.budget_period,${budgetPeriod}::timestamptz) else ar.budget_period end,
        input_snapshot = case when ready.ok then ar.latest_snapshot else ar.input_snapshot end,
        reason = case when ready.ok then null else ready.reason end
      from agent_automation_rules rule cross join lateral (
        select ${readinessReason} as reason
      ) why cross join lateral (select why.reason is null as ok, why.reason) ready
      where ar.id = ${run.id}::uuid and ar.user_id = ${run.userId}::uuid and ar.rule_id = ${run.ruleId}::uuid and ar.status in ('waiting','starting')
        and rule.id = ar.rule_id and rule.user_id = ar.user_id and rule.revoked_at is null
        and not exists(select 1 from agent_tasks t where t.id = ar.id and t.user_id = ar.user_id)
        and (rule.definition->>'startAt')::timestamptz <= now()
        and (rule.definition->>'startBefore' is null or (rule.definition->>'startBefore')::timestamptz > now())
        and ((rule.definition->'source' is null and ar.source is null) or (ar.latest_snapshot->>'version' = ${sourceVersion}
          and ar.latest_snapshot->>'completed' = 'false' and ar.latest_snapshot->>'lockedForUser' = 'false'))
      returning ar.status, ar.reason
    `,
    ])
    if (result!.rows[0]?.status !== 'starting' || result!.rows[0]?.reason) return
    try {
      await tasks.start(
        run.userId,
        {
          requestId: run.id,
          message: automaticInstruction(rule.definition),
          mode: 'preview',
          conversationId: rule.conversationId,
          executionTarget: rule.definition.executionTarget,
        },
        undefined,
        { background: true },
      )
    } catch (cause) {
      if (cause instanceof AutomaticStartConflict) return
      throw cause
    }
    await this.deps.db
      .update(agentAutomationRuns)
      .set({ status: 'running', checkedAt: new Date() })
      .where(
        and(
          eq(agentAutomationRuns.id, run.id),
          eq(agentAutomationRuns.userId, run.userId),
          eq(agentAutomationRuns.status, 'starting'),
        ),
      )
  }
}
