import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { eq, sql } from 'drizzle-orm'
import { agentTaskSchema, itemCommandSchema } from '@tm/shared/contracts'
import { events, tasks, goals } from '../src/db/schema.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { CredentialsService } from '../src/services/credentials.js'
import { TasksService } from '../src/services/tasks.js'
import { GoalsService } from '../src/services/goals.js'
import { EventsService } from '../src/services/events.js'
import { loadItemPlan, commitItemPlan } from '../src/services/items/store.js'
import { createWriteTools } from '../src/services/agent/writeTools.js'
import { itemValue } from '../src/services/items/plan.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
const reply = (content: Reply['content'], finish: 'stop' | 'tool-calls' = 'stop'): Reply => ({
  content,
  finishReason: { unified: finish, raw: finish },
  warnings: [],
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 7, text: 7, reasoning: 0 },
  },
})
const serviceFor = (actions: unknown[], intent = 'execute') =>
  new AgentTasksService({
    ...makeTestDeps(),
    agentModel: new MockLanguageModelV4({
      doGenerate: [
        reply(
          [
            {
              type: 'tool-call',
              toolCallId: randomUUID(),
              toolName: 'set_event_plan',
              input: JSON.stringify({ actions, intent }),
            },
          ],
          'tool-calls',
        ),
        reply([{ type: 'text', text: '已核对本轮事项。' }]),
      ],
    }),
  })
const input = (mode: 'preview' | 'execute' = 'execute') => ({
  requestId: randomUUID(),
  message: '按要求处理本轮事项',
  mode,
})

describe('三类事项契约兼容', () => {
  it('旧日程删除保持原形，新类别删除不被误读为日程', () => {
    const base = { kind: 'delete', id: randomUUID(), clientUpdatedAt: new Date().toISOString() }
    expect(itemCommandSchema.parse(base)).toEqual(base)
    for (const entity of ['task', 'goal'])
      expect(itemCommandSchema.parse({ ...base, entity })).toEqual({ ...base, entity })
    expect(itemCommandSchema.safeParse({ ...base, entity: 'unknown' }).success).toBe(false)
  })
})

