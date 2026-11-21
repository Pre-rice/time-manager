import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { eq, sql } from 'drizzle-orm'
import { agentAutomationDraftSchema, type AgentAutomationDefinition } from '@tm/shared/contracts'
import type { ElearningAssignment, ElearningCourse } from '@tm/shared/elearning'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import {
  agentAutomationRuns,
  agentDevices,
  agentTasks,
  jobRuns,
  agentSchoolInventories,
} from '../src/db/schema.js'
import { JobsService } from '../src/services/jobs.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { AgentCourseAutomations } from '../src/services/agent/courseAutomations.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { CredentialsService } from '../src/services/credentials.js'
import { automaticTools } from '../src/services/agent/automationPolicy.js'
import {
  createAutomationDraftTools,
  AgentAutomationDraftsService,
} from '../src/services/agent/automationDrafts.js'
import { resolveToolTarget } from '../src/services/agent/localTools.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

const actors: TestActor[] = []
afterEach(async () => {
  await flushBackground()
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
}, 60_000)
const course: ElearningCourse = {
  id: '12',
  name: '实验课',
  courseCode: null,
  lessonCode: null,
  term: null,
}
const assignment = (id: string, completed = false): ElearningAssignment => ({
  id,
  courseId: '12',
  courseName: course.name,
  courseShortName: course.name,
  title: `实验${id}`,
  dueAt: null,
  lockAt: null,
  unlockAt: null,
  deadline: null,
  workflowState: completed ? 'submitted' : 'unsubmitted',
  completed,
  htmlUrl: `${ELEARNING_TARGET.baseUrl}/courses/12/assignments/${id}`,
  pointsPossible: null,
  submissionTypes: ['online_upload'],
})
const source = (assignmentId: string) => ({
  kind: 'elearning_assignment' as const,
  courseId: '12',
  assignmentId,
})
async function setup() {
  const actor = await createTestActor()
  actors.push(actor)
  let calls = 0,
    schoolCalls = 0
  const session: FudanSession = {
    target: ELEARNING_TARGET,
    cookieHeader: () => '',
    fetchText: async () => {
      throw new Error('不读HTML')
    },
    fetchBinary: async () => {
      throw new Error('不下载')
    },
    fetchJsonPage: async () => {
      throw new Error('不分页')
    },
    fetchJson: async (url) => {
      schoolCalls++
      const id = Number(new URL(url).pathname.split('/').at(-1))
      return {
        id,
        course_id: 12,
        name: `实验${id}`,
        description: '<p>按要求处理，不提交</p>',
        html_url: assignment(String(id)).htmlUrl,
        due_at: null,
        lock_at: null,
        unlock_at: null,
        updated_at: '2026-11-01T00:00:00Z',
        submission_types: ['online_upload'],
        locked_for_user: false,
        submission: { workflow_state: 'unsubmitted', submitted_at: null },
      }
    },
  }
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++
      return {
        content: [{ type: 'text', text: '需要进一步要求，尚未提交作业。' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        warnings: [],
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      }
    },
  })
  const deps = makeTestDeps(testDb, {
    agentModel: model,
    elearningAuthenticate: async () => session,
  })
  const credentials = new CredentialsService(deps)
  await credentials.putAi(actor.userId, { apiKey: 'fixture-course-key' })
  await credentials.putFudan(actor.userId, {
    username: 'fixture-course-user',
    password: 'fixture-course-password',
  })
  const capabilities = {
    protocolVersion: 1 as const,
    platform: 'win32' as const,
    runnerVersion: 'course-fixture',
    programs: [],
    workspaces: [
      { id: randomUUID(), path: 'D:\\tm-course-fixture', available: true, reason: null },
    ],
    tools: {
      fileAccess: 'workspace-write' as const,
      approval: 'ask' as const,
      executor: 'windows-job' as const,
      enforcement: 'partial' as const,
    },
  }
  const device = await new AgentDevicesService(deps).register(actor.userId, {
    name: '课程规则测试设备',
    kind: 'local',
    capabilities,
  })
  const courses = new AgentCourseAutomations(deps),
    automations = new AgentAutomationsService(deps)
  const inventory = await courses.record(
    actor.userId,
    '527',
    [course],
    [assignment('34'), assignment('35'), assignment('36', true)],
  )
  const definition: AgentAutomationDefinition = {
    instruction: '处理课程实验，只保留成果。',
    sourceText: '处理新增实验，旧实验只选择34，不提交。',
    outputPath: 'D:\\tm-course-fixture',
    startAt: new Date(Date.now() - 60_000).toISOString(),
    startBefore: null,
    executionTarget: { deviceId: device.device.id, workspaceId: capabilities.workspaces[0]!.id },
    allowedAction: 'prepare_local',
    modelSteps: 5,
    courseSource: {
      termId: '527',
      courseIds: ['12'],
      inventoryId: inventory.id,
      includeExisting: [source('34')],
      submission: 'confirm',
      budget: {
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        periodHours: 24,
        maxStarts: 1,
      },
    },
  }
  const create = (value = definition, previousId?: string) =>
    automations.create(actor.userId, {
      id: randomUUID(),
      definition: value,
      ...(previousId ? { previousId } : {}),
    })
  const offline = () =>
    testDb
      .update(agentDevices)
      .set({ lastSeenAt: new Date(0) })
      .where(eq(agentDevices.id, device.device.id))
  const online = () =>
    testDb
      .update(agentDevices)
      .set({ lastSeenAt: new Date() })
      .where(eq(agentDevices.id, device.device.id))
  const runs = () =>
    testDb.select().from(agentAutomationRuns).where(eq(agentAutomationRuns.userId, actor.userId))
  return {
    actor,
    deps,
    courses,
    automations,
    inventory,
    definition,
    create,
    offline,
    online,
    runs,
    counts: () => ({ calls, schoolCalls }),
  }
}

