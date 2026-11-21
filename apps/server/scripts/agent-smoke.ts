import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { serve } from '@hono/node-server'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import {
  agentQueryResponseSchema,
  agentTaskResponseSchema,
  aiCredentialStatusResponseSchema,
  eventResponseSchema,
  loginResponseSchema,
  listEventsResponseSchema,
  taskResponseSchema,
  agentMemoriesResponseSchema,
  agentMemorySchema,
  agentConversationSchema,
  type AgentTask,
} from '@tm/shared/contracts'
import { createApp, createDepsFromEnv } from '../src/app.js'
import {
  agentTasks,
  agentConversations,
  agentWorkItems,
  agentMemories,
  agentMemoryRevisions,
  credentials,
  events,
  sessions,
  tasks,
  users,
} from '../src/db/schema.js'
import { agentDateContext } from '../src/services/agent/readTools.js'
import { businessValue } from '../src/services/events/plan.js'

// 仅显式执行本脚本才消耗真实模型额度；密钥由调用进程临时传入，不从源码读取。
process.loadEnvFile(new URL('../../../.env', import.meta.url))
const apiKey = process.env['TIME_MANAGER_DEEPSEEK_KEY']
assert(apiKey, '缺少临时环境变量 TIME_MANAGER_DEEPSEEK_KEY')
const deps = createDepsFromEnv()
const secrets = [
  apiKey,
  deps.env.DATABASE_URL,
  deps.env.CREDENTIAL_MASTER_KEY,
  deps.env.SESSION_SECRET,
]
const redact = (value: string) =>
  secrets.reduce((text, secret) => text.replaceAll(secret, '[已隐藏凭据]'), value)
