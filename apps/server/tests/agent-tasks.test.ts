import type { AgentTask } from '@tm/shared/contracts'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { asSchema } from 'ai'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { agentTaskResponseSchema, type EventCommand } from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import { agentTasks, events } from '../src/db/schema.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { createWriteTools } from '../src/services/agent/writeTools.js'
import { CredentialsService } from '../src/services/credentials.js'
import { EventsService } from '../src/services/events.js'
import { applyEventCommands, commitEventPlan, loadEventPlan } from '../src/services/events/store.js'
import { businessValue } from '../src/services/events/plan.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

type Reply = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
const response = (content: Reply['content'], finish: 'stop' | 'tool-calls' = 'stop'): Reply => ({
  content,
  finishReason: { unified: finish, raw: finish },
  warnings: [],
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 7, text: 7, reasoning: 0 },
  },
})
const final = () =>
  response([{ type: 'text', text: '已根据要求形成安排清单，保存情况请查看任务实际状态。' }])
const propose = (actions: unknown[], intent = 'execute') =>
  response(
    [
      {
        type: 'tool-call',
        toolCallId: randomUUID(),
        toolName: 'set_event_plan',
        input: JSON.stringify({ intent, actions }),
      },
    ],
    'tool-calls',
  )
const create = (key: string, extra: Record<string, unknown> = {}) => ({
  kind: 'create',
  key,
  input: { title: key, startAt: '2026-11-09T02:00:00.000Z', durationMin: 60, ...extra },
})

describe('Agent 日程工具参数协议', () => {
  const schema = asSchema(
    createWriteTools(makeTestDeps(), randomUUID(), vi.fn(), vi.fn()).set_event_plan.inputSchema,
  )

  it('序列化复用重复结构，保留全部操作分支与可选字段语义', async () => {
    const json = await schema.jsonSchema
    expect(JSON.stringify(json)).toContain('"$ref":"#/definitions/')
    const actions = [
      create('重复日程', { recurrence: { frequency: 'WEEKLY', weekdays: ['MO'], count: 3 } }),
      { kind: 'update', id: randomUUID(), input: { title: '改名' } },
      { kind: 'delete', id: randomUUID() },
      {
        kind: 'patch_occurrence',
        id: randomUUID(),
        input: { recurrenceAt: '2026-11-09T02:00:00Z', cancelled: true },
      },
      { kind: 'reset_occurrence', id: randomUUID(), recurrenceAt: '2026-11-09T02:00:00Z' },
    ]
    const result = await schema.validate!({ intent: 'preview', actions })
    expect(result.success).toBe(true)
    if (!result.success) throw result.error
    expect(result.value.actions).toEqual(actions)
  })

  it('引用表示仍拒绝缺失、非法及额外字段', async () => {
    const invalid = [
      { actions: [create('缺少意图')] },
      { intent: 'preview', actions: [] },
      {
        intent: 'preview',
        actions: [create('次数非法', { recurrence: { frequency: 'WEEKLY', count: 0 } })],
      },
      { intent: 'preview', actions: [create('额外字段', { unexpected: true })] },
      { intent: 'preview', actions: [create('合法')], unexpected: true },
      { intent: 'preview', actions: [{ kind: 'delete', id: '非UUID' }] },
    ]
    for (const input of invalid) expect((await schema.validate!(input)).success).toBe(false)
  })

  it('三类事项的所有旧对象操作均保留UUID约束，引用可完整解析', async () => {
    const json = (await schema.jsonSchema) as Record<string, any>
    const resolve = (value: any): any =>
      value.$ref
        ? resolve(
            value.$ref
              .slice(2)
              .split('/')
              .reduce((node: any, key: string) => node[key], json),
          )
        : value
    const branches = resolve(json.properties.actions.items).anyOf
    const ids = branches.filter((branch: any) => branch.properties.id)
    expect(ids).toHaveLength(8)
    const expected = resolve(ids[0].properties.id)
    expect(expected).toMatchObject({ type: 'string', format: 'uuid' })
    for (const branch of ids) {
      expect(resolve(branch.properties.id)).toEqual(expected)
      const entity = branch.properties.entity?.const
      const kind = branch.properties.kind.const
      const action = {
        ...(entity ? { entity } : {}),
        kind,
        id: randomUUID(),
        ...(kind === 'update' ? { input: { title: '新标题' } } : {}),
        ...(kind === 'patch_occurrence'
          ? { input: { recurrenceAt: '2026-11-09T02:00:00Z', cancelled: true } }
          : {}),
        ...(kind === 'reset_occurrence' ? { recurrenceAt: '2026-11-09T02:00:00Z' } : {}),
      }
      expect((await schema.validate!({ intent: 'preview', actions: [action] })).success).toBe(true)
      expect(
        (await schema.validate!({ intent: 'preview', actions: [{ ...action, id: '错误ID' }] }))
          .success,
      ).toBe(false)
    }
  })
})