describe.skipIf(!hasDatabase)('Agent 混合事项真实数据库', () => {
  const actors: TestActor[] = []
  let actor: TestActor
  let other: TestActor
  beforeAll(async () => {
    actor = await createTestActor(testDb)
    other = await createTestActor(testDb)
    actors.push(actor, other)
    await new CredentialsService(makeTestDeps()).putAi(actor.userId, {
      apiKey: 'items-test-not-real',
    })
  })
  afterAll(async () => {
    for (const user of actors) await deleteTestActor(user)
  })
  const mixed = () => [
    { entity: 'task', kind: 'create', key: '作业', input: { title: '无截止作业' } },
    {
      entity: 'event',
      kind: 'create',
      key: '准备',
      input: {
        title: '作业准备',
        type: 'preparation',
        parentTaskId: '作业',
        startAt: '2026-11-12T02:00:00Z',
        durationMin: 60,
      },
    },
    {
      entity: 'event',
      kind: 'create',
      key: '日程',
      input: { title: '讨论', startAt: '2026-11-12T04:00:00Z', durationMin: 30 },
    },
    {
      entity: 'goal',
      kind: 'create',
      key: '目标',
      input: { title: '阅读', targetValue: 20, currentValue: 3, unit: '本' },
    },
  ]
  it('混合预览、改稿、一次保存、刷新及整轮撤销，无截止待办保留', async () => {
    const service = serviceFor(mixed(), 'preview')
    const preview = await service.start(actor.userId, input('preview'))
    expect(preview.status).toBe('preview')
    expect(preview.preview).toHaveLength(4)
    const taskItem = preview.preview!.find((item) => 'task' in item)!
    expect('task' in taskItem && taskItem.task.deadline).toBeNull()
    const plan = preview.plan!.map((command) =>
      'entity' in command && command.entity === 'task' && command.kind === 'create'
        ? { ...command, input: { ...command.input, title: '改稿作业' } }
        : command,
    )
    const revised = await service.revise(actor.userId, preview.id, {
      plan,
      clientUpdatedAt: preview.updatedAt,
    })
    const saved = agentTaskSchema.parse(
      await service.apply(actor.userId, revised.id, revised.updatedAt),
    )
    expect(saved.status).toBe('verified')
    expect(saved.changes).toHaveLength(4)
    expect(saved.changedEventIds).toHaveLength(2)
    expect(saved.changedItems).toHaveLength(4)
    expect(saved.changedItems?.map((item) => item.entity).sort()).toEqual([
      'event',
      'event',
      'goal',
      'task',
    ])
    const taskId = saved.changedItems!.find((item) => item.entity === 'task')!.id
    expect((await new TasksService(makeTestDeps()).getRow(actor.userId, taskId)).title).toBe(
      '改稿作业',
    )
    expect((await service.apply(actor.userId, saved.id, revised.updatedAt)).changedItems).toEqual(
      saved.changedItems,
    )
    expect((await new AgentTasksService(makeTestDeps()).get(actor.userId, saved.id)).status).toBe(
      'verified',
    )
    expect((await service.undo(actor.userId, saved.id)).status).toBe('undone')
    for (const item of saved.changedItems!) {
      const table = item.entity === 'event' ? events : item.entity === 'task' ? tasks : goals
      expect(
        (await testDb.select().from(table).where(eq(table.id, item.id)))[0]?.deletedAt,
      ).not.toBeNull()
    }
  })
  it('真实事务尾部故障回滚三类写入，不留下半份成功', async () => {
    const { plan, snapshot } = await loadItemPlan(makeTestDeps(), actor.userId)
    const taskId = randomUUID(),
      eventId = randomUUID(),
      goalId = randomUUID()
    plan.apply({ entity: 'task', kind: 'create', id: taskId, input: { title: '事务待办' } })
    plan.apply({
      kind: 'create',
      id: eventId,
      input: {
        title: '事务准备',
        type: 'preparation',
        parentTaskId: taskId,
        startAt: '2026-11-12T02:00:00Z',
        durationMin: 30,
      },
    })
    plan.apply({ entity: 'goal', kind: 'create', id: goalId, input: { title: '事务目标' } })
    await expect(
      commitItemPlan(makeTestDeps(), actor.userId, snapshot, plan, { tail: [sql`select 1 / 0`] }),
    ).rejects.toThrow()
    for (const [table, id] of [
      [tasks, taskId],
      [events, eventId],
      [goals, goalId],
    ] as const)
      expect(await testDb.select().from(table).where(eq(table.id, id))).toHaveLength(0)
  })
  it('删除来源待办级联准备系列及单次调整，撤销恢复全部真实前值', async () => {
    const [parent] = await testDb
      .insert(tasks)
      .values({
        userId: actor.userId,
        title: '学校来源',
        source: 'elearning',
        externalId: randomUUID(),
      })
      .returning()
    const eventService = new EventsService(makeTestDeps())
    const prep = await eventService.create(actor.userId, {
      title: '重复准备',
      type: 'preparation',
      parentTaskId: parent!.id,
      startAt: '2026-11-12T02:00:00Z',
      durationMin: 30,
      rrule: 'RRULE:FREQ=DAILY;COUNT=2',
    })
    await eventService.patchOccurrence(actor.userId, prep.id, {
      recurrenceAt: '2026-11-13T02:00:00Z',
      title: '单次准备',
      clientUpdatedAt: prep.updatedAt,
    })
    const before = (await loadItemPlan(makeTestDeps(), actor.userId)).plan
    const service = serviceFor([{ entity: 'task', kind: 'delete', id: parent!.id }])
    const saved = await service.start(actor.userId, input())
    expect(saved.status).toBe('verified')
    expect(saved.changes).toHaveLength(3)
    expect(saved.changes.every((change) => change.after.deleted)).toBe(true)
    expect((await service.undo(actor.userId, saved.id)).status).toBe('undone')
    const after = (await loadItemPlan(makeTestDeps(), actor.userId)).plan
    expect(itemValue(after.tasks.get(parent!.id)!)).toBe(itemValue(before.tasks.get(parent!.id)!))
    for (const row of before.events.rows.values())
      if (row.parentTaskId === parent!.id)
        expect(itemValue(after.events.rows.get(row.id)!)).toBe(itemValue(row))
  })
  it('目标增量保存确定总数，提交响应丢失后重试不会再次增加', async () => {
    const goal = await new GoalsService(makeTestDeps()).create(actor.userId, {
      title: '累计',
      targetValue: 10,
      currentValue: 2,
      unit: '次',
    })
    const service = serviceFor(
      [{ entity: 'goal', kind: 'update', id: goal.id, input: { progressDelta: 3 } }],
      'preview',
    )
    const preview = await service.start(actor.userId, input('preview'))
    expect(preview.plan).toEqual([
      {
        entity: 'goal',
        kind: 'update',
        id: goal.id,
        input: { currentValue: 5, clientUpdatedAt: goal.updatedAt },
      },
    ])
    const realBatch = testDb.batch.bind(testDb)
    const lost = vi.spyOn(testDb, 'batch').mockImplementationOnce(async (...args) => {
      await realBatch(...args)
      throw new Error('模拟提交成功后响应丢失')
    })
    try {
      expect((await service.apply(actor.userId, preview.id, preview.updatedAt)).status).toBe(
        'verified',
      )
    } finally {
      lost.mockRestore()
    }
    expect((await service.apply(actor.userId, preview.id, preview.updatedAt)).status).toBe(
      'verified',
    )
    expect(
      (await new GoalsService(makeTestDeps()).getRow(actor.userId, goal.id)).currentValue,
    ).toBe(5)
    await service.undo(actor.userId, preview.id)
    expect(
      (await new GoalsService(makeTestDeps()).getRow(actor.userId, goal.id)).currentValue,
    ).toBe(2)
  })
  it('来源修改标记保留，后续手动修改使整轮撤销失败且不部分撤销', async () => {
    const [parent] = await testDb
      .insert(tasks)
      .values({
        userId: actor.userId,
        title: '来源待办',
        source: 'elearning',
        externalId: randomUUID(),
      })
      .returning()
    const goal = await new GoalsService(makeTestDeps()).create(actor.userId, {
      title: '冲突目标',
      targetValue: 10,
    })
    const service = serviceFor([
      { entity: 'task', kind: 'update', id: parent!.id, input: { status: 'done' } },
      { entity: 'goal', kind: 'update', id: goal.id, input: { progressDelta: 2 } },
    ])
    const saved = await service.start(actor.userId, input())
    expect(saved.status).toBe('verified')
    const task = await new TasksService(makeTestDeps()).getRow(actor.userId, parent!.id)
    expect(task.status).toBe('done')
    expect(task.userModified).toBe(true)
    const current = await new GoalsService(makeTestDeps()).getRow(actor.userId, goal.id)
    await new GoalsService(makeTestDeps()).update(actor.userId, goal.id, {
      currentValue: 7,
      clientUpdatedAt: current.updatedAt,
    })
    await expect(service.undo(actor.userId, saved.id)).rejects.toThrow('后来已有更改')
    expect((await new TasksService(makeTestDeps()).getRow(actor.userId, parent!.id)).status).toBe(
      'done',
    )
  })
  it('他人待办或目标不能写入，完整工具失败不发布前半份方案', async () => {
    const task = await new TasksService(makeTestDeps()).create(other.userId, { title: '他人' })
    const goal = await new GoalsService(makeTestDeps()).create(other.userId, { title: '他人目标' })
    const setPlan = vi.fn()
    const tools = createWriteTools(makeTestDeps(), actor.userId, setPlan, () => {})
    for (const [entity, id] of [
      ['task', task.id],
      ['goal', goal.id],
    ] as const) {
      await expect(
        tools.set_event_plan.execute!(
          { intent: 'execute', actions: [mixed()[0]!, { entity, kind: 'delete', id }] } as never,
          {} as never,
        ),
      ).rejects.toThrow()
    }
    expect(setPlan).not.toHaveBeenCalled()
  })
  it('新增准备不能被旧轮撤销顺带删除', async () => {
    const service = serviceFor([mixed()[0]!])
    const saved = await service.start(actor.userId, input())
    const id = saved.changedItems!.find((item) => item.entity === 'task')!.id
    const prep = await new EventsService(makeTestDeps()).create(actor.userId, {
      title: '后来准备',
      type: 'preparation',
      parentTaskId: id,
      startAt: '2026-11-12T02:00:00Z',
      durationMin: 30,
    })
    await expect(service.undo(actor.userId, saved.id)).rejects.toThrow('父待办不存在')
    expect((await new EventsService(makeTestDeps()).getRow(actor.userId, prep.id)).title).toBe(
      '后来准备',
    )
  })
})