const usernames = [`agent-smoke-${randomUUID()}`, `agent-smoke-${randomUUID()}`]
const server = serve({ fetch: createApp(deps).fetch, hostname: '127.0.0.1', port: 0 })
try {
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/api/v1`
  async function request<T>(
    schema: z.ZodType<T>,
    method: string,
    path: string,
    token?: string,
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(75_000),
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}\n${raw}`)
    return schema.parse(JSON.parse(raw))
  }
  const accounts = []
  for (const username of usernames) {
    const password = randomUUID()
    secrets.push(password)
    const account = await request(loginResponseSchema, 'POST', '/auth/register', undefined, {
      username,
      password,
    })
    secrets.push(account.token)
    accounts.push(account)
  }
  const [actor, other] = accounts
  assert(actor && other)
  const saved = await request(
    aiCredentialStatusResponseSchema,
    'PUT',
    '/credentials/ai',
    actor.token,
    { apiKey },
  )
  assert.equal(saved.credential.configured, true)
  assert(!JSON.stringify(saved).includes(apiKey))

  const nextWeek = agentDateContext(deps, new Date()).ranges.nextWeek
  const monday = nextWeek.startDate
  const date = {
    year: Number(monday.slice(0, 4)),
    month: Number(monday.slice(5, 7)),
    day: Number(monday.slice(8, 10)),
  }
  const start = deps.tz.businessDayRange(date).start.getTime()
  const at = (hour: number) => new Date(start + hour * 3_600_000).toISOString()
  for (const [hour, title] of [
    [9, 'Agent冒烟上午安排'],
    [11, 'Agent冒烟中午安排'],
  ] as const) {
    await request(eventResponseSchema, 'POST', '/events', actor.token, {
      title,
      startAt: at(hour),
      durationMin: 60,
    })
  }
  const cancelled = (
    await request(eventResponseSchema, 'POST', '/events', actor.token, {
      title: 'Agent冒烟已取消课程',
      startAt: at(10),
      durationMin: 60,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=2',
    })
  ).event
  await request(eventResponseSchema, 'POST', `/events/${cancelled.id}/occurrence`, actor.token, {
    clientUpdatedAt: cancelled.updatedAt,
    recurrenceAt: at(10),
    cancelled: true,
  })
  await request(eventResponseSchema, 'POST', '/events', other.token, {
    title: '其他账号的不可见安排',
    startAt: at(10),
    durationMin: 60,
  })
  const task = (
    await request(taskResponseSchema, 'POST', '/tasks', actor.token, {
      title: 'Agent冒烟截止事项',
      deadline: at(36),
    })
  ).task

  const snapshot = async () =>
    JSON.stringify(
      await deps.db.batch([
        deps.db.select().from(events).where(eq(events.userId, actor.user.id)).orderBy(events.id),
        deps.db.select().from(tasks).where(eq(tasks.userId, actor.user.id)).orderBy(tasks.id),
      ]),
    )
  const before = await snapshot()
  if (process.argv.includes('--memory')) {
    const runs: AgentTask[] = []
    const run = async (message: string, extra: Record<string, string> = {}) => {
      const { task } = await request(agentTaskResponseSchema, 'POST', '/agent/tasks', actor.token, {
        requestId: randomUUID(),
        mode: 'preview',
        message,
        ...extra,
      })
      assert.notEqual(task.status, 'failed', task.error ?? '真实模型执行失败')
      runs.push(task)
      return task
    }
    const remembered = await run(
      '以后记住：我的报告文件名必须以“青竹”开头。这是所有课程通用的账号级命名约定，请现在保存这条长期约定。',
    )
    const memory = (
      await request(agentMemoriesResponseSchema, 'GET', '/agent/memories', actor.token)
    ).memories[0]
    assert(memory && memory.scope.kind === 'account' && memory.content?.includes('青竹'))
    assert.equal(memory.sourceTaskId, remembered.id)
    assert.equal(memory.version, 1)
    const { conversation } = await request(
      z.object({ conversation: agentConversationSchema }),
      'POST',
      '/agent/conversations',
      actor.token,
      { title: '记忆跨会话验收' },
    )
    const read = await run(
      '我之前约定报告的文件名怎么命名？请直接回答，不生成文件，也不修改约定。',
      { conversationId: conversation.id },
    )
    assert(read.result?.text.includes('青竹'), '新会话未采用账号约定')
    assert(read.memoryVersions?.some((item) => item.id === memory.id && item.version === 1))
    await run(
      '以后报告文件名前缀统一改成“赤松”，取代先前的“青竹”。请现在替代并保存原来的同一条账号命名约定。',
    )
    const schema = z.object({ memory: agentMemorySchema })
    const replaced = (await request(schema, 'GET', `/agent/memories/${memory.id}`, actor.token))
      .memory
    assert.equal(replaced.version, 2)
    assert(replaced.content?.includes('赤松'))
    await run('请忘记报告文件名前缀这条账号约定，以后不再遵循此前的前缀。')
    const forgotten = (await request(schema, 'GET', `/agent/memories/${memory.id}`, actor.token))
      .memory
    assert.equal(forgotten.version, 3)
    assert.equal(forgotten.deleted, true)
    assert.equal(forgotten.content, null)
    const after = await run('现在报告文件名前缀还有长期约定吗？只回答，不恢复或添加任何记忆。', {
      conversationId: conversation.id,
    })
    assert(!after.memoryVersions?.some((item) => item.id === memory.id))
    assert.equal(await snapshot(), before, '记忆操作改动了日程或待办')
    const draft = await run('先仅预览：明天北京时间10:00到11:00安排“Agent记忆验收讨论”，不要保存。')
    assert.equal(draft.status, 'preview')
    await run('我们聊一个无关的新话题：把一句“今天阳光很好”翻成英文。不要修改日程或长期约定。')
    const untouched = (
      await request(agentTaskResponseSchema, 'GET', `/agent/tasks/${draft.id}`, actor.token)
    ).task
    assert.equal(untouched.superseded, false)
    const revised = await run(
      '继续刚才“Agent记忆验收讨论”这件事，只把它改到明天北京时间11:00至12:00，仍仅预览，不要保存，也不要创建另一份讨论。',
    )
    assert.equal(revised.status, 'preview')
    assert.equal(revised.workItemId, draft.workItemId)
    assert.equal(revised.workRevision, 2)
    assert(revised.result?.tools.some((item) => item.name === 'continue_work_item'))
    const old = (
      await request(agentTaskResponseSchema, 'GET', `/agent/tasks/${draft.id}`, actor.token)
    ).task
    assert.equal(old.superseded, true)
    assert.equal(await snapshot(), before, '预览改动了日程或待办')
    console.log(
      redact(
        JSON.stringify({
          status: '真实模型、共享记忆与事项关联HTTP验证通过',
          checks: [
            '明确约定即时保存',
            '新会话共享记忆',
            '同条约定替代版本',
            '遗忘跨请求生效',
            '无关消息不替代草稿',
            '对话明确接续同一事项',
            '预览不写业务数据',
          ],
          runs: runs.map((task) => ({
            id: task.id,
            status: task.status,
            tools: task.result?.tools.map((item) => item.name),
            usage: task.result?.usage,
          })),
        }),
      ),
    )
  } else if (process.argv.includes('--write')) {
    const initial = {
      requestId: randomUUID(),
      mode: 'preview',
      message:
        '请先预览，暂时不要保存：2026年11月9日至12月16日，每周一、三北京时间20:00到21:30安排“Agent冒烟高数复习”，11月23日到29日整周除外。另为每次复习安排当天19:00到19:30的准备时段，准备自己重复，日期及除外范围相同，挂在这条复习系列下。只需这两个系列。',
    }
    const { task: preview } = await request(
      agentTaskResponseSchema,
      'POST',
      '/agent/tasks',
      actor.token,
      initial,
    )
    assert.equal(
      preview.status,
      'preview',
      JSON.stringify({ status: preview.status, error: preview.error }),
    )
    assert.equal(preview.committedAt, null)
    assert.equal(preview.plan?.length, 2)
    assert.equal(await snapshot(), before, '预览写入了业务数据')
    const { task: saved } = await request(
      agentTaskResponseSchema,
      'POST',
      `/agent/tasks/${preview.id}/messages`,
      actor.token,
      {
        requestId: randomUUID(),
        mode: 'execute',
        message: '按刚才两个系列及相同日期、时间、除外要求执行并保存，不要更改已有的其他安排。',
      },
    )
    assert.equal(
      saved.status,
      'verified',
      JSON.stringify({ status: saved.status, error: saved.error }),
    )
    assert(saved.committedAt)
    assert.equal(eventChanges(saved).length, 2)
    const source = eventChanges(saved).find((change) => change.after.event.type === 'event')?.after
      .event
    const prep = eventChanges(saved).find((change) => change.after.event.type === 'preparation')
      ?.after.event
    assert(source && prep)
    assert.equal(prep.parentEventId, source.id)
    assert.equal(source.durationMin, 90)
    assert.equal(prep.durationMin, 30)
    const query = new URLSearchParams({
      from: '2026-11-08T16:00:00.000Z',
      to: '2026-12-16T16:00:00.000Z',
    })
    const { instances } = await request(
      listEventsResponseSchema,
      'GET',
      `/events?${query}`,
      actor.token,
    )
    const expectedDates = [
      '2026-11-09',
      '2026-11-11',
      '2026-11-16',
      '2026-11-18',
      '2026-11-30',
      '2026-12-02',
      '2026-12-07',
      '2026-12-09',
      '2026-12-14',
      '2026-12-16',
    ]
    for (const [id, hour] of [
      [source.id, 12],
      [prep.id, 11],
    ] as const) {
      assert.deepEqual(
        instances.filter((event) => event.sourceEventId === id).map((event) => event.startAt),
        expectedDates.map((date) => `${date}T${hour}:00:00.000Z`),
      )
    }
    const retried = await request(
      agentTaskResponseSchema,
      'POST',
      '/agent/tasks',
      actor.token,
      initial,
    )
    assert.equal(retried.task.status, 'verified')
    assert.deepEqual(retried.task.changedEventIds, saved.changedEventIds)
    assert.equal(
      (await request(agentTaskResponseSchema, 'GET', `/agent/tasks/${saved.id}`, actor.token)).task
        .status,
      'verified',
    )

    const special = (
      await request(eventResponseSchema, 'POST', '/events', actor.token, {
        title: 'Agent冒烟保留单次',
        startAt: at(9),
        durationMin: 60,
        rrule: 'RRULE:FREQ=WEEKLY;COUNT=3',
      })
    ).event
    const secondStart = new Date(Date.parse(at(9)) + 7 * 86_400_000).toISOString()
    const actualEleven = new Date(Date.parse(secondStart) + 2 * 3_600_000).toISOString()
    await request(eventResponseSchema, 'POST', `/events/${special.id}/occurrence`, actor.token, {
      clientUpdatedAt: special.updatedAt,
      recurrenceAt: secondStart,
      startAt: actualEleven,
    })
    const protectedRows = await deps.db
      .select()
      .from(events)
      .where(eq(events.userId, actor.user.id))
    const protectedBefore = new Map(protectedRows.map((row) => [row.id, businessValue(row)]))
    const { task: moved } = await request(
      agentTaskResponseSchema,
      'POST',
      '/agent/tasks',
      actor.token,
      {
        requestId: randomUUID(),
        mode: 'execute',
        message: `请查询并把源日程id=${special.id}、标题“Agent冒烟保留单次”的整个系列统一改成北京时间10:00，时长和其余信息不变。此前单次改到11:00的调整须继续保留。不要改动任何其他系列。现在执行。`,
      },
    )
    assert.equal(
      moved.status,
      'verified',
      JSON.stringify({ status: moved.status, error: moved.error }),
    )
    const seriesWindow = new URLSearchParams({
      from: new Date(start).toISOString(),
      to: new Date(start + 22 * 86_400_000).toISOString(),
    })
    const readSeries = () =>
      request(listEventsResponseSchema, 'GET', `/events?${seriesWindow}`, actor.token)
    const adjusted = (await readSeries()).instances.filter(
      (event) => event.sourceEventId === special.id,
    )
    assert.deepEqual(
      adjusted.map((event) => event.startAt),
      [at(10), actualEleven, new Date(Date.parse(at(10)) + 14 * 86_400_000).toISOString()],
    )
    const { task: restored } = await request(
      agentTaskResponseSchema,
      'POST',
      `/agent/tasks/${moved.id}/undo`,
      actor.token,
    )
    assert.equal(restored.status, 'undone')
    const restoredRows = await deps.db.select().from(events).where(eq(events.userId, actor.user.id))
    for (const row of restoredRows)
      assert.equal(
        businessValue(row),
        protectedBefore.get(row.id),
        `撤销没有恢复日程 ${row.id} 的前值`,
      )
    assert.equal(
      (await request(agentTaskResponseSchema, 'POST', `/agent/tasks/${saved.id}/undo`, actor.token))
        .task.status,
      'undone',
    )
    for (const row of await deps.db.select().from(events).where(eq(events.userId, actor.user.id))) {
      if (saved.changedEventIds.includes(row.id)) assert(row.deletedAt, '撤销新建后仍有日程存活')
    }
    for (const value of [preview, saved, moved]) assert(!JSON.stringify(value).includes(apiKey))
    console.log(
      redact(
        JSON.stringify({
          status: '真实模型日程写入与HTTP、Neon验证通过',
          model: saved.result?.model,
          checks: [
            '复杂重复及除外日期',
            '准备父关联',
            '预览不写入',
            '继续执行',
            '重试不重复创建',
            '刷新回读',
            '单次11点系列10点',
            '两组修改分别完整撤销',
          ],
          usage: [preview, saved, moved].map((value) => value.result?.usage),
        }),
      ),
    )
  } else {
    const result = await request(agentQueryResponseSchema, 'POST', '/agent/query', actor.token, {
      message:
        '请使用工具查询下周一的真实安排，以及标题包含“Agent冒烟截止事项”的未完成待办及截止时间；再使用空档工具找下周一上午9点到12点之间连续60分钟的空档。请列出具体日期和时间，并说明哪些安排已取消。本次只查询，不修改任何数据。',
    })
    assert.equal(result.status, 'completed')
    const schedule = result.tools.find((t) => t.name === 'list_events')
    const free = result.tools.find((t) => t.name === 'find_free_time')
    const todo = result.tools.find((t) => t.name === 'list_tasks')
    assert(schedule && free && todo, '真实模型没有完成所需的日程、空档和待办查询')
    assert.equal((schedule.input as { startDate: string }).startDate, monday)
    assert(JSON.stringify(schedule.output).includes('"cancelled":true'))
    assert.deepEqual((free.output as { gaps: unknown }).gaps, [{ startAt: at(10), endAt: at(11) }])
    assert(JSON.stringify(todo.output).includes(task.id))
    assert(!JSON.stringify(result).includes('其他账号的不可见安排'))
    assert.equal(await snapshot(), before, '只读查询更改了测试业务数据')
    assert(!JSON.stringify(result).includes(apiKey))
    console.log(
      redact(
        JSON.stringify({
          status: '真实模型与HTTP验证通过',
          model: result.model,
          nextMonday: monday,
          tools: result.tools.map((t) => t.name),
          usage: result.usage,
          text: result.text,
        }),
      ),
    )
  }
} catch (cause) {
  console.error(redact(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)))
  process.exitCode = 1
} finally {
  // 只清理本次随机生成的精确账号；不按公共前缀删除任何未知归属数据。
  try {
    const owned = await deps.db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.username, usernames))
    const ids = owned.map((row) => row.id)
    if (ids.length > 0) {
      await deps.db
        .delete(users)
        .where(and(inArray(users.id, ids), inArray(users.username, usernames)))
      const remaining = await deps.db.batch([
        deps.db.select({ id: users.id }).from(users).where(inArray(users.id, ids)),
        deps.db.select({ id: events.id }).from(events).where(inArray(events.userId, ids)),
        deps.db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.userId, ids)),
        deps.db
          .select({ id: credentials.id })
          .from(credentials)
          .where(inArray(credentials.userId, ids)),
        deps.db.select({ id: sessions.id }).from(sessions).where(inArray(sessions.userId, ids)),
        deps.db
          .select({ id: agentTasks.id })
          .from(agentTasks)
          .where(inArray(agentTasks.userId, ids)),
        ...[agentConversations, agentWorkItems, agentMemories, agentMemoryRevisions].map((table) =>
          deps.db.select({ id: table.id }).from(table).where(inArray(table.userId, ids)),
        ),
      ])
      assert(
        remaining.every((rows) => rows.length === 0),
        '测试账号关联记录清理不完整',
      )
    }
    console.log(
      JSON.stringify({
        cleanup: '精确测试账号及日程、待办、凭据、会话、Agent事项、记忆与修订剩余0',
      }),
    )
  } catch (cause) {
    console.error(
      redact(`清理测试账号失败：${cause instanceof Error ? cause.message : String(cause)}`),
    )
    process.exitCode = 1
  }
  if ('closeAllConnections' in server) server.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}

function eventChanges(task: AgentTask) {
  return task.changes.filter(
    (change): change is Extract<AgentTask['changes'][number], { after: { event: unknown } }> =>
      'event' in change.after,
  )
}