describe.skipIf(!hasDatabase)('课程持续发现与预算（真实数据库、学校及模型替身）', () => {
  it('课程工具生成草稿，原位修订存量、预算及提交授权，拒绝替换课程范围', async () => {
    const f = await setup()
    const target = await resolveToolTarget(f.deps, f.actor.userId, f.definition.executionTarget)
    const tools = createAutomationDraftTools(
      f.deps,
      f.actor.userId,
      f.definition.sourceText,
      target,
      () => {},
    )
    const draft = agentAutomationDraftSchema.parse(
      await tools.set_automation_draft.execute!(
        {
          instruction: f.definition.instruction,
          outputPath: f.definition.outputPath!,
          startAt: f.definition.startAt,
          startBefore: null,
          modelSteps: 5,
          source: undefined,
          courseSource: f.definition.courseSource,
        },
        { toolCallId: randomUUID(), messages: [], context: {} },
      ),
    )
    expect(draft.definition.courseSource).toEqual(f.definition.courseSource)
    expect((await f.automations.list(f.actor.userId)).rules).toHaveLength(0)
    const tasks = new AgentTasksService(f.deps)
    const task = await tasks.start(f.actor.userId, {
      requestId: randomUUID(),
      message: '准备课程规则',
      mode: 'preview',
    })
    const [row] = await testDb
      .update(agentTasks)
      .set({ automationDraft: draft })
      .where(eq(agentTasks.id, task.id))
      .returning()
    const service = new AgentAutomationDraftsService(f.deps)
    const definition = {
      ...row!.automationDraft!.definition,
      courseSource: {
        ...row!.automationDraft!.definition.courseSource!,
        includeExisting: [source('35')],
        submission: 'automatic' as const,
        budget: {
          ...row!.automationDraft!.definition.courseSource!.budget,
          maxStarts: 5,
          periodHours: 48,
        },
      },
    }
    const input = { id: randomUUID(), clientUpdatedAt: row!.updatedAt.toISOString(), definition }
    await service.revise(f.actor.userId, task.id, input)
    await service.revise(f.actor.userId, task.id, input)
    const revised = await tasks.get(f.actor.userId, task.id)
    expect(revised.automation!.draft.definition).toEqual(definition)
    await expect(
      service.revise(f.actor.userId, task.id, {
        ...input,
        id: randomUUID(),
        clientUpdatedAt: revised.updatedAt,
        definition: {
          ...definition,
          courseSource: { ...definition.courseSource, courseIds: ['99'] },
        },
      }),
    ).rejects.toThrow('来源与设备')
    await service.confirm(f.actor.userId, task.id, input.id)
    expect(
      (await f.automations.get(f.actor.userId, input.id)).rule.definition.courseSource,
    ).toEqual(definition.courseSource)
  })
  it('清单翻页固定同一快照，后续同步不混页，错误学期和跨账号拒绝', async () => {
    const f = await setup()
    const inventory = await f.courses.record(
      f.actor.userId,
      '527',
      [course],
      Array.from({ length: 25 }, (_, index) => assignment(String(100 + index))),
    )
    const first = await f.courses.latest(f.actor.userId, '527', 0, inventory.id)
    expect(first.assignments).toHaveLength(20)
    expect(first.nextOffset).toBe(20)
    await f.courses.record(f.actor.userId, '527', [course], [assignment('999')])
    const next = await f.courses.latest(f.actor.userId, '527', first.nextOffset!, first.id)
    expect(next.assignments.map((item) => item.assignmentId)).toEqual([
      '120',
      '121',
      '122',
      '123',
      '124',
    ])
    expect(next.nextOffset).toBeNull()
    await expect(f.courses.latest(f.actor.userId, '528', 20, first.id)).rejects.toThrow('学期')
    const other = await createTestActor()
    actors.push(other)
    await expect(f.courses.latest(other.userId, '527', 20, first.id)).rejects.toThrow('不存在')
  })
  it('按对话选择迁移未开工归属，重试不重复通知，同步不复活被撤销实例', async () => {
    const f = await setup(),
      first = await f.create(),
      second = await f.create()
    const other = await createTestActor()
    actors.push(other)
    await expect(
      f.courses.resolveOwner(other.userId, source('34'), second.rule.id),
    ).rejects.toThrow('未调整')
    await f.courses.resolveOwner(f.actor.userId, source('34'), second.rule.id)
    const runs = await f.runs()
    expect(runs.find((run) => run.ruleId === first.rule.id)?.status).toBe('revoked')
    expect(runs.find((run) => run.ruleId === second.rule.id)?.status).toBe('waiting')
    const notices = () =>
      testDb.select().from(agentTasks).where(eq(agentTasks.userId, f.actor.userId))
    const count = (await notices()).length
    await f.courses.resolveOwner(f.actor.userId, source('34'), second.rule.id)
    expect(await notices()).toHaveLength(count)
    await f.courses.record(f.actor.userId, '527', [course], [assignment('34')])
    expect((await f.runs()).find((run) => run.ruleId === first.rule.id)?.status).toBe('revoked')
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })
  it('另一规则已经开工时拒绝迁移，保留其成果及原状态', async () => {
    const f = await setup(),
      first = await f.create(),
      second = await f.create()
    await testDb
      .update(agentAutomationRuns)
      .set({ startedAt: new Date(), status: 'finished' })
      .where(eq(agentAutomationRuns.id, first.runs[0]!.id))
    await expect(
      f.courses.resolveOwner(f.actor.userId, source('34'), second.rule.id),
    ).rejects.toThrow('未调整')
    expect((await f.runs()).find((run) => run.ruleId === first.rule.id)?.status).toBe('finished')
    expect((await f.runs()).find((run) => run.ruleId === second.rule.id)?.status).toBe(
      'source_changed',
    )
  })
  it('完整清单、全部发现与同步成功同事务；中途失败全回滚，partial不产生发现', async () => {
    const f = await setup()
    await f.create()
    const jobs = new JobsService(f.deps),
      lease = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual')
    const prepared = await f.courses.prepareRecord(
      f.actor.userId,
      '527',
      [course],
      [assignment('34'), assignment('37'), assignment('38')],
    )
    await expect(
      jobs.finish(lease.run.id, 'success', {
        successEffects: {
          userId: f.actor.userId,
          statements: [...prepared.statements, sql`select 1 / 0`],
        },
      }),
    ).rejects.toThrow()
    expect(
      await testDb
        .select()
        .from(agentSchoolInventories)
        .where(eq(agentSchoolInventories.id, prepared.id)),
    ).toHaveLength(0)
    expect(await f.runs()).toHaveLength(1)
    expect(
      (await testDb.select().from(jobRuns).where(eq(jobRuns.id, lease.run.id)))[0]!.status,
    ).toBe('running')
    await jobs.recordFailure(lease.run.id, {
      source: 'fudan_elearning',
      stage: 'parse',
      message: '测试不完整同步',
    })
    expect(
      (
        await jobs.finish(lease.run.id, 'success', {
          successEffects: { userId: f.actor.userId, statements: prepared.statements },
        })
      ).status,
    ).toBe('partial')
    expect(await f.runs()).toHaveLength(1)
    const next = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual')
    expect(
      (
        await jobs.finish(next.run.id, 'success', {
          successEffects: { userId: f.actor.userId, statements: prepared.statements },
        })
      ).status,
    ).toBe('success')
    expect((await f.runs()).map((run) => run.targetKey).sort()).toEqual([
      'elearning:12:34',
      'elearning:12:37',
      'elearning:12:38',
    ])
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })
  it('存量精确选择、后续新增去重、已提交跳过、清单账号隔离', async () => {
    const f = await setup(),
      saved = await f.create()
    expect(saved.runs.map((run) => run.targetKey)).toEqual(['elearning:12:34'])
    await Promise.all(
      [1, 2].map(() =>
        f.courses.record(
          f.actor.userId,
          '527',
          [course],
          [assignment('34'), assignment('35'), assignment('36', true), assignment('37')],
        ),
      ),
    )
    expect((await f.runs()).map((run) => run.targetKey).sort()).toEqual([
      'elearning:12:34',
      'elearning:12:37',
    ])
    const other = await createTestActor()
    actors.push(other)
    await expect(f.courses.inventory(other.userId, f.inventory.id)).rejects.toThrow('不存在')
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })
  it('规则改版迁移未开工实例而不换ID，不复活明确撤销的实例', async () => {
    const f = await setup(),
      first = await f.create()
    await f.offline()
    const second = await f.create(
      { ...f.definition, instruction: '改为中文整理成果。' },
      first.rule.id,
    )
    expect(second.runs).toHaveLength(1)
    expect(second.runs[0]).toMatchObject({ id: first.runs[0]!.id, status: 'waiting' })
    await f.automations.revoke(f.actor.userId, second.rule.id)
    const third = await f.create(f.definition, second.rule.id)
    expect(third.runs).toHaveLength(0)
    expect((await f.runs())[0]).toMatchObject({ status: 'revoked' })
    expect(f.counts().calls).toBe(0)
  })
  it('缩小范围不会迁移被排除的未开工作业，重复同步不重新发现', async () => {
    const f = await setup(),
      first = await f.create()
    const definition = {
      ...f.definition,
      courseSource: { ...f.definition.courseSource!, includeExisting: [] },
    }
    const second = await f.create(definition, first.rule.id)
    expect(second.runs).toHaveLength(0)
    expect((await f.runs())[0]!.status).toBe('revoked')
    await f.courses.record(f.actor.userId, '527', [course], [assignment('34'), assignment('35')])
    expect(await f.runs()).toHaveLength(1)
  })
  it('不同规则覆盖同一作业时只通知冲突，不产生第二次开工', async () => {
    const f = await setup()
    await f.create()
    const second = await f.create()
    expect(second.runs[0]).toMatchObject({
      status: 'source_changed',
      reason: expect.stringContaining('归属另一规则'),
    })
    const notices = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, f.actor.userId))
    expect(
      notices.some((task) =>
        task.messages.some(
          (message) => message.role === 'assistant' && message.text.includes('归属另一规则'),
        ),
      ),
    ).toBe(true)
    expect(f.counts().calls).toBe(0)
  })
  it('离线不请求学校和模型，上线并发tick按账号锁只占一次周期预算，修订共享用量', async () => {
    const f = await setup(),
      first = await f.create()
    await f.courses.record(f.actor.userId, '527', [course], [assignment('34'), assignment('37')])
    await f.offline()
    await f.automations.tick({ userId: f.actor.userId })
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
    await f.online()
    await Promise.all([
      f.automations.tick({ userId: f.actor.userId }),
      f.automations.tick({ userId: f.actor.userId }),
    ])
    await flushBackground()
    expect((await f.runs()).filter((run) => run.startedAt)).toHaveLength(1)
    expect(f.counts().calls).toBe(1)
    const second = await f.create({ ...f.definition, instruction: '使用新要求。' }, first.rule.id)
    await f.online()
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    expect((await f.runs()).filter((run) => run.startedAt)).toHaveLength(1)
    expect(second.runs).toHaveLength(1)
    expect(f.counts().calls).toBe(1)
    expect((await f.runs()).find((run) => !run.startedAt)?.reason).toContain('额度已用尽')
  })
  it('学校工具只向课程规则开放，清单不完整和错误存量明确拒绝', async () => {
    const f = await setup()
    const tools = { get_context: {}, prepare_school_submission: {}, set_event_plan: {} }
    expect(Object.keys(automaticTools(tools))).toEqual(['get_context'])
    expect(Object.keys(automaticTools(tools, true))).toEqual([
      'get_context',
      'prepare_school_submission',
    ])
    await expect(f.courses.record(f.actor.userId, '527', [], [assignment('34')])).rejects.toThrow(
      '归属缺失',
    )
    await expect(
      f.create({
        ...f.definition,
        courseSource: { ...f.definition.courseSource!, includeExisting: [source('36')] },
      }),
    ).rejects.toThrow('已提交')
  })
  it('预算修订按实际开工时间计数，跨周期恢复额度但不重做旧作业', async () => {
    const f = await setup(),
      first = await f.create()
    await f.courses.record(
      f.actor.userId,
      '527',
      [course],
      [assignment('34'), assignment('37'), assignment('38')],
    )
    await f.online()
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    expect(f.counts().calls).toBe(1)
    const raised = {
      ...f.definition,
      courseSource: {
        ...f.definition.courseSource!,
        budget: { ...f.definition.courseSource!.budget, maxStarts: 2 },
      },
    }
    const second = await f.create(raised, first.rule.id)
    await f.online()
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    expect(f.counts().calls).toBe(2)
    const started = (await f.runs()).filter((run) => run.startedAt)
    expect(new Set(started.map((run) => run.targetKey)).size).toBe(2)
    // 只移动测试数据的历史开工事实，使其位于新预算的上一周期；数据库时钟照常。
    for (const run of started)
      await testDb
        .update(agentAutomationRuns)
        .set({ startedAt: new Date(Date.now() - 7_200_000) })
        .where(eq(agentAutomationRuns.id, run.id))
    await f.create(
      {
        ...raised,
        courseSource: {
          ...raised.courseSource,
          budget: {
            startsAt: new Date(Date.now() - 3_600_000).toISOString(),
            periodHours: 1,
            maxStarts: 1,
          },
        },
      },
      second.rule.id,
    )
    await f.online()
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    expect(f.counts().calls).toBe(3)
    expect((await f.runs()).filter((run) => run.startedAt)).toHaveLength(3)
    await f.online()
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    expect(f.counts().calls).toBe(3)
  })
})
