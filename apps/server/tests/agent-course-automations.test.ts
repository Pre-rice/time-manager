import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, sql } from 'drizzle-orm'
import {
  agentAutomationDraftSchema,
  triggerSyncResponseSchema,
  type AgentAutomationDefinition,
} from '@tm/shared/contracts'
import type { ElearningAssignment, ElearningCourse } from '@tm/shared/elearning'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import { createApp } from '../src/app.js'
import {
  agentAutomationRuns,
  agentConversations,
  agentDevices,
  agentTasks,
  ingestFailures,
  jobRuns,
  agentSchoolInventories,
  tasks,
} from '../src/db/schema.js'
import { JobsService } from '../src/services/jobs.js'
import { FudanSyncService } from '../src/services/fudanSync.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { AgentAutomationSources } from '../src/services/agent/automationSources.js'
import { AgentCourseAutomations } from '../src/services/agent/courseAutomations.js'
import { createAutomationReadTools } from '../src/services/agent/automationQueries.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { CredentialsService } from '../src/services/credentials.js'
import { SemestersService } from '../src/services/semesters.js'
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
  stubElearningFetch,
  testDb,
  testTz,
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
async function setup(localTool = false) {
  const actor = await createTestActor()
  actors.push(actor)
  let calls = 0,
    schoolCalls = 0
  let lockedForUser = false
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
        locked_for_user: lockedForUser,
        submission: { workflow_state: 'unsubmitted', submitted_at: null },
      }
    },
  }
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++
      return {
        content: localTool
          ? [
              {
                type: 'tool-call',
                toolCallId: randomUUID(),
                toolName: 'local_tool',
                input: JSON.stringify({ type: 'list_files', path: '.', offset: 0 }),
              },
            ]
          : [{ type: 'text', text: '需要进一步要求，尚未提交作业。' }],
        finishReason: localTool
          ? { unified: 'tool-calls', raw: 'tool-calls' }
          : { unified: 'stop', raw: 'stop' },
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
  const devices = new AgentDevicesService(deps)
  const device = await devices.register(actor.userId, {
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
    session,
    courses,
    automations,
    inventory,
    definition,
    create,
    offline,
    online,
    runs,
    deviceIdentity: () => devices.authenticate(`Bearer ${device.token}`),
    lockAssignment: () => {
      lockedForUser = true
    },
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
      outputPath: f.definition.outputPath!,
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
  it('同学期且内容不变时复用清单，作业状态或学期变化时发布新版', async () => {
    const f = await setup()
    const entries = [assignment('34'), assignment('35'), assignment('36', true)]
    const record = (termId: string, items = entries) =>
      f.courses.record(f.actor.userId, termId, [course], items)
    const count = async () =>
      (await testDb.select().from(agentSchoolInventories).where(eq(agentSchoolInventories.userId, f.actor.userId))).length

    expect(await record('527')).toEqual(f.inventory)
    expect(await record('527', entries.toReversed())).toEqual(f.inventory)
    expect(await count()).toBe(1)
    const changed = await record('527', [assignment('34', true), ...entries.slice(1)])
    expect(changed.id).not.toBe(f.inventory.id)
    expect((await f.courses.latest(f.actor.userId)).id).toBe(changed.id)
    const nextTerm = await record('528')
    expect((await f.courses.latest(f.actor.userId)).id).toBe(nextTerm.id)
    const previousTerm = await record('527')
    expect((await f.courses.latest(f.actor.userId)).id).toBe(previousTerm.id)
    expect(await count()).toBe(4)
    expect(await f.courses.inventory(f.actor.userId, f.inventory.id)).toEqual(f.inventory)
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
  it('同一门课批量发现作业，重查只处理尚未登记的作业', async () => {
    const f = await setup()
    await f.create()
    const items = [
      assignment('34'),
      ...Array.from({ length: 24 }, (_, i) => assignment(String(100 + i))),
    ]
    const first = await f.courses.prepareRecord(f.actor.userId, '527', [course], items)
    // 清单、规则发现及主对话汇报的语句数不随作业数增长。
    expect(first.statements).toHaveLength(3)
    const recorded = await f.courses.record(f.actor.userId, '527', [course], items)
    const initial = await f.runs()
    expect(initial).toHaveLength(25)
    const next = await f.courses.record(f.actor.userId, '527', [course], items)
    expect(next.id).toBe(recorded.id)
    expect((await f.runs()).map(({ id }) => id).sort()).toEqual(initial.map(({ id }) => id).sort())
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, f.actor.userId))
    expect(notices).toHaveLength(25)
  })
  it('未接手的新作业按课程汇报到主对话，重复或重新出现时不重报', async () => {
    const f = await setup()
    const { userId } = f.actor
    const other = { ...course, id: '13', name: '作业通知测试课' }
    const unclaimed = (id: string, completed = false) => ({
      ...assignment(id, completed),
      courseId: other.id,
      title: `测试课作业${id}`,
      htmlUrl: `${ELEARNING_TARGET.baseUrl}/courses/13/assignments/${id}`,
    })
    const rule = await f.create()
    const items = [assignment('37'), unclaimed('41'), unclaimed('42'), unclaimed('43', true)]
    const record = (entries: ElearningAssignment[]) =>
      f.courses.record(userId, '527', [course, other], entries)
    await record(items)
    await record(items)
    await record([assignment('37')])
    await record(items)
    await f.courses.record(userId, '528', [other], [unclaimed('44')])

    const [main] = await testDb.select().from(agentConversations)
      .where(and(eq(agentConversations.userId, userId), eq(agentConversations.isMain, true)))
    expect(main).toBeDefined()
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, userId))
    const reports = notices.filter((notice) => notice.status === 'verified')
    expect(reports).toHaveLength(1)
    expect(reports[0]?.conversationId).toBe(main!.id)
    const message = reports[0]!.messages[0]!.text
    expect(message).toContain('作业通知测试课有新作业')
    expect(message).toContain('测试课作业41')
    expect(message).toContain('测试课作业42')
    expect(message).not.toMatch(/测试课作业4[34]|实验37/)
    expect(notices.find((notice) => notice.messages[0]?.text.includes('实验37'))?.conversationId)
      .toBe(rule.rule.conversationId)
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })
  it('网页关着且没有代办规则时，定时查到作业提前应交，主对话只汇报一次', async () => {
    const f = await setup()
    const { userId } = f.actor
    const lockAt = new Date('2026-12-19T15:59:00Z')
    const lab = (dueAt: Date) => ({ ...assignment('34'), dueAt, lockAt, deadline: dueAt })
    const record = (item: ElearningAssignment) => f.courses.record(userId, '527', [course], [item])
    await record(lab(new Date('2026-12-18T15:59:00Z')))
    const revised = lab(new Date('2026-12-15T10:00:00Z'))
    await new SemestersService(f.deps).save(userId, {
      externalId: '527',
      name: '测试学期',
      startDate: '2026-09-06',
      endDate: '2027-01-09',
      weekCount: 18,
    })
    await f.offline()
    const sync = new FudanSyncService({
      ...f.deps,
      tz: { ...testTz, businessDate: () => testTz.businessDate(new Date('2026-12-14T06:00:00Z')) },
      elearningFetch: async (options) => {
        const { term } = await stubElearningFetch(options)
        if (!term) throw new Error('测试数据缺少学期')
        const current = { ...term, id: '527' }
        return {
          term: current,
          availableTerms: [current],
          courses: [course],
          assignments: [revised],
        }
      },
    })
    expect((await sync.refreshElearning(userId, 'cron'))?.status).toBe('success')
    const latest = await f.courses.latest(userId)
    expect(latest.assignments[0]).toMatchObject({
      dueAt: revised.dueAt.toISOString(),
      lockAt: lockAt.toISOString(),
    })
    expect((await record(revised)).id).toBe(latest.id)
    await record({ ...lab(new Date('2026-12-16T10:00:00Z')), completed: true })
    const [main] = await testDb
      .select()
      .from(agentConversations)
      .where(and(eq(agentConversations.userId, userId), eq(agentConversations.isMain, true)))
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, userId))
    // 第一次补充时间与后来的提前应交各一次。完成后不再催办。
    expect(notices).toHaveLength(2)
    const report = notices.find((row) => row.messages[0]?.text.includes('提前'))
    expect(report?.conversationId).toBe(main!.id)
    const text = report!.messages[0]!.text
    expect(text).toContain('实验课 · 实验34')
    expect(text).toContain('应交时间从 2026-12-18 23:59 提前到 2026-12-15 18:00')
    expect(text).toContain('提交入口关闭时间为 2026-12-19 23:59')
    expect(text).toContain(revised.htmlUrl)
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })

  it('旧清单首次补时间不制造改期，只有入口关闭时间时不说成应交时间', async () => {
    const f = await setup()
    const { userId } = f.actor
    await testDb
      .update(agentSchoolInventories)
      .set({
        assignments: sql`(select jsonb_agg(item - 'dueAt' - 'lockAt')
        from jsonb_array_elements(assignments) item)`,
      })
      .where(eq(agentSchoolInventories.id, f.inventory.id))
    const record = (lockAt: Date) =>
      f.courses.record(userId, '527', [course], [{ ...assignment('35'), lockAt, deadline: lockAt }])
    await record(new Date('2026-12-19T15:00:00Z'))
    await record(new Date('2026-12-17T15:00:00Z'))
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, userId))
    expect(notices).toHaveLength(1)
    const text = notices[0]!.messages[0]!.text
    expect(text).toContain('提交入口关闭时间从 2026-12-19 23:00 提前到 2026-12-17 23:00')
    expect(text).toContain('未列出应交时间')
  })

  it('新学期同名课程只建议接续，区分教学班并要求新建独立授权', async () => {
    const f = await setup()
    const { userId } = f.actor
    const oldSource = f.definition.courseSource!
    const old = await f.create({
      ...f.definition,
      instruction: '先读实验要求，按原文件名导出 PDF。',
      courseSource: { ...oldSource, includeExisting: [], submission: 'automatic' },
    })
    const term = { id: '528', name: '测试学年第二学期', startAt: null, endAt: null }
    const first = { ...course, id: '21', name: 'CS20009.02 实验课', term }
    const second = { ...course, id: '22', name: 'CS20009.03 实验课', term }
    const unmatched = { ...course, id: '23', name: '另一门实验课', term }
    const newAssignment = { ...assignment('51'), courseId: first.id }
    const inventory = await f.courses.record(userId, term.id, [first, second, unmatched], [
      newAssignment,
    ])
    await f.courses.record(userId, term.id, [second, first, unmatched], [newAssignment])
    await f.courses.record(userId, '529', [unmatched], [])
    await f.courses.record(userId, term.id, [first, second, unmatched], [newAssignment])
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, userId))
    expect(notices).toHaveLength(1)
    expect(notices[0]?.conversationId).toBe(old.rule.conversationId)
    const message = notices[0]?.messages[0]?.text
    expect(message).toContain('测试学年第二学期')
    expect(message).toContain('CS20009.02 实验课、CS20009.03 实验课（请选教学班）')
    expect(message).toContain('先读实验要求，按原文件名导出 PDF。')
    expect(message).not.toContain('另一门实验课')
    expect(await f.runs()).toEqual([])
    expect((await f.automations.list(userId)).rules).toHaveLength(1)
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
    const confirmedDefinition: AgentAutomationDefinition = {
      ...f.definition,
      courseSource: {
        ...oldSource,
        termId: term.id,
        courseIds: [first.id],
        inventoryId: inventory.id,
        includeExisting: [],
        submission: 'confirm',
      },
    }
    await expect(f.create(confirmedDefinition, old.rule.id)).rejects.toThrow('新课程创建独立规则')
    const tools = createAutomationDraftTools(
      f.deps,
      userId,
      '第二学期用 02 班，后续实验做完给我审核。',
      await resolveToolTarget(f.deps, userId, confirmedDefinition.executionTarget),
      () => {},
    )
    const draftInput = {
      instruction: confirmedDefinition.instruction,
      outputPath: confirmedDefinition.outputPath!,
      startAt: confirmedDefinition.startAt,
      startBefore: null,
      modelSteps: confirmedDefinition.modelSteps,
      courseSource: confirmedDefinition.courseSource,
    }
    const toolContext = { toolCallId: randomUUID(), messages: [], context: {} }
    await expect(
      tools.set_automation_draft.execute!({ ...draftInput, previousId: old.rule.id }, toolContext),
    ).rejects.toThrow('新课程创建独立规则')
    const draft = agentAutomationDraftSchema.parse(
      await tools.set_automation_draft.execute!(draftInput, toolContext),
    )
    expect((await f.automations.list(userId)).rules).toHaveLength(1)
    const task = await new AgentTasksService(f.deps).start(userId, {
      requestId: randomUUID(),
      message: draft.definition.sourceText,
      mode: 'preview',
    })
    await testDb.update(agentTasks).set({ automationDraft: draft }).where(eq(agentTasks.id, task.id))
    await new AgentAutomationDraftsService(f.deps).confirm(userId, task.id, draft.id)
    const confirmed = await f.automations.get(userId, draft.id)
    expect(confirmed.rule).toMatchObject({ previousId: null, definition: draft.definition })
    expect((await f.automations.get(userId, old.rule.id)).rule.revokedAt).toBeNull()
    expect(await f.runs()).toEqual([])
    expect(f.counts().schoolCalls).toBe(0)
  })
  it.each(['启用', '修订'])('同步提交前%s的规则接手作业，主对话不重复汇报', async (action) => {
    const f = await setup()
    const { userId } = f.actor
    const previous = action === '修订' ? await f.create() : undefined
    const jobs = new JobsService(f.deps)
    const lease = await jobs.acquire(userId, 'daily_sync', 'manual', 'elearning')
    const items = [assignment('34'), assignment('35'), assignment('37')]
    const prepared = await f.courses.prepareRecord(userId, '527', [course], items)
    const current = await f.create(f.definition, previous?.rule.id)
    expect((await f.runs()).map((run) => run.targetKey)).toEqual(['elearning:12:34'])

    await jobs.finish(lease.run.id, 'success', {
      elearning: {
        status: 'success',
        userId,
        statements: prepared.statements,
        markedMissing: 0,
        nonBlockingFailureIds: [],
      },
    })
    expect((await f.runs()).find((run) => run.targetKey === 'elearning:12:37')).toMatchObject({
      ruleId: current.rule.id,
      status: 'waiting',
    })
    await f.courses.record(userId, '527', [course], items)
    expect((await f.runs()).map((run) => run.targetKey).sort()).toEqual([
      'elearning:12:34', 'elearning:12:37',
    ])
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, userId))
    expect(notices.filter((notice) => notice.messages[0]?.text.includes('实验37'))).toEqual([
      expect.objectContaining({ status: 'needs_input', conversationId: current.rule.conversationId }),
    ])
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })
  it('同一次同步的多个适用规则只有一个实例可以等待开工', async () => {
    const f = await setup()
    const { userId } = f.actor
    await f.create()
    await f.create()
    const items = [assignment('37')]
    await f.courses.record(userId, '527', [course], items)
    await f.courses.record(userId, '527', [course], items)
    const runs = (await f.runs()).filter((run) => run.targetKey === 'elearning:12:37')
    expect(runs.map((run) => run.status).sort()).toEqual(['source_changed', 'waiting'])
    const notices = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, userId))
    expect(notices.filter((notice) => notice.messages[0]?.text.includes('实验37'))
      .map((notice) => notice.summary).sort()).toEqual([
      '发现新作业，等待开工条件', '自动作业归属冲突，等待用户决定',
    ])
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
  it('作业来源成功和发现同事务，失败回滚，仅教务部分失败仍发布发现', async () => {
    const f = await setup()
    await f.create()
    const other = { ...course, id: '13', name: '未绑定规则的测试课' }
    const reports = () => testDb.select().from(agentTasks).where(and(
      eq(agentTasks.userId, f.actor.userId), eq(agentTasks.status, 'verified'),
    ))
    const jobs = new JobsService(f.deps),
      lease = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual')
    const prepared = await f.courses.prepareRecord(
      f.actor.userId,
      '527',
      [course, other],
      [assignment('34'), assignment('37'), assignment('38'), {
        ...assignment('40'), courseId: other.id, htmlUrl: null,
      }],
    )
    const elearning = {
      status: 'success' as const,
      userId: f.actor.userId,
      statements: prepared.statements,
      markedMissing: 0,
      nonBlockingFailureIds: [],
    }
    const readRun = async (id: string) =>
      (await testDb.select().from(jobRuns).where(eq(jobRuns.id, id)))[0]
    await expect(
      jobs.finish(lease.run.id, 'success', {
        elearning: {
          ...elearning,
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
    expect(await reports()).toHaveLength(0)
    expect(await readRun(lease.run.id)).toMatchObject({ status: 'running', detail: { scope: 'full' } })
    await jobs.recordFailure(lease.run.id, {
      source: 'fudan_elearning',
      stage: 'parse',
      message: '测试不完整同步',
    })
    expect((await jobs.finish(lease.run.id, 'success', { elearning })).status).toBe('partial')
    expect((await readRun(lease.run.id))?.detail).toEqual({
      scope: 'full',
      sources: { elearning: { status: 'failed' } },
    })
    expect(await f.runs()).toHaveLength(1)
    expect(await reports()).toHaveLength(0)
    const next = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual')
    await jobs.recordFailure(next.run.id, {
      source: 'fudan_exam',
      stage: 'validate',
      message: '教务考试缺开始时间',
    })
    expect((await jobs.finish(next.run.id, 'success', { elearning })).status).toBe('partial')
    expect((await readRun(next.run.id))?.detail).toEqual({
      scope: 'full',
      sources: { elearning: { status: 'success' } },
    })
    expect((await f.runs()).map((run) => run.targetKey).sort()).toEqual([
      'elearning:12:34',
      'elearning:12:37',
      'elearning:12:38',
    ])
    expect(await reports()).toHaveLength(1)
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

  it('同步租约被回收后，迟到结果不发布旧清单或新作业实例', async () => {
    const f = await setup()
    await f.create()
    const jobs = new JobsService(f.deps)
    const old = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual', 'elearning')
    const stale = await f.courses.prepareRecord(f.actor.userId, '527', [course], [assignment('37')])
    await testDb
      .update(jobRuns)
      .set({ startedAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(jobRuns.id, old.run.id))
    const next = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual', 'elearning')
    expect(next.alreadyRunning).toBe(false)
    const newest = await f.courses.prepareRecord(f.actor.userId, '527', [course], [assignment('38')])
    const finish = (runId: string, statements: typeof newest.statements) =>
      jobs.finish(runId, 'success', {
        elearning: {
          status: 'success',
          userId: f.actor.userId,
          statements,
          markedMissing: 0,
          nonBlockingFailureIds: [],
        },
      })
    expect(await finish(next.run.id, newest.statements)).toMatchObject({ status: 'success' })
    expect(await finish(old.run.id, stale.statements)).toMatchObject({
      status: 'failed',
      errorSummary: expect.stringContaining('租约'),
    })
    await expect(f.courses.inventory(f.actor.userId, stale.id)).rejects.toThrow('不存在')
    expect((await f.courses.latest(f.actor.userId)).id).toBe(newest.id)
    expect((await f.runs()).map((run) => run.targetKey).sort()).toEqual([
      'elearning:12:34',
      'elearning:12:38',
    ])
  })

  it('学校清单返回时租约已被回收，不再写待办或核对已有自动作业', async () => {
    const f = await setup()
    await f.create()
    await new SemestersService(f.deps).save(f.actor.userId, {
      externalId: '527',
      name: '测试学期',
      startDate: '2026-09-06',
      endDate: '2027-01-09',
      weekCount: 18,
    })
    const jobs = new JobsService(f.deps)
    const { run } = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual', 'elearning')
    const service = new FudanSyncService({
      ...f.deps,
      tz: { ...testTz, businessDate: () => testTz.businessDate(new Date('2026-11-30T06:00:00Z')) },
      elearningFetch: async (options) => {
        await testDb
          .update(jobRuns)
          .set({ startedAt: new Date(Date.now() - 11 * 60_000) })
          .where(eq(jobRuns.id, run.id))
        await jobs.reapExpiredLeases(f.actor.userId, 'daily_sync')
        const result = await stubElearningFetch(options)
        return { ...result, courses: [course], assignments: [assignment('37')] }
      },
    })
    expect(await service.run(f.actor.userId, run.id, 'elearning')).toMatchObject({
      status: 'failed',
      errorSummary: expect.stringContaining('租约'),
    })
    expect(await testDb.select().from(tasks).where(eq(tasks.userId, f.actor.userId))).toEqual([])
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
  })

  it('旧作业详情读取失败单独留档，其他核验和完整清单的新作业照常发布', async () => {
    const f = await setup()
    await f.create({
      ...f.definition,
      courseSource: { ...f.definition.courseSource!, includeExisting: [source('34'), source('35')] },
    })
    await new SemestersService(f.deps).save(f.actor.userId, {
      externalId: '527',
      name: '测试学期',
      startDate: '2026-09-06',
      endDate: '2027-01-09',
      weekCount: 18,
    })
    const read = f.session.fetchJson
    const authenticate = vi.fn(f.deps.elearningAuthenticate!)
    f.session.cookieHeader = () => 'session=fixture-school-cookie'
    f.session.fetchJson = async (url, description) => {
      if (url.includes('/assignments/34?')) {
        throw new Error('旧作业不可访问 fixture-course-password fixture-school-cookie')
      }
      return read(url, description)
    }
    const deps = {
      ...f.deps,
      elearningAuthenticate: authenticate,
      tz: { ...testTz, businessDate: () => testTz.businessDate(new Date('2026-11-30T06:00:00Z')) },
      elearningFetch: async (options: Parameters<typeof stubElearningFetch>[0]) => {
        const { term } = await stubElearningFetch(options)
        if (!term) throw new Error('测试数据缺少学期')
        const currentTerm = { ...term, id: '527' }
        return {
          term: currentTerm,
          availableTerms: [currentTerm],
          courses: [course],
          assignments: ['34', '35', '37'].map((id) => assignment(id)),
        }
      },
    }
    const jobs = new JobsService(deps)
    const { run } = await jobs.acquire(f.actor.userId, 'daily_sync', 'cron', 'elearning')
    await new FudanSyncService(deps).run(f.actor.userId, run.id, 'elearning')

    expect(await jobs.readSyncRun(f.actor.userId, run.id)).toMatchObject({
      status: 'partial',
      elearningSucceeded: true,
      stats: { failures: 1 },
    })
    const failures = await testDb
      .select()
      .from(ingestFailures)
      .where(eq(ingestFailures.jobRunId, run.id))
    expect(failures).toMatchObject([
      {
        source: 'fudan_elearning',
        itemRef: '12/34',
        message: expect.stringContaining('旧作业不可访问'),
      },
    ])
    expect(JSON.stringify(failures)).not.toMatch(/fixture-course-password|fixture-school-cookie/)
    const runs = await f.runs()
    expect(runs.find((item) => item.source?.assignmentId === '34')?.latestSnapshot).toBeNull()
    expect(runs.find((item) => item.source?.assignmentId === '35')?.latestSnapshot).not.toBeNull()
    expect(runs.find((item) => item.source?.assignmentId === '37')).toMatchObject({ status: 'waiting' })
    expect(authenticate).toHaveBeenCalledTimes(1)
    expect(f.counts().calls).toBe(0)
  })

  it('只触发 eLearning 定时入口即可发现新作业，网页未打开且设备离线时仅入队一次', async () => {
    const f = await setup()
    await f.create({
      ...f.definition,
      courseSource: { ...f.definition.courseSource!, includeExisting: [] },
    })
    await f.offline()
    await new SemestersService(f.deps).save(f.actor.userId, {
      externalId: '527',
      name: '测试学期',
      startDate: '2026-09-06',
      endDate: '2027-01-09',
      weekCount: 18,
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const secret = 'fixture-elearning-cron-'.repeat(3)
    let fetches = 0
    const deps = {
      ...f.deps,
      env: { ...f.deps.env, CRON_SECRET: secret },
      tz: { ...testTz, businessDate: () => testTz.businessDate(new Date('2026-11-30T06:00:00Z')) },
      fudanFetch: async () => {
        throw new Error('本测试不抓取教务')
      },
      elearningFetch: async (options: Parameters<typeof stubElearningFetch>[0]) => {
        fetches++
        await gate
        const { term } = await stubElearningFetch(options)
        if (!term) throw new Error('测试数据缺少学期')
        const currentTerm = { ...term, id: '527' }
        return {
          term: currentTerm,
          availableTerms: [currentTerm],
          courses: [course],
          assignments: [assignment('37')],
        }
      },
    }
    const app = createApp(deps)
    const jobs = new JobsService(deps)
    const users = vi
      .spyOn(CredentialsService.prototype, 'listFudanUserIds')
      .mockResolvedValue([f.actor.userId])
    const globalIds: string[] = []
    async function dispatch(alreadyRunning: boolean) {
      const response = await app.request('/api/cron/elearning', {
        headers: { authorization: `Bearer ${secret}` },
      })
      expect(response.status).toBe(200)
      const body = await response.json()
      const { jobRunId } = triggerSyncResponseSchema.parse(body)
      globalIds.push(jobRunId)
      expect(body).toMatchObject({ alreadyRunning, scope: 'dispatch' })
      return jobRunId
    }
    async function batch(id: string) {
      return (await testDb.select().from(jobRuns).where(eq(jobRuns.id, id)))[0]
    }
    try {
      const id = await dispatch(false)
      expect(await dispatch(true)).toBe(id)
      const full = await jobs.acquire(null, 'daily_sync', 'cron')
      if (!full.alreadyRunning) globalIds.push(full.run.id)
      expect(full.alreadyRunning).toBe(false)
      expect(await f.runs()).toHaveLength(0)
      release()
      await flushBackground()

      expect(await batch(id)).toMatchObject({
        kind: 'elearning_dispatch',
        status: 'success',
        stats: { users: 1, accepted: 1, skipped: 0, dispatchFailures: 0 },
      })
      expect(await testDb.select().from(jobRuns).where(eq(jobRuns.userId, f.actor.userId))).toMatchObject([
        {
          trigger: 'cron',
          status: 'success',
          detail: { scope: 'elearning', sources: { elearning: { status: 'success' } } },
        },
      ])
      const again = await dispatch(false)
      await flushBackground()
      expect(await batch(again)).toMatchObject({ stats: { users: 1, accepted: 0, skipped: 1 } })
      await f.automations.tick({ userId: f.actor.userId })
      expect(await f.runs()).toMatchObject([
        { targetKey: 'elearning:12:37', status: 'waiting', startedAt: null },
      ])
      expect(fetches).toBe(1)
      expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
    } finally {
      release()
      await flushBackground()
      users.mockRestore()
      for (const id of new Set(globalIds)) await testDb.delete(jobRuns).where(eq(jobRuns.id, id))
    }
  }, 15_000)
  it('课程工具从完整同步定位 eLearning 学期，续页固定原清单', async () => {
    const f = await setup()
    const inventory = await f.courses.record(
      f.actor.userId,
      '30',
      [course],
      Array.from({ length: 21 }, (_, i) => assignment(String(i + 100))),
    )
    await testDb
      .update(agentSchoolInventories)
      .set({ createdAt: new Date('2025-01-01T00:00:00Z') })
      .where(eq(agentSchoolInventories.id, f.inventory.id))
    const tools = createAutomationReadTools(f.deps, f.actor.userId, (read) => read())
    const inventoryTool = tools.get_school_inventory
    const options = { toolCallId: 'inventory', messages: [], context: {} }
    await expect(inventoryTool.execute!({ offset: 0 }, options)).resolves.toMatchObject({
      id: inventory.id,
      termId: '30',
      total: 21,
      nextOffset: 20,
    })

    await f.courses.record(f.actor.userId, '30', [course], [assignment('121')])
    await expect(
      inventoryTool.execute!({ inventoryId: inventory.id, offset: 20 }, options),
    ).resolves.toMatchObject({
      id: inventory.id,
      termId: '30',
      nextOffset: null,
      assignments: [{ assignmentId: '120' }],
    })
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
  it.each(['领取前', '领取后'])('课程作业在设备%s锁定时不再允许执行', async (when) => {
    const f = await setup(true)
    const saved = await f.create()
    const identity = await f.deviceIdentity()
    const executions = new AgentExecutionsService(f.deps)
    await f.automations.tick({ userId: f.actor.userId })
    await flushBackground()
    expect(await f.runs()).toMatchObject([
      { id: saved.runs[0]!.id, status: 'running', source: source('34') },
    ])
    const claimed = when === '领取后' ? (await executions.claim(identity)).claim : null
    if (when === '领取后') expect(claimed).not.toBeNull()

    f.lockAssignment()
    await expect(new AgentAutomationSources(f.deps).sync(f.actor.userId)).resolves.toEqual([])
    expect(await f.runs()).toMatchObject([{ latestSnapshot: { lockedForUser: true } }])
    if (claimed) {
      const result = await executions.renew(identity, claimed.execution.id, claimed.attemptId)
      expect(result.control).toBe('stop')
    } else {
      expect((await executions.claim(identity)).claim).toBeNull()
    }
    expect(f.counts().calls).toBe(1)
  })
  it('工作区不可用、设备撤销或额度不足时保留等待原因，不请求学校开工核验', async () => {
    const f = await setup()
    await f.create()
    await f.courses.record(f.actor.userId, '527', [course], [assignment('34'), assignment('37')])
    const deviceId = f.definition.executionTarget.deviceId
    const available = (value: boolean) =>
      testDb
        .update(agentDevices)
        .set({
          capabilities: sql`jsonb_set(capabilities, '{workspaces,0,available}', to_jsonb(${value}::boolean))`,
        })
        .where(eq(agentDevices.id, deviceId))
    const tick = async () => {
      await f.automations.tick({ userId: f.actor.userId })
      await flushBackground()
    }
    const waiting = async () => (await f.runs()).filter((run) => run.status === 'waiting')

    await available(false)
    await tick()
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
    expect(await waiting()).toMatchObject([
      { reason: '等待工作区可达且权限与原授权一致' },
      { reason: '等待工作区可达且权限与原授权一致' },
    ])

    await available(true)
    await f.online()
    await tick()
    await tick()
    // 开工前读取一次，进入任务后再核验一次；未开工的第二份作业不读取。
    expect(f.counts()).toEqual({ calls: 1, schoolCalls: 2 })
    expect(await waiting()).toMatchObject([
      { reason: '本周期启动额度已用尽，等待下一周期；未调用模型' },
    ])

    await new AgentDevicesService(f.deps).revoke(f.actor.userId, deviceId)
    await tick()
    expect(await waiting()).toMatchObject([{ reason: '指定设备绑定已撤销，等待修订规则' }])
    expect(f.counts()).toEqual({ calls: 1, schoolCalls: 2 })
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
            // 让当前时间落在第二周期中段，避免宿主与数据库的时钟差让断言踩到周期边界。
            startsAt: new Date(Date.now() - 5_400_000).toISOString(),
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