describe.skipIf(!hasDatabase)('Agent 日程任务：真实数据库与模型协议替身', () => {
  const actors: TestActor[] = []
  let actor: TestActor
  let other: TestActor
  beforeAll(async () => {
    actor = await createTestActor(testDb)
    other = await createTestActor(testDb)
    actors.push(actor, other)
    const credentials = new CredentialsService(makeTestDeps())
    for (const user of actors)
      await credentials.putAi(user.userId, { apiKey: 'agent-task-test-key-not-real' })
  })
  afterAll(async () => {
    for (const user of actors) await deleteTestActor(user)
  })
  const rows = () => testDb.select().from(events).where(eq(events.userId, actor.userId))
  const alive = async () => (await rows()).filter((row) => row.deletedAt === null)
  const depsFor = (replies: Reply[]) => ({
    ...makeTestDeps(),
    agentModel: new MockLanguageModelV4({ doGenerate: replies }),
  })
  const request = (message: string, mode: 'preview' | 'execute' = 'execute') => ({
    requestId: randomUUID(),
    message,
    mode,
  })

  it('复杂重复生成真实日期，预览完全不写业务数据；补充要求后统一执行', async () => {
    const actions = [
      create('高数复习', {
        startAt: '2026-11-09T12:00:00.000Z',
        durationMin: 90,
        recurrence: {
          frequency: 'WEEKLY',
          weekdays: ['MO', 'WE'],
          untilDate: '2026-12-16',
          excludeDates: ['2026-11-23', '2026-11-25'],
        },
      }),
    ]
    const service = new AgentTasksService(
      depsFor([propose(actions, 'preview'), final(), propose(actions), final()]),
    )
    const before = (await rows()).map(businessValue)
    const input = request(
      '先看11月9日至12月16日每周一三20点高数复习，11月23日至29日除外',
      'preview',
    )
    const preview = await service.start(actor.userId, input)
    expect(preview.status).toBe('preview')
    expect(preview.committedAt).toBeNull()
    expect((await rows()).map(businessValue)).toEqual(before)
    const result = await service.continue(actor.userId, preview.id, request('就按这份方案执行'))
    expect(result.status).toBe('verified')
    const sourceId = result.changedEventIds[0]!
    const occurrences = await new EventsService(makeTestDeps()).listInstances(actor.userId, {
      from: new Date('2026-11-09'),
      to: new Date('2026-12-17'),
    })
    expect(occurrences.filter((event) => event.sourceEventId === sourceId)).toHaveLength(10)
    expect(eventChanges(result)[0]?.after.event.rrule).toContain(
      'EXDATE:20261123T120000Z,20261125T120000Z',
    )
    expect((await new AgentTasksService(makeTestDeps()).get(actor.userId, preview.id)).status).toBe(
      'verified',
    )
    expect((await service.start(actor.userId, input)).status).toBe('verified')
    expect((await service.continue(actor.userId, preview.id, input)).status).toBe('verified')
  })

  it('预览边界双重生效：执行模式中的预览意图、预览模式中的执行提议都不写入', async () => {
    const before = (await rows()).map(businessValue)
    for (const [mode, intent] of [
      ['execute', 'preview'],
      ['preview', 'execute'],
    ] as const) {
      const service = new AgentTasksService(depsFor([propose([create('只预览')], intent), final()]))
      expect((await service.start(actor.userId, request('先给我看看', mode))).status).toBe(
        'preview',
      )
    }
    expect((await rows()).map(businessValue)).toEqual(before)
  })

  it('重复请求不会再次调用模型或重复创建，实际状态可在新服务实例中读取', async () => {
    let count = 0
    const model = new MockLanguageModelV4({
      doGenerate: async () => (++count === 1 ? propose([create('幂等日程')]) : final()),
    })
    const deps = { ...makeTestDeps(), agentModel: model }
    const input = request('创建幂等日程')
    const first = await new AgentTasksService(deps).start(actor.userId, input)
    const second = await new AgentTasksService(deps).start(actor.userId, input)
    expect(first.status).toBe('verified')
    expect(second.changedEventIds).toEqual(first.changedEventIds)
    expect(count).toBe(2)
    expect((await alive()).filter((row) => row.title === '幂等日程')).toHaveLength(1)
    await expect(
      new AgentTasksService(deps).start(actor.userId, { ...input, message: '不同内容' }),
    ).rejects.toThrow('请求标识')
  })

  it('新系列与准备在同一份清单内建立关联，撤销覆盖全部本次创建且可重复查看', async () => {
    const service = new AgentTasksService(
      depsFor([
        propose([
          create('父日程'),
          create('准备', {
            type: 'preparation',
            parentEventId: '父日程',
            startAt: '2026-11-09T01:00:00.000Z',
          }),
        ]),
        final(),
      ]),
    )
    const task = await service.start(actor.userId, request('创建父日程和准备'))
    expect(task.status).toBe('verified')
    expect(
      eventChanges(task).find((change) => change.after.event.type === 'preparation')?.after.event
        .parentEventId,
    ).toBe(task.plan?.[0]?.id)
    expect((await service.undo(actor.userId, task.id)).status).toBe('undone')
    expect((await service.undo(actor.userId, task.id)).status).toBe('undone')
    const left = (await alive()).filter((row) => task.changedEventIds.includes(row.id))
    expect(left).toHaveLength(0)
  })

  it('后加的准备不能随撤销父日程一起丢失，整次撤销被明确拒绝', async () => {
    const service = new AgentTasksService(depsFor([propose([create('稍后增加准备的父')]), final()]))
    const task = await service.start(actor.userId, request('创建日程'))
    const parent = task.changedEventIds[0]!
    const prep = await new EventsService(makeTestDeps()).create(actor.userId, {
      title: '后来新增的准备',
      type: 'preparation',
      parentEventId: parent,
      startAt: '2026-11-09T00:00:00.000Z',
      durationMin: 30,
    })
    await expect(service.undo(actor.userId, task.id)).rejects.toThrow('本次之后新增的准备')
    expect((await new EventsService(makeTestDeps()).getRow(actor.userId, prep.id)).title).toBe(
      '后来新增的准备',
    )
    expect((await service.get(actor.userId, task.id)).status).toBe('verified')
  })

  it('单次11点、整系列10点、EXDATE及独立RDATE保持语义；撤销恢复实际前值', async () => {
    const eventsService = new EventsService(makeTestDeps())
    const source = await eventsService.create(actor.userId, {
      title: '混合重复',
      startAt: '2026-11-02T01:00:00.000Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4\nEXDATE:20261116T010000Z\nRDATE:20261112T090000Z',
    })
    await eventsService.patchOccurrence(actor.userId, source.id, {
      recurrenceAt: '2026-11-09T01:00:00.000Z',
      clientUpdatedAt: source.updatedAt,
      startAt: '2026-11-09T03:00:00.000Z',
      durationMin: 60,
    })
    const before = (await rows())
      .filter((row) => row.id === source.id || row.seriesId === source.id)
      .map(businessValue)
      .sort()
    const service = new AgentTasksService(
      depsFor([
        propose([
          { kind: 'update', id: source.id, input: { startAt: '2026-11-02T02:00:00.000Z' } },
        ]),
        final(),
      ]),
    )
    const task = await service.start(actor.userId, request('把整个系列改10点，保留单独调整'))
    expect(task.status).toBe('verified')
    const result = (
      await eventsService.listInstances(actor.userId, {
        from: new Date('2026-11-01'),
        to: new Date('2026-11-30'),
      })
    ).filter((event) => event.sourceEventId === source.id)
    expect(result.map((event) => event.startAt)).toEqual([
      '2026-11-02T02:00:00.000Z',
      '2026-11-09T03:00:00.000Z',
      '2026-11-12T09:00:00.000Z',
      '2026-11-23T02:00:00.000Z',
    ])
    await service.undo(actor.userId, task.id)
    expect(
      (await rows())
        .filter((row) => row.id === source.id || row.seriesId === source.id)
        .map(businessValue)
        .sort(),
    ).toEqual(before)
  })

  it('撤销系列改时不能让后来新增的单次准备失去对应发生', async () => {
    const eventService = new EventsService(makeTestDeps())
    const source = await eventService.create(actor.userId, {
      title: '后加准备的系列',
      startAt: '2026-11-02T01:00:00.000Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=3',
    })
    const service = new AgentTasksService(
      depsFor([
        propose([
          { kind: 'update', id: source.id, input: { startAt: '2026-11-02T02:00:00.000Z' } },
        ]),
        final(),
      ]),
    )
    const task = await service.start(actor.userId, request('整系列改10点'))
    expect(task.status).toBe('verified')
    const prep = await eventService.create(actor.userId, {
      title: '后来为10点那次准备',
      type: 'preparation',
      parentEventId: source.id,
      startAt: '2026-11-09T00:00:00.000Z',
      durationMin: 60,
      forOccurrenceAt: '2026-11-09T02:00:00.000Z',
    })
    await expect(service.undo(actor.userId, task.id)).rejects.toThrow('准备时段失去对应发生')
    expect((await eventService.getRow(actor.userId, source.id)).startAt).toBe(
      '2026-11-02T02:00:00.000Z',
    )
    expect((await eventService.getRow(actor.userId, prep.id)).forOccurrenceAt).toBe(
      '2026-11-09T02:00:00.000Z',
    )
  })

  it('取消、恢复、撤销单次调整均使用同一业务能力，取消项不占用时间', async () => {
    const eventsService = new EventsService(makeTestDeps())
    const source = await eventsService.create(actor.userId, {
      title: '可取消系列',
      startAt: '2026-11-02T01:00:00.000Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2',
    })
    const anchor = '2026-11-09T01:00:00.000Z'
    for (const cancelled of [true, false]) {
      const service = new AgentTasksService(
        depsFor([
          propose([
            { kind: 'patch_occurrence', id: source.id, input: { recurrenceAt: anchor, cancelled } },
          ]),
          final(),
        ]),
      )
      const task = await service.start(
        actor.userId,
        request(cancelled ? '取消这一次' : '恢复这一次'),
      )
      expect(task.status).toBe('verified')
      expect(eventChanges(task)[0]?.after.cancelled).toBe(cancelled)
      const busy = await eventsService.listBusyWindows(actor.userId, {
        from: new Date(anchor),
        to: new Date('2026-11-09T02:00:00.000Z'),
      })
      expect(busy.some((item) => item.sourceEventId === source.id)).toBe(!cancelled)
    }
    const reset = new AgentTasksService(
      depsFor([
        propose([{ kind: 'reset_occurrence', id: source.id, recurrenceAt: anchor }]),
        final(),
      ]),
    )
    const resetTask = await reset.start(actor.userId, request('撤销这次单独调整'))
    expect(resetTask.status).toBe('verified')
    expect(resetTask.changes[0]?.after.deleted).toBe(true)
  })

  it('删除系列的例外、准备与例外下的准备一起删除；撤销完整恢复', async () => {
    const eventsService = new EventsService(makeTestDeps())
    const source = await eventsService.create(actor.userId, {
      title: '级联父',
      startAt: '2026-11-02T01:00:00.000Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=2',
    })
    const exception = await eventsService.patchOccurrence(actor.userId, source.id, {
      recurrenceAt: '2026-11-09T01:00:00.000Z',
      clientUpdatedAt: source.updatedAt,
      title: '单次',
    })
    const prep = await eventsService.create(actor.userId, {
      title: '单次下的准备',
      type: 'preparation',
      parentEventId: exception.id,
      startAt: '2026-11-09T00:00:00.000Z',
      durationMin: 30,
    })
    const ids = [source.id, exception.id, prep.id]
    const before = (await rows())
      .filter((row) => ids.includes(row.id))
      .map(businessValue)
      .sort()
    const service = new AgentTasksService(
      depsFor([propose([{ kind: 'delete', id: source.id }]), final()]),
    )
    const task = await service.start(actor.userId, request('删除整个系列'))
    expect(task.status).toBe('verified')
    expect(new Set(task.changedEventIds)).toEqual(new Set(ids))
    expect((await alive()).filter((row) => ids.includes(row.id))).toHaveLength(0)
    await service.undo(actor.userId, task.id)
    expect(
      (await rows())
        .filter((row) => ids.includes(row.id))
        .map(businessValue)
        .sort(),
    ).toEqual(before)
  })

  it('批量中一项非法或属于别人，前面的合法创建也不保存', async () => {
    const foreign = await new EventsService(makeTestDeps()).create(other.userId, {
      title: '别人日程',
    })
    const before = (await rows()).map(businessValue)
    const service = new AgentTasksService(
      depsFor([propose([create('不应留下'), { kind: 'delete', id: foreign.id }]), final()]),
    )
    const task = await service.start(actor.userId, request('批量操作'))
    expect(task.status).toBe('needs_input')
    expect(task.activity.some((entry) => entry.kind === 'tool_failed')).toBe(true)
    expect(task.committedAt).toBeNull()
    expect((await rows()).map(businessValue)).toEqual(before)
    expect((await new EventsService(makeTestDeps()).getRow(other.userId, foreign.id)).title).toBe(
      '别人日程',
    )
    await expect(service.get(other.userId, task.id)).rejects.toThrow('不存在或无权')
  })

  it('修改频率导致单次调整失配时整组不保存，不能自行按次数配对', async () => {
    const eventService = new EventsService(makeTestDeps())
    const source = await eventService.create(actor.userId, {
      title: '要保留单次的系列',
      startAt: '2026-11-02T01:00:00.000Z',
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3',
    })
    await eventService.patchOccurrence(actor.userId, source.id, {
      recurrenceAt: '2026-11-09T01:00:00.000Z',
      clientUpdatedAt: source.updatedAt,
      startAt: '2026-11-09T03:00:00.000Z',
    })
    const before = (await rows()).map(businessValue)
    const service = new AgentTasksService(
      depsFor([
        propose([
          create('前半项也不能保存'),
          {
            kind: 'update',
            id: source.id,
            input: {
              startAt: '2026-11-04T01:00:00.000Z',
              recurrence: { frequency: 'WEEKLY', weekdays: ['WE'], count: 3 },
            },
          },
        ]),
        final(),
      ]),
    )
    const task = await service.start(actor.userId, request('改成周三'))
    expect(task.status).toBe('needs_input')
    expect(JSON.stringify(task.activity.filter((entry) => entry.kind === 'tool_failed'))).toContain(
      '先明确如何保留',
    )
    expect(task.committedAt).toBeNull()
    expect((await rows()).map(businessValue)).toEqual(before)
  })

  it('批量只改选中的事项，撤销不触碰后来新增的无关事项', async () => {
    const eventService = new EventsService(makeTestDeps())
    const selected = await eventService.create(actor.userId, {
      title: '选中的英语复习',
      startAt: '2026-11-10T01:00:00.000Z',
      durationMin: 60,
    })
    const excluded = await eventService.create(actor.userId, {
      title: '不能改的课程',
      startAt: '2026-11-10T03:00:00.000Z',
      durationMin: 60,
    })
    const service = new AgentTasksService(
      depsFor([
        propose([
          { kind: 'update', id: selected.id, input: { startAt: '2026-11-10T01:30:00.000Z' } },
          create('同时新增的英语复习'),
        ]),
        final(),
      ]),
    )
    const task = await service.start(actor.userId, request('只调整英语复习'))
    expect(task.status).toBe('verified')
    expect(task.changedEventIds).not.toContain(excluded.id)
    const later = await eventService.create(actor.userId, { title: '后来单独新增的事项' })
    await service.undo(actor.userId, task.id)
    expect((await eventService.getRow(actor.userId, selected.id)).startAt).toBe(selected.startAt)
    expect(await eventService.getRow(actor.userId, excluded.id)).toEqual(excluded)
    expect(await eventService.getRow(actor.userId, later.id)).toEqual(later)
  })

  it('数据库拒绝尾部语句时，前面全部日程和任务记录一起回滚', async () => {
    const input = request('原子事务故障')
    await testDb.insert(agentTasks).values({
      id: input.requestId,
      userId: actor.userId,
      status: 'running',
      mode: 'execute',
      messages: [],
    })
    const before = (await rows()).map(businessValue)
    const { plan, snapshot } = await loadEventPlan(makeTestDeps(), actor.userId)
    const command: EventCommand = {
      kind: 'create',
      id: randomUUID(),
      input: { title: '事务中途失败', startAt: '2026-11-09T02:00:00.000Z', durationMin: 60 },
    }
    plan.apply(command)
    await expect(
      commitEventPlan(makeTestDeps(), actor.userId, snapshot, plan, {
        tail: [
          sql`update ${agentTasks} set status = 'verification_pending', committed_at = now() where user_id = ${actor.userId}::uuid and id = ${input.requestId}::uuid`,
          sql`select 1 / 0`,
        ],
      }),
    ).rejects.toThrow()
    expect((await rows()).map(businessValue)).toEqual(before)
    const [row] = await testDb
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, actor.userId), eq(agentTasks.id, input.requestId)))
    expect(row?.status).toBe('running')
    expect(row?.committedAt).toBeNull()
  })

  it('规划之后模型服务报错不会保存；没有有效清单时反馈工具错误但不写入', async () => {
    let count = 0
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (++count === 1) return propose([create('总结失败不保存')])
        throw new Error('测试：模型总结失败')
      },
    })
    const service = new AgentTasksService({ ...makeTestDeps(), agentModel: model })
    const task = await service.start(actor.userId, request('创建一条'))
    expect(task.status).toBe('failed')
    expect(task.error).toContain('模型总结失败')
    expect((await alive()).some((row) => row.title === '总结失败不保存')).toBe(false)
    const invalid = new AgentTasksService(
      depsFor([propose([{ kind: 'create', input: {} }]), final()]),
    )
    const invalidTask = await invalid.start(actor.userId, request('非法参数'))
    expect(invalidTask.status).toBe('needs_input')
    expect(invalidTask.committedAt).toBeNull()
    expect(invalidTask.activity.some((entry) => entry.kind === 'tool_failed')).toBe(true)
  })

  it('变更清单业务校验失败可修正，最终只原子保存修正后的完整清单', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        propose([
          create('失败候选不能保存', {
            recurrence: { frequency: 'WEEKLY', count: 2, untilDate: '2026-12-20' },
          }),
        ]),
        propose([create('修正后原子保存')]),
        final(),
      ],
    })
    const service = new AgentTasksService({ ...makeTestDeps(), agentModel: model })
    const task = await service.start(actor.userId, request('创建安排'))
    expect(task.status).toBe('verified')
    expect(task.changedEventIds).toHaveLength(1)
    expect((await alive()).some((row) => row.title === '失败候选不能保存')).toBe(false)
    expect((await alive()).filter((row) => row.title === '修正后原子保存')).toHaveLength(1)
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('次数和结束日期请只给一种')
    expect((await service.undo(actor.userId, task.id)).status).toBe('undone')
  })

  it('工具出错会使先前成功清单失效，模型未重新提供清单时不误保存旧方案', async () => {
    const before = (await rows()).map(businessValue).sort()
    for (const failure of [
      propose([
        create('非法修订', {
          recurrence: { frequency: 'WEEKLY', count: 2, untilDate: '2026-12-20' },
        }),
      ]),
      response(
        [{ type: 'tool-call', toolCallId: randomUUID(), toolName: 'unknown_tool', input: '{}' }],
        'tool-calls',
      ),
    ]) {
      const service = new AgentTasksService(
        depsFor([propose([create('过时方案不得保存')]), failure, final()]),
      )
      const task = await service.start(actor.userId, request('创建安排'))
      expect(task.status).toBe('needs_input')
      expect(task.plan).toBeNull()
      expect(task.committedAt).toBeNull()
    }
    expect((await rows()).map(businessValue).sort()).toEqual(before)
  })

  it('纠错后重新预览以最后一份完整清单为准，审批精确保存该清单', async () => {
    const service = new AgentTasksService(
      depsFor([
        propose([create('旧预览不能保存')], 'preview'),
        propose(
          [
            create('无效修订', {
              recurrence: { frequency: 'WEEKLY', count: 2, untilDate: '2026-12-20' },
            }),
          ],
          'preview',
        ),
        propose([create('最终修订预览')], 'preview'),
        final(),
      ]),
    )
    const preview = await service.start(actor.userId, request('先看方案', 'preview'))
    expect(preview.status).toBe('preview')
    expect(
      preview.preview?.filter((item) => 'event' in item).map((item) => item.event.title),
    ).toEqual(['最终修订预览'])
    const saved = await service.apply(actor.userId, preview.id, preview.updatedAt)
    expect(saved.status).toBe('verified')
    expect(eventChanges(saved).map((item) => item.after.event.title)).toEqual(['最终修订预览'])
    expect((await alive()).some((row) => row.title === '旧预览不能保存')).toBe(false)
    expect((await service.undo(actor.userId, saved.id)).status).toBe('undone')
  })

  it('提交后回读失败明确保留待核验状态；再次查看只回读，不再创建', async () => {
    const service = new AgentTasksService(depsFor([propose([create('待核验日程')]), final()]))
    const task = await service.start(actor.userId, request('创建'))
    await testDb
      .update(agentTasks)
      .set({ status: 'verification_pending' })
      .where(and(eq(agentTasks.userId, actor.userId), eq(agentTasks.id, task.id)))
    const brokenDb = new Proxy(testDb, {
      get(target, key, receiver) {
        if (key !== 'select') return Reflect.get(target, key, receiver)
        return (...args: unknown[]) =>
          new Proxy(Reflect.apply(target.select, target, args), {
            get(builder, property, inner) {
              if (property !== 'from') return Reflect.get(builder, property, inner)
              return (table: unknown) => {
                if (table === events) throw new Error('测试：回读连接失败')
                return builder.from(table)
              }
            },
          })
      },
    })
    const pending = await new AgentTasksService({ ...makeTestDeps(), db: brokenDb }).get(
      actor.userId,
      task.id,
    )
    expect(pending.status).toBe('verification_pending')
    expect(pending.committedAt).not.toBeNull()
    expect(pending.error).toContain('回读连接失败')
    expect((await service.get(actor.userId, task.id)).status).toBe('verified')
    expect((await alive()).filter((row) => row.title === '待核验日程')).toHaveLength(1)
  })

  it('停止会中止模型且不保存；已经提交的任务保持真实结果', async () => {
    let enter!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        enter()
        await new Promise<void>((_resolve, reject) => {
          options.abortSignal!.addEventListener('abort', () => reject(new Error('已停止模型')), {
            once: true,
          })
        })
        return final()
      },
    })
    const service = new AgentTasksService({ ...makeTestDeps(), agentModel: model })
    const input = request('准备停止')
    const running = service.start(actor.userId, input)
    await entered
    const stopped = await service.stop(actor.userId, input.requestId)
    expect(stopped.status).toBe('stopped')
    expect(stopped.committedAt).toBeNull()
    expect((await running).status).toBe('stopped')
    const completed = new AgentTasksService(depsFor([propose([create('停止前已提交')]), final()]))
    const task = await completed.start(actor.userId, request('创建'))
    expect((await completed.stop(actor.userId, task.id)).status).toBe('verified')
  })

  it('正常多步任务超过旧的两分钟租约仍可轮询，结束后保留真实结果', async () => {
    let enter!: () => void
    let finish!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const released = new Promise<void>((resolve) => {
      finish = resolve
    })
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        enter()
        await released
        return final()
      },
    })
    const service = new AgentTasksService({ ...makeTestDeps(), agentModel: model })
    const input = request('正常查询，不修改日程')
    const running = service.start(actor.userId, input)
    await entered
    try {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now() + 130_000)
      expect((await service.get(actor.userId, input.requestId)).status).toBe('running')
    } finally {
      vi.useRealTimers()
      finish()
      await running
    }
    expect((await running).status).toBe('needs_input')
    expect((await running).committedAt).toBeNull()
  })

  it('进程中断留下持久状态，不会因读取任务而自动补写', async () => {
    const input = request('模拟中断')
    await testDb.insert(agentTasks).values({
      id: input.requestId,
      userId: actor.userId,
      status: 'running',
      mode: 'execute',
      messages: [{ requestId: input.requestId, role: 'user', text: input.message }],
      runExpiresAt: new Date(Date.now() - 1000),
      runToken: randomUUID(),
    })
    const before = (await rows()).map(businessValue)
    const service = new AgentTasksService(makeTestDeps())
    expect((await service.get(actor.userId, input.requestId)).status).toBe('interrupted')
    expect((await rows()).map(businessValue)).toEqual(before)
  })

  it('HTTP 身份、任务契约与撤销真实贯通，未登录及他人访问被拒绝', async () => {
    const app = createApp(depsFor([propose([create('HTTP真实变更')]), final()]))
    const body = request('创建HTTP日程')
    const result = await app.request('/api/v1/agent/tasks', {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify(body),
    })
    expect(result.status).toBe(200)
    const { task } = agentTaskResponseSchema.parse(await result.json())
    expect(task.status).toBe('verified')
    expect(
      (await app.request(`/api/v1/agent/tasks/${task.id}`, { headers: other.headers })).status,
    ).toBe(404)
    expect((await app.request(`/api/v1/agent/tasks/${task.id}`)).status).toBe(401)
    const undone = await app.request(`/api/v1/agent/tasks/${task.id}/undo`, {
      method: 'POST',
      headers: actor.headers,
    })
    expect(agentTaskResponseSchema.parse(await undone.json()).task.status).toBe('undone')
  })

  it('共享批量入口也拒绝非法准备，不保存前面已规划的日程', async () => {
    const before = (await rows()).map(businessValue)
    await expect(
      applyEventCommands(makeTestDeps(), actor.userId, [
        { kind: 'create', id: randomUUID(), input: { title: '批量第一条' } },
        { kind: 'create', id: randomUUID(), input: { title: '孤立准备', type: 'preparation' } },
      ]),
    ).rejects.toThrow('准备时段必须指定父')
    expect((await rows()).map(businessValue)).toEqual(before)
    expect(
      (
        await testDb
          .select()
          .from(events)
          .where(and(eq(events.userId, other.userId), isNull(events.deletedAt)))
      ).length,
    ).toBeGreaterThan(0)
  })
})

function eventChanges(task: AgentTask) {
  return task.changes.filter(
    (change): change is Extract<AgentTask['changes'][number], { after: { event: unknown } }> =>
      'event' in change.after,
  )
}
