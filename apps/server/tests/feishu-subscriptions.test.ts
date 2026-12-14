import { randomUUID } from 'node:crypto'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, inArray } from 'drizzle-orm'
import { agentTaskResponseSchema } from '@tm/shared/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import {
  agentTasks,
  events,
  feishuAuthorizations,
  feishuInbox,
  feishuOAuthStates,
  feishuSubscriptions,
  jobRuns,
  tasks,
} from '../src/db/schema.js'
import { CredentialsService } from '../src/services/credentials.js'
import { AgentService } from '../src/services/agent.js'
import { FeishuInbox } from '../src/services/feishu/inbox.js'
import { FeishuPoll } from '../src/services/feishu/poll.js'
import { JobsService, LEASE_MS } from '../src/services/jobs.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  testEnv,
  type TestActor,
} from './helpers.js'

const groups = [
  { chat_id: 'oc_class', name: '班级通知群', external: false },
  { chat_id: 'oc_course', name: '课程通知群', external: true },
  { chat_id: 'oc_unused', name: '未订阅群', external: false },
]
const tokens = (id: string) => ({
  access_token: `test-access-${id}`,
  refresh_token: `test-refresh-${id}`,
  expires_in: 3600,
  refresh_token_expires_in: 86_400,
})
const page = (items: unknown[], next?: string) =>
  Response.json({
    code: 0,
    msg: 'success',
    data: { items, has_more: Boolean(next), page_token: next },
  })
const message = (id: string, groupId: string, time: number, text = '周五交材料') => ({
  message_id: id,
  chat_id: groupId,
  create_time: String(time),
  msg_type: 'text',
  deleted: false,
  body: { content: JSON.stringify({ text }) },
})

const meetingText = '12月17日14点到15点开班会，地点教室A。'
const deadlineText = '12月17日18点之前上传选课材料。'
const meeting = {
  kind: 'event',
  title: '班会',
  location: '教室A',
  evidence: meetingText,
  startAt: '2099-12-17T06:00:00.000Z',
  endAt: '2099-12-17T07:00:00.000Z',
}
const deadline = {
  kind: 'task',
  title: '上传选课材料',
  location: null,
  evidence: deadlineText,
  deadline: '2099-12-17T10:00:00.000Z',
}
function extractionReply(
  items: unknown[],
  missing: string | null = null,
  missingEvidence?: string,
): Awaited<ReturnType<MockLanguageModelV4['doGenerate']>> {
  return {
    content: [{ type: 'text', text: JSON.stringify({ items, missing, missingEvidence }) }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 7, text: 7, reasoning: 0 },
    },
    warnings: [],
  }
}

describe.skipIf(!hasDatabase)('飞书自助订阅与持续查新', () => {
  let actor: TestActor
  let other: TestActor
  const transport = vi.fn<typeof fetch>()
  const env = {
    ...testEnv,
    PUBLIC_BASE_URL: 'https://time.example.test',
    WEB_BASE_URL: 'https://time.example.test',
    FEISHU_APP_ID: 'cli-test',
    FEISHU_APP_SECRET: 'test-secret',
  }
  const deps = makeTestDeps(testDb, { env, feishuRequest: transport })
  const app = createApp(deps)
  let messagePage: (url: URL) => Response | Promise<Response>
  const call = (as: TestActor, path: string, method = 'GET', data?: unknown) =>
    app.request(`/api/v1/feishu${path}`, {
      method,
      headers: { ...as.headers, ...(data ? { 'content-type': 'application/json' } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    })

  beforeEach(async () => {
    actor = await createTestActor()
    other = await createTestActor()
    messagePage = () => page([])
    transport.mockReset().mockImplementation(async (address, options) => {
      const url = new URL(String(address))
      switch (url.pathname) {
        case '/oauth/v3/token': {
          const form = options?.body as URLSearchParams
          return Response.json(
            tokens(form.get('grant_type') === 'refresh_token' ? 'rotated' : 'initial'),
          )
        }
        case '/open-apis/authen/v1/user_info':
          return Response.json({ code: 0, msg: 'success', data: { open_id: 'ou_test' } })
        case '/open-apis/im/v1/chats':
          return url.searchParams.has('page_token')
            ? page(groups.slice(1))
            : page(groups.slice(0, 1), 'more')
        case '/open-apis/im/v1/messages':
          return messagePage(url)
        default:
          throw new Error(`测试遇到未知飞书入口：${url.pathname}`)
      }
    })
  })

  afterEach(async () => {
    await Promise.all([deleteTestActor(actor), deleteTestActor(other)])
  })

  async function authorization() {
    const start = await call(actor, '/authorize', 'POST')
    expect(start.status).toBe(200)
    const url = new URL(((await start.json()) as { url: string }).url)
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://time.example.test/api/v1/feishu/callback',
    )
    expect(url.searchParams.get('scope')?.split(' ')).toContain('offline_access')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    const state = url.searchParams.get('state')!
    return { state, callback: `/callback?state=${state}&code=test-code` }
  }

  async function prepareInbox() {
    const { callback } = await authorization()
    expect((await call(actor, callback)).status).toBe(303)
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).status).toBe(200)
    expect(
      (
        await call(actor, '/subscriptions', 'PUT', {
          groupId: 'oc_course',
          mode: 'automatic',
        })
      ).status,
    ).toBe(200)
    await new CredentialsService(deps).putAi(actor.userId, { apiKey: 'feishu-model-fixture-key' })
    const subscriptions = await testDb
      .select()
      .from(feishuSubscriptions)
      .where(eq(feishuSubscriptions.userId, actor.userId))
    const classGroup = subscriptions.find(({ groupId }) => groupId === 'oc_class')!
    const course = subscriptions.find(({ groupId }) => groupId === 'oc_course')!
    return { classGroup, course }
  }

  it('助理从对话读取自己的飞书订阅和可选群，账号之间隔离', async () => {
    await prepareInbox()
    await new CredentialsService(deps).putAi(other.userId, { apiKey: 'feishu-other-model-key' })
    const toolCall = (toolName: string, input: Record<string, unknown>) => ({
      ...extractionReply([]),
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' } as const,
      content: [{
        type: 'tool-call' as const, toolName, toolCallId: toolName, input: JSON.stringify(input),
      }],
    })
    const lookup = async (as: TestActor, queries: ReturnType<typeof toolCall>[]) => {
      const agentModel = new MockLanguageModelV4({ doGenerate: [...queries, extractionReply([])] })
      return new AgentService({ ...deps, agentModel }).query(as.userId, '我订阅了哪些飞书群？')
    }
    const answer = await lookup(actor, [
      toolCall('get_feishu_settings', { limit: 1 }),
      toolCall('list_feishu_groups', { pageToken: 'more' }),
    ])
    expect(answer.tools).toEqual([
      expect.objectContaining({ name: 'get_feishu_settings', output: expect.objectContaining({
        authorization: 'connected', total: 2, nextOffset: 1,
        items: [expect.objectContaining({ mode: expect.stringMatching(/confirm|automatic/) })],
      }) }),
      expect.objectContaining({ name: 'list_feishu_groups', output: {
        items: [
          { id: 'oc_course', name: '课程通知群', external: true },
          { id: 'oc_unused', name: '未订阅群', external: false },
        ],
        nextPageToken: null,
      } }),
    ])
    transport.mockClear()
    const disconnected = await lookup(other, [toolCall('get_feishu_settings', {})])
    expect(disconnected.tools[0]?.output).toMatchObject({
      authorization: 'disconnected', items: [], total: 0, nextOffset: null,
    })
    expect(transport).not.toHaveBeenCalled()
    expect(JSON.stringify(answer.tools)).not.toContain('test-access')
  })

  async function proposeSubscription(groupId: string, mode: 'automatic' | 'confirm' | null) {
    const toolId = randomUUID()
    const model = new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolName: 'prepare_feishu_subscription',
                toolCallId: toolId,
                input: JSON.stringify({ groupId, mode }),
              },
              { type: 'finish', ...extractionReply([]), finishReason: { unified: 'tool-calls', raw: 'tool_calls' } },
            ],
          }),
        },
        {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'answer' },
              { type: 'text-delta', id: 'answer', delta: '飞书订阅处理结果如下。' },
              { type: 'text-end', id: 'answer' },
              { type: 'finish', ...extractionReply([]) },
            ],
          }),
        },
      ],
    })
    const agent = createApp({ ...deps, agentModel: model })
    const id = randomUUID()
    const result = await agent.request('/api/v1/agent/conversation/messages', {
      method: 'POST',
      headers: { ...actor.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: id, message: '帮我调整飞书群订阅', mode: 'execute' }),
    })
    expect(result.status).toBe(200)
    await flushBackground()
    const response = await app.request(`/api/v1/agent/tasks/${id}`, { headers: actor.headers })
    const { task } = agentTaskResponseSchema.parse(await response.json())
    expect(task.status).toBe('needs_input')
    return { task, draftId: Object.keys(task.result?.feishuChanges ?? {})[0] }
  }

  const confirmSubscription = (as: TestActor, taskId: string, draftId: string) =>
    app.request(`/api/v1/agent/tasks/${taskId}/feishu/confirm`, {
      method: 'POST',
      headers: { ...as.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ draftId }),
    })

  it('对话里确认新增、改模式和移除，保留查新位置并持久回读同一回执', async () => {
    await prepareInbox()
    const drafts = async () =>
      (await testDb.select().from(feishuSubscriptions).where(eq(feishuSubscriptions.userId, actor.userId)))
        .find(({ groupId }) => groupId === 'oc_unused')
    const add = await proposeSubscription('oc_unused', 'confirm')
    expect(add.task.result?.feishuChanges?.[add.draftId!]).toMatchObject({
      groupName: '未订阅群', before: null, mode: 'confirm', appliedAt: null,
    })
    expect(await drafts()).toBeUndefined()
    expect((await confirmSubscription(other, add.task.id, add.draftId!)).status).toBe(404)
    const responses = await Promise.all([
      confirmSubscription(actor, add.task.id, add.draftId!),
      confirmSubscription(actor, add.task.id, add.draftId!),
    ])
    const changes = await Promise.all(responses.map(async (response) => {
      expect(response.status).toBe(200)
      return agentTaskResponseSchema.parse(await response.json()).task.result?.feishuChanges
    }))
    expect(changes[0]?.[add.draftId!]?.appliedAt).toBeTruthy()
    expect(changes[0]).toEqual(changes[1])
    const original = await drafts()
    expect(original?.mode).toBe('confirm')

    const mode = await proposeSubscription('oc_unused', 'automatic')
    expect((await confirmSubscription(actor, mode.task.id, mode.draftId!)).status).toBe(200)
    expect(await drafts()).toMatchObject({ id: original?.id, cursor: original?.cursor, mode: 'automatic' })

    const remove = await proposeSubscription('oc_unused', null)
    expect((await confirmSubscription(actor, remove.task.id, remove.draftId!)).status).toBe(200)
    expect(await drafts()).toBeUndefined()
    const reload = await app.request(`/api/v1/agent/tasks/${remove.task.id}`, { headers: actor.headers })
    const { task } = agentTaskResponseSchema.parse(await reload.json())
    expect(task.result?.feishuChanges?.[remove.draftId!]?.appliedAt).toBeTruthy()
  })

  it('后续相反要求、过期方案和设置页重新订阅会阻止旧确认', async () => {
    await prepareInbox()
    const add = await proposeSubscription('oc_unused', 'confirm')
    const cancel = await proposeSubscription('oc_unused', null)
    expect(cancel.draftId).toBeUndefined()
    expect((await confirmSubscription(actor, add.task.id, add.draftId!)).status).toBe(409)

    const mode = await proposeSubscription('oc_class', 'automatic')
    await testDb.update(agentTasks).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(eq(agentTasks.id, mode.task.id))
    expect((await confirmSubscription(actor, mode.task.id, mode.draftId!)).status).toBe(409)

    const remove = await proposeSubscription('oc_class', null)
    expect((await call(actor, '/subscriptions/oc_class', 'DELETE')).status).toBe(200)
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).status).toBe(200)
    expect((await confirmSubscription(actor, remove.task.id, remove.draftId!)).status).toBe(409)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      subscriptions: expect.arrayContaining([expect.objectContaining({ groupId: 'oc_class', mode: 'confirm' })]),
    })
  })

  it('收到通知却没有 AI 密钥时显示处理条件，配置后续接该条通知', async () => {
    const { callback } = await authorization()
    expect((await call(actor, callback)).status).toBe(303)
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).status).toBe(200)
    const settings = async () => (await call(actor, '/settings')).json()
    expect(await settings()).toMatchObject({
      subscriptions: [{ groupId: 'oc_class', lastError: null }],
    })

    const now = Math.floor(Date.now() / 1000) * 1000
    await testDb
      .update(feishuSubscriptions)
      .set({ cursor: new Date(now - 60_000) })
      .where(eq(feishuSubscriptions.userId, actor.userId))
    messagePage = () => page([message('om_waiting_for_ai', 'oc_class', now - 10_000, meetingText)])
    const model = new MockLanguageModelV4({
      doGenerate: async () => extractionReply([meeting]),
    })
    const inbox = new FeishuInbox({ ...deps, agentModel: model })
    await new FeishuPoll(deps).tick()
    await inbox.tick()
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await settings()).toMatchObject({
      subscriptions: [{ groupId: 'oc_class', lastError: expect.stringContaining('配置 AI 密钥') }],
    })

    await new CredentialsService(deps).putAi(actor.userId, { apiKey: 'feishu-model-fixture-key' })
    await inbox.tick()
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(await settings()).toMatchObject({
      subscriptions: [{ groupId: 'oc_class', lastError: null }],
    })
    const proposals = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, actor.userId))
    expect(proposals).toMatchObject([{ source: 'feishu', status: 'preview' }])
  })

  it('不参与提取的附件不会阻塞或重复占用通知处理', async () => {
    const { classGroup } = await prepareInbox()
    const now = Math.floor(Date.now() / 1000) * 1000
    await testDb
      .update(feishuSubscriptions)
      .set({ cursor: new Date(now - 60_000) })
      .where(eq(feishuSubscriptions.id, classGroup.id))
    const old = {
      subscriptionId: classGroup.id,
      messageId: 'om_old_zip',
      sentAt: new Date(now - 61_000),
      text: '',
      file: { name: '旧压缩包.zip', key: 'old_zip' },
    }
    await testDb.insert(feishuInbox).values(old)
    const file = {
      ...message('om_new_zip', 'oc_class', now - 20_000),
      msg_type: 'file',
      body: { content: JSON.stringify({ file_name: '新压缩包.ZIP', file_key: 'new_zip' }) },
    }
    messagePage = (url) =>
      url.searchParams.get('container_id') === 'oc_class'
        ? page([file, message('om_notice', 'oc_class', now - 10_000, meetingText)])
        : page([])
    const model = new MockLanguageModelV4({ doGenerate: [extractionReply([meeting])] })
    await new FeishuPoll(deps).tick()
    await new FeishuInbox({ ...deps, agentModel: model }).tick()

    const rows = await testDb
      .select()
      .from(feishuInbox)
      .where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(rows.map(({ messageId }) => messageId).sort()).toEqual(['om_notice', 'om_old_zip'])
    for (const row of rows) {
      expect(row).toMatchObject({ text: '', file: null, lastError: null, retryAt: null })
      expect(row.processedAt).toBeInstanceOf(Date)
    }
    expect(transport.mock.calls.some(([address]) => String(address).includes('/resources/'))).toBe(
      false,
    )
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(
      await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId)),
    ).toMatchObject([{ source: 'feishu', status: 'preview' }])
  })

  it('空白附件只读一次，无法解码的附件保留错误，后续通知照常处理', async () => {
    const { classGroup } = await prepareInbox()
    const rows = [
      { messageId: 'blank', text: '', file: { key: 'blank', name: '空白通知.txt' } },
      { messageId: 'broken', text: '', file: { key: 'broken', name: '编码异常.txt' } },
      { messageId: 'announcement', text: meetingText },
    ]
    await testDb.insert(feishuInbox).values(rows.map((row, index) => ({
      ...row,
      subscriptionId: classGroup.id,
      sentAt: new Date(+classGroup.cursor - (rows.length - index) * 1000),
    })))
    const request = transport.getMockImplementation()!
    const downloaded: string[] = []
    transport.mockImplementation(async (address, options) => {
      const path = new URL(String(address)).pathname
      if (!path.includes('/resources/')) return request(address, options)
      const key = path.split('/').at(-1)!
      downloaded.push(key)
      return new Response(key === 'blank' ? '\u200b \r\n' : Uint8Array.of(0xff))
    })
    const model = new MockLanguageModelV4({ doGenerate: [extractionReply([meeting])] })
    const inbox = new FeishuInbox({ ...deps, agentModel: model })
    await inbox.tick()
    const saved = await testDb.select().from(feishuInbox).where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(saved.find(({ messageId }) => messageId === 'blank')).toMatchObject({
      processedAt: expect.any(Date), text: '', file: null, retryAt: null, lastError: null,
    })
    expect(saved.find(({ messageId }) => messageId === 'broken')).toMatchObject({
      processedAt: null, retryAt: expect.any(Date), lastError: expect.stringContaining('utf-8'),
    })
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))).toMatchObject([
      { source: 'feishu', status: 'preview' },
    ])
    await inbox.tick()
    expect(downloaded).toEqual(['blank', 'broken'])
  })

  it('飞书只返回部分附件时留待续跑，完整收到后才提取并生成草稿', async () => {
    const { classGroup } = await prepareInbox()
    await testDb.insert(feishuInbox).values({
      subscriptionId: classGroup.id,
      messageId: 'om_partial',
      sentAt: new Date(+classGroup.cursor - 1000),
      text: '',
      file: { key: 'note', name: '周备忘.txt' },
    })
    const request = transport.getMockImplementation()!
    let downloads = 0
    transport.mockImplementation(async (address, options) => {
      if (!String(address).includes('/resources/')) return request(address, options)
      downloads++
      return downloads <= 2
        ? new Response(meetingText, { status: 206, headers: { 'x-tt-logid': 'partial-log' } })
        : new Response(meetingText)
    })
    const model = new MockLanguageModelV4({ doGenerate: [extractionReply([meeting])] })
    const inbox = new FeishuInbox({ ...deps, agentModel: model })
    const condition = eq(feishuInbox.subscriptionId, classGroup.id)
    const read = async () => (await testDb.select().from(feishuInbox).where(condition))[0]
    await inbox.tick()
    expect(downloads).toBe(2)
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await read()).toMatchObject({
      processedAt: null,
      retryAt: expect.any(Date),
      lastError: expect.stringContaining('日志号 partial-log'),
      file: { key: 'note', name: '周备忘.txt' },
    })
    await testDb.update(feishuInbox).set({ retryAt: new Date(0) }).where(condition)
    await inbox.tick()
    await inbox.tick()
    expect(downloads).toBe(3)
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(await read()).toMatchObject({ processedAt: expect.any(Date), file: null, lastError: null })
    expect(await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId)))
      .toMatchObject([{ source: 'feishu', status: 'preview' }])
  })

  it('两种模式进入主对话，确认支持原位改稿、多次点击与直接添加撤销', async () => {
    const { classGroup, course } = await prepareInbox()
    const now = Math.floor(Date.now() / 1000) * 1000 - 2000
    await testDb
      .update(feishuSubscriptions)
      .set({ cursor: new Date(now - 60_000) })
      .where(eq(feishuSubscriptions.userId, actor.userId))
    messagePage = (url) =>
      url.searchParams.get('container_id') === 'oc_class'
        ? page([message('draft', 'oc_class', now - 4000, meetingText)])
        : page([
            message('direct', 'oc_course', now - 3000, deadlineText),
            message('chat', 'oc_course', now - 2000, '收到！'),
          ])
    const run = await new FeishuPoll(deps).tick()
    expect(run?.status).toBe('success')
    if (run) await testDb.delete(jobRuns).where(eq(jobRuns.id, run.id))
    const [polledCourse] = await testDb
      .select({ cursor: feishuSubscriptions.cursor })
      .from(feishuSubscriptions)
      .where(eq(feishuSubscriptions.id, course.id))
    expect(+polledCourse!.cursor).toBeGreaterThan(now)
    await testDb.insert(feishuInbox).values({
      subscriptionId: course.id,
      messageId: 'partial',
      sentAt: polledCourse!.cursor,
      text: '这页尚未通过完整窗口检查',
    })
    const model = new MockLanguageModelV4({
      doGenerate: [extractionReply([meeting]), extractionReply([deadline]), extractionReply([])],
    })
    const modelDeps = makeTestDeps(testDb, { ...deps, agentModel: model })
    await new FeishuInbox(modelDeps).tick()
    await new FeishuInbox(modelDeps).tick()
    expect(model.doGenerateCalls).toHaveLength(3)
    expect(model.doGenerateCalls.every((step) => !step.tools?.length)).toBe(true)
    const rows = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    expect(rows).toHaveLength(2)
    const draft = rows.find(({ status }) => status === 'preview')!
    const direct = rows.find(({ status }) => status === 'verified')!
    expect(draft.conversationId).toBeTruthy()
    expect(direct.conversationId).toBe(draft.conversationId)
    expect(draft.messages[0]?.text).toContain(meetingText)
    expect(direct.messages[0]?.text).toContain('课程通知群')
    const getEvents = () => testDb.select().from(events).where(eq(events.userId, actor.userId))
    const getTasks = () => testDb.select().from(tasks).where(eq(tasks.userId, actor.userId))
    expect(await getEvents()).toEqual([])
    expect(await getTasks()).toMatchObject([
      { title: deadline.title, source: 'feishu', deletedAt: null },
    ])
    const pending = await testDb
      .select()
      .from(feishuInbox)
      .where(inArray(feishuInbox.subscriptionId, [classGroup.id, course.id]))
    expect(
      pending.filter(({ processedAt }) => !processedAt).map(({ messageId }) => messageId),
    ).toEqual(['partial'])
    expect(pending.find(({ messageId }) => messageId === 'chat')?.text).toBe('')
    const conversation = await app.request(
      `/api/v1/agent/conversation?conversationId=${draft.conversationId}`,
      {
        headers: actor.headers,
      },
    )
    expect(conversation.status).toBe(200)
    expect(((await conversation.json()) as { tasks: unknown[] }).tasks).toHaveLength(2)
    const caseRequest = (as: TestActor, id: string, action: string, data?: unknown) =>
      app.request(`/api/v1/agent/tasks/${id}/${action}`, {
        method: 'POST',
        headers: { ...as.headers, ...(data ? { 'content-type': 'application/json' } : {}) },
        ...(data ? { body: JSON.stringify(data) } : {}),
      })
    const revised = await caseRequest(actor, draft.id, 'plan', {
      clientUpdatedAt: draft.updatedAt.toISOString(),
      plan: draft.plan!.map((command) => ({
        ...command,
        input: { ...('input' in command ? command.input : {}), title: '班会（改稿）' },
      })),
    })
    expect(revised.status).toBe(200)
    const { task } = agentTaskResponseSchema.parse(await revised.json())
    const version = { clientUpdatedAt: task.updatedAt }
    expect((await caseRequest(other, draft.id, 'apply', version)).status).toBe(404)
    for (let i = 0; i < 2; i++)
      expect((await caseRequest(actor, draft.id, 'apply', version)).status).toBe(200)
    expect(await getEvents()).toMatchObject([{ title: '班会（改稿）', source: 'feishu' }])
    expect(await getEvents()).toHaveLength(1)
    expect((await caseRequest(actor, direct.id, 'undo')).status).toBe(200)
    expect((await getTasks())[0]?.deletedAt).toBeInstanceOf(Date)
    expect((await caseRequest(actor, draft.id, 'dismiss', version)).status).toBe(409)
  })

  it('忽略飞书草稿仅修改对话记录，重试和刷新后不能再添加', async () => {
    const { classGroup } = await prepareInbox()
    await testDb.insert(feishuInbox).values({
      subscriptionId: classGroup.id,
      messageId: 'dismiss',
      sentAt: new Date(+classGroup.cursor - 1000),
      text: meetingText,
    })
    const model = new MockLanguageModelV4({ doGenerate: [extractionReply([meeting])] })
    await new FeishuInbox({ ...deps, agentModel: model }).tick()
    const [draft] = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, actor.userId))
    expect(draft?.status).toBe('preview')
    const path = `/api/v1/agent/tasks/${draft!.id}`
    const send = (
      as: TestActor,
      action: string,
      clientUpdatedAt = draft!.updatedAt.toISOString(),
    ) =>
      app.request(`${path}/${action}`, {
        method: 'POST',
        headers: { ...as.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ clientUpdatedAt }),
      })
    expect((await send(other, 'dismiss')).status).toBe(404)
    expect(
      (await send(actor, 'dismiss', new Date(+draft!.updatedAt - 1000).toISOString())).status,
    ).toBe(409)
    for (let i = 0; i < 2; i++) {
      const response = await send(actor, 'dismiss')
      expect(response.status).toBe(200)
      expect(agentTaskResponseSchema.parse(await response.json()).task).toMatchObject({
        source: 'feishu',
        status: 'stopped',
        committedAt: null,
      })
    }
    expect((await send(actor, 'apply')).status).toBe(409)
    const reloaded = await app.request(
      `/api/v1/agent/conversation?conversationId=${draft!.conversationId}`,
      { headers: actor.headers },
    )
    expect(await reloaded.json()).toMatchObject({
      tasks: [{ id: draft!.id, source: 'feishu', status: 'stopped', committedAt: null }],
    })
    expect(await testDb.select().from(events).where(eq(events.userId, actor.userId))).toEqual([])
  })

  it('提取期间改成先确认或取消订阅，完成时遵循当前规则', async () => {
    const { classGroup, course } = await prepareInbox()
    await testDb.insert(feishuInbox).values([
      {
        subscriptionId: course.id,
        messageId: 'change',
        sentAt: new Date(+classGroup.cursor - 2000),
        text: meetingText,
      },
      {
        subscriptionId: classGroup.id,
        messageId: 'remove',
        sentAt: new Date(+classGroup.cursor - 1000),
        text: meetingText,
      },
    ])
    const model = new MockLanguageModelV4({
      doGenerate: vi
        .fn<MockLanguageModelV4['doGenerate']>()
        .mockImplementationOnce(async () => {
          expect(
            (
              await call(actor, '/subscriptions', 'PUT', {
                groupId: course.groupId,
                mode: 'confirm',
              })
            ).status,
          ).toBe(200)
          return extractionReply([meeting])
        })
        .mockImplementationOnce(async () => {
          expect((await call(actor, '/subscriptions/oc_class', 'DELETE')).status).toBe(200)
          return extractionReply([meeting])
        }),
    })
    await new FeishuInbox(makeTestDeps(testDb, { ...deps, agentModel: model })).tick()
    expect(await testDb.select().from(events).where(eq(events.userId, actor.userId))).toEqual([])
    const rows = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('preview')
    expect(rows[0]?.messages[0]?.text).toContain('课程通知群')
  })

  it('文档权限失败时保留原通知，权限恢复后从原文生成草稿并清除错误', async () => {
    const { classGroup } = await prepareInbox()
    const link = 'https://school.feishu.cn/wiki/Wiki123'
    await testDb.insert(feishuInbox).values({
      subscriptionId: classGroup.id,
      messageId: 'memo',
      sentAt: new Date(+classGroup.cursor - 2000),
      text: `本周备忘 ${link}`,
    })
    transport.mockResolvedValueOnce(
      Response.json(
        { code: 99991672, msg: '缺少云文档读取授权' },
        { status: 403, headers: { 'x-tt-logid': 'missing-scope-fixture' } },
      ),
    )
    const model = new MockLanguageModelV4({ doGenerate: [extractionReply([meeting])] })
    const inbox = () => new FeishuInbox(makeTestDeps(testDb, { ...deps, agentModel: model }))
    await inbox().tick()
    const [pending] = await testDb
      .select()
      .from(feishuInbox)
      .where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(pending).toMatchObject({ processedAt: null, text: `本周备忘 ${link}` })
    expect(pending?.lastError).toContain('missing-scope-fixture')
    expect(model.doGenerateCalls).toHaveLength(0)
    const settings = await call(actor, '/settings')
    expect(await settings.json()).toMatchObject({
      subscriptions: expect.arrayContaining([
        expect.objectContaining({
          groupId: 'oc_class',
          lastError: expect.stringContaining('缺少云文档读取授权'),
        }),
      ]),
    })

    await testDb
      .update(feishuInbox)
      .set({ retryAt: null })
      .where(eq(feishuInbox.subscriptionId, classGroup.id))
    transport
      .mockResolvedValueOnce(
        Response.json({
          code: 0,
          msg: 'ok',
          data: {
            node: { obj_type: 'docx', obj_token: 'Doc123', title: '周备忘' },
          },
        }),
      )
      .mockResolvedValueOnce(Response.json({ code: 0, msg: 'ok', data: { content: meetingText } }))
    await inbox().tick()
    await inbox().tick()
    expect(model.doGenerateCalls).toHaveLength(1)
    const [draft] = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, actor.userId))
    expect(draft).toMatchObject({ status: 'preview', source: 'feishu' })
    expect(draft?.messages[0]?.text).toContain(`[打开飞书原文](${link})`)
    const [processed] = await testDb
      .select()
      .from(feishuInbox)
      .where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(processed).toMatchObject({ processedAt: expect.any(Date), text: '', lastError: null })
  })

  it('附件追问带经原文验证的事项片段，供用户补充并在对话中接续', async () => {
    const { classGroup } = await prepareInbox()
    const excerpt = '下周一在学院会议室召开班会，时间待定。'
    const unrelated = '另一项与班会无关的内部情况。'
    const fabricated = '下周二在礼堂召开班会。'
    await testDb.insert(feishuInbox).values(
      ['valid', 'invented'].map((messageId, index) => ({
        subscriptionId: classGroup.id,
        messageId,
        sentAt: new Date(+classGroup.cursor - 2000 + index),
        text: '',
        file: { name: `${messageId}.txt`, key: 'file-fixture' },
      })),
    )
    transport.mockResolvedValueOnce(new Response(`${excerpt}\n${unrelated}`))
    transport.mockResolvedValueOnce(new Response(`${excerpt}\n${unrelated}`))
    const model = new MockLanguageModelV4({
      doGenerate: [extractionReply([], 'time', excerpt), extractionReply([], 'time', fabricated)],
    })
    await new FeishuInbox({ ...deps, agentModel: model }).tick()
    const drafts = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    expect(drafts).toHaveLength(2)
    expect(drafts.every(({ status, plan }) => status === 'needs_input' && plan === null)).toBe(true)
    const valid = drafts.find(({ messages }) => messages[0]?.text.includes('附件：valid.txt'))!
    expect(valid.messages[0]?.text).toContain(excerpt)
    expect(JSON.stringify(drafts)).not.toContain(unrelated)
    expect(JSON.stringify(drafts)).not.toContain(fabricated)
    const processed = await testDb
      .select()
      .from(feishuInbox)
      .where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(processed.every(({ text, file }) => text === '' && file === null)).toBe(true)
  })

  it('周备忘只有日期的事项不会被写成午夜截止或全天日程', async () => {
    const { classGroup } = await prepareInbox()
    const dateOnly = '12月17日：江湾校区献血。'
    const deadlineOnly = '请在12月17日前取走寄存物品。'
    await testDb.insert(feishuInbox).values({
      subscriptionId: classGroup.id,
      messageId: 'weekly-memo',
      sentAt: new Date(+classGroup.cursor - 1000),
      text: [dateOnly, deadlineOnly, deadlineText].join('\n'),
    })
    const model = new MockLanguageModelV4({
      doGenerate: extractionReply([
        {
          kind: 'all_day',
          title: '献血',
          location: '江湾校区',
          evidence: dateOnly,
          date: '2099-12-17',
        },
        {
          ...deadline,
          title: '取走寄存物品',
          evidence: deadlineOnly,
          deadline: '2099-12-17T16:00:00Z',
        },
        deadline,
      ]),
    })
    await new FeishuInbox(makeTestDeps(testDb, { ...deps, agentModel: model })).tick()
    const [draft] = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, actor.userId))
    expect(draft).toMatchObject({
      status: 'preview',
      plan: [{ entity: 'task', input: { title: deadline.title, deadline: deadline.deadline } }],
    })
    expect(draft?.messages[0]?.text).toContain('缺少明确时刻')
  })

  it('没有结束时间的通知只追问，含时段或时长的通知仍产生草稿', async () => {
    const { classGroup } = await prepareInbox()
    const incomplete = [
      ['未说明结束的讲座', '12月17日14点开始讲座，结束时间另行通知。'],
      ['要求提前到场的班会', '12月17日14:00开始班会，请提前10分钟到场。'],
      ['另有签到时间的活动', '12月17日14:00开始活动，13:45签到。'],
    ] as const
    const complete = [
      ['写明时长的答疑', '12月17日14点开始答疑，预计持续1小时。'],
      ['使用简写时段的班会', '12月17日14—15点开班会。'],
      ['写明半小时的例会', '12月17日14:00开始例会，开半小时。'],
      ['单列结束时间的讲座', '12月17日14:00开始讲座，结束时间：15:00。'],
      ['书写完整时段的讲座', '12月17日14:00–15:00举行讲座。'],
    ] as const
    const rows = [...incomplete, ...complete]
    await testDb.insert(feishuInbox).values(rows.map(([, text], index) => ({
      subscriptionId: classGroup.id,
      messageId: `range-${index}`,
      sentAt: new Date(+classGroup.cursor - (rows.length - index) * 1000),
      text: index === 0 ? '' : text,
      ...(index === 0 ? { file: { key: 'range-file', name: '周备忘.txt' } } : {}),
    })))
    const request = transport.getMockImplementation()!
    transport.mockImplementation(async (address, options) =>
      new URL(String(address)).pathname.endsWith('/resources/range-file')
        ? new Response(incomplete[0][1])
        : request(address, options),
    )
    const model = new MockLanguageModelV4({
      doGenerate: rows.map(([title, evidence]) => extractionReply([{
        ...meeting,
        title,
        evidence,
        endAt: title === '写明半小时的例会' ? '2099-12-17T06:30:00.000Z' : meeting.endAt,
      }])),
    })
    await new FeishuInbox({ ...deps, agentModel: model }).tick()
    const delivered = await testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    const questions = delivered.filter(({ status }) => status === 'needs_input')
    expect(questions).toHaveLength(incomplete.length)
    for (const [, evidence] of incomplete) {
      const question = questions.find(({ messages }) => messages[0]?.text.includes(evidence))
      expect(question?.plan).toBeNull()
      expect(question?.messages[0]?.text).toContain('没有明确的结束时间或时长')
    }
    const drafts = delivered.filter(({ status }) => status === 'preview')
    expect(drafts).toHaveLength(complete.length)
    expect(drafts.map(({ plan }) => plan?.[0])).toEqual(expect.arrayContaining(
      complete.map(([title]) => expect.objectContaining({ input: expect.objectContaining({ title }) })),
    ))
  })

  it('模型异常延后重试，其他群照常处理，原文无证据时只询问', async () => {
    const { classGroup, course } = await prepareInbox()
    await testDb.insert(feishuInbox).values([
      {
        subscriptionId: course.id,
        messageId: 'retry',
        sentAt: new Date(+classGroup.cursor - 2000),
        text: deadlineText,
      },
      {
        subscriptionId: classGroup.id,
        messageId: 'unknown',
        sentAt: new Date(+classGroup.cursor - 1000),
        text: '班会具体时间另行通知',
      },
    ])
    const model = new MockLanguageModelV4({
      doGenerate: vi
        .fn<MockLanguageModelV4['doGenerate']>()
        .mockImplementationOnce(async () => {
          throw new Error('模型暂时不可用')
        })
        .mockResolvedValueOnce(extractionReply([meeting], 'time'))
        .mockResolvedValueOnce(extractionReply([deadline])),
    })
    const modelDeps = makeTestDeps(testDb, { ...deps, agentModel: model })
    await new FeishuInbox(modelDeps).tick()
    const records = () =>
      testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    expect(await records()).toMatchObject([{ status: 'needs_input', plan: null }])
    const [retry] = await testDb
      .select()
      .from(feishuInbox)
      .where(eq(feishuInbox.subscriptionId, course.id))
    expect(retry?.processedAt).toBeNull()
    expect(retry?.text).toBe(deadlineText)
    expect(+retry!.retryAt!).toBeGreaterThan(Date.now())
    await testDb
      .update(feishuInbox)
      .set({ retryAt: new Date(0) })
      .where(eq(feishuInbox.subscriptionId, course.id))
    await new FeishuInbox(modelDeps).tick()
    expect((await records()).map(({ status }) => status).sort()).toEqual([
      'needs_input',
      'verified',
    ])
    expect(await testDb.select().from(tasks).where(eq(tasks.userId, actor.userId))).toHaveLength(1)
  })

  it('取消授权返回设置，并消耗当前会话的授权请求', async () => {
    const { state, callback } = await authorization()
    const cancelled = `/callback?state=${state}&error=access_denied`
    expect((await call(other, cancelled)).status).toBe(400)
    const response = await call(actor, cancelled)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(
      'https://time.example.test/?feishu=cancelled#settings',
    )
    expect((await call(actor, callback)).status).toBe(400)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'disconnected',
    })
  })

  it('飞书交换授权码失败时回到设置，保留可诊断的错误码并允许重新连接', async () => {
    const first = await authorization()
    transport.mockResolvedValueOnce(
      Response.json({ code: 20024, error_description: 'provider-private-detail' }, { status: 400 }),
    )
    const response = await call(actor, first.callback)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(
      'https://time.example.test/?feishu=failed&feishuCode=20024#settings',
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'disconnected',
    })

    const next = await authorization()
    expect((await call(actor, first.callback)).status).toBe(400)
    expect((await call(actor, next.callback)).status).toBe(303)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'connected',
    })
  })

  it.each(['交换超时', '身份请求断开', '身份响应不完整', '返回服务错误'])(
    '飞书授权%s时回到设置并可重新发起',
    async (failure) => {
      const first = await authorization()
      let path = first.callback
      if (failure === '交换超时') {
        transport.mockRejectedValueOnce(new DOMException('test-timeout', 'TimeoutError'))
      } else if (failure === '身份请求断开') {
        transport.mockResolvedValueOnce(Response.json(tokens('initial')))
        transport.mockRejectedValueOnce(new TypeError('fetch failed'))
      } else if (failure === '身份响应不完整') {
        transport.mockResolvedValueOnce(Response.json(tokens('initial')))
        transport.mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data: {} }))
      } else {
        path = `/callback?state=${first.state}&error=temporarily_unavailable`
      }

      const response = await call(actor, path)
      expect(response.status).toBe(303)
      expect(response.headers.get('location')).toBe(
        'https://time.example.test/?feishu=failed#settings',
      )
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      if (failure === '返回服务错误') {
        expect(transport).not.toHaveBeenCalled()
        expect((await call(actor, first.callback)).status).toBe(400)
      }
      expect(await (await call(actor, '/settings')).json()).toMatchObject({
        authorization: 'disconnected',
      })
      const next = await authorization()
      expect((await call(actor, next.callback)).status).toBe(303)
      expect(await (await call(actor, '/settings')).json()).toMatchObject({
        authorization: 'connected',
      })
    },
  )

  it('绑定发起会话、拒绝回放，分别保存多个群的添加方式', async () => {
    expect((await app.request('/api/v1/feishu/settings')).status).toBe(401)
    const { state, callback } = await authorization()
    expect((await call(other, callback)).status).toBe(400)
    const [pending] = await testDb
      .select()
      .from(feishuOAuthStates)
      .where(eq(feishuOAuthStates.userId, actor.userId))
    expect(pending?.stateHash).not.toBe(state)
    const completed = await call(actor, callback)
    expect(completed.status).toBe(303)
    expect(completed.headers.get('location')).toBe('https://time.example.test/#settings')
    expect((await call(actor, callback)).status).toBe(400)
    const [auth] = await testDb
      .select()
      .from(feishuAuthorizations)
      .where(eq(feishuAuthorizations.userId, actor.userId))
    expect(auth?.encryptedPayload).toMatch(/^v1\./)
    expect(auth?.encryptedPayload).not.toContain('test-access')
    expect(await (await call(actor, '/groups')).json()).toMatchObject({ nextPageToken: 'more' })
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_unknown' })).status).toBe(404)
    expect(
      await (await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).json(),
    ).toMatchObject({ mode: 'confirm' })
    expect(
      await (
        await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_course', mode: 'automatic' })
      ).json(),
    ).toMatchObject({ mode: 'automatic' })
    transport.mockClear()
    expect(
      (await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class', mode: 'automatic' }))
        .status,
    ).toBe(200)
    expect(transport).not.toHaveBeenCalled()
    expect(await (await call(other, '/settings')).json()).toMatchObject({
      authorization: 'disconnected',
      subscriptions: [],
    })
    expect((await call(actor, '/subscriptions/oc_class', 'DELETE')).status).toBe(200)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'connected',
      subscriptions: [{ groupId: 'oc_course', mode: 'automatic' }],
    })
    expect((await call(actor, '/authorization', 'DELETE')).status).toBe(200)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'disconnected',
      subscriptions: [],
    })
  })

  it('选群途中飞书授权到期时拒绝新订阅，重新授权后可以添加', async () => {
    const first = await authorization()
    expect((await call(actor, first.callback)).status).toBe(303)
    transport.mockImplementationOnce(async () => {
      await testDb
        .update(feishuAuthorizations)
        .set({ refreshExpiresAt: new Date(0) })
        .where(eq(feishuAuthorizations.userId, actor.userId))
      return page(groups.slice(0, 1))
    })

    const rejected = await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })
    expect(rejected.status).toBe(409)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'expired',
      subscriptions: [],
    })

    const next = await authorization()
    expect((await call(actor, next.callback)).status).toBe(303)
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).status).toBe(200)
  })

  it.each([20037, 20064, 20073])('飞书拒绝续期 %s 后保留订阅并等待重新授权', async (code) => {
    const first = await authorization()
    expect((await call(actor, first.callback)).status).toBe(303)
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).status).toBe(200)
    const auth = eq(feishuAuthorizations.userId, actor.userId)
    await testDb
      .update(feishuAuthorizations)
      .set({ accessExpiresAt: new Date(0) })
      .where(auth)

    transport.mockResolvedValueOnce(Response.json({ code: 20072 }, { status: 503 }))
    expect((await call(actor, '/groups')).status).toBe(502)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'connected',
    })

    transport.mockResolvedValueOnce(
      Response.json({ code }, { status: 400, headers: { 'x-tt-logid': 'refresh-rejected' } }),
    )
    const rejected = await call(actor, '/groups')
    expect(rejected.status).toBe(502)
    expect(await rejected.json()).toMatchObject({
      error: { details: { code, logId: 'refresh-rejected' } },
    })
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'expired',
      subscriptions: [{ groupId: 'oc_class', mode: 'confirm' }],
    })
    transport.mockClear()
    expect((await call(actor, '/groups')).status).toBe(409)
    expect(transport).not.toHaveBeenCalled()

    const next = await authorization()
    expect((await call(actor, next.callback)).status).toBe(303)
    expect((await call(actor, '/groups')).status).toBe(200)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'connected',
      subscriptions: [{ groupId: 'oc_class', mode: 'confirm' }],
    })
  })

  it.each([
    [99991677, 'token expire'],
    [99991668, 'token invalid'],
  ])('飞书提前判定访问凭据失效 %s 时续期并重读同一群列表', async (code, msg) => {
    const grant = await authorization()
    expect((await call(actor, grant.callback)).status).toBe(303)
    transport.mockClear()
    transport.mockResolvedValueOnce(Response.json({ code, msg }, { status: 401 }))

    const result = await call(actor, '/groups')
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ items: [{ id: 'oc_class' }] })
    expect(transport.mock.calls.map(([address]) => new URL(String(address)).pathname)).toEqual([
      '/open-apis/im/v1/chats',
      '/oauth/v3/token',
      '/open-apis/im/v1/chats',
    ])
    expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      'Bearer test-access-initial',
    )
    expect(new Headers(transport.mock.calls[2]?.[1]?.headers).get('authorization')).toBe(
      'Bearer test-access-rotated',
    )
  })

  it('接口明确不支持个人访问凭据时返回原错误并保留授权状态', async () => {
    const grant = await authorization()
    expect((await call(actor, grant.callback)).status).toBe(303)
    transport.mockClear()
    transport.mockResolvedValueOnce(
      Response.json({ code: 99991668, msg: 'user access token not supported' }, { status: 401 }),
    )
    const result = await call(actor, '/groups')
    expect(result.status).toBe(502)
    expect(await result.json()).toMatchObject({ error: { details: { code: 99991668 } } })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(await (await call(actor, '/settings')).json()).toMatchObject({
      authorization: 'connected',
    })
  })

  it('续期后仍被拒绝时保留飞书错误且只重试一次', async () => {
    const grant = await authorization()
    expect((await call(actor, grant.callback)).status).toBe(303)
    transport.mockClear()
    transport
      .mockResolvedValueOnce(
        Response.json({ code: 99991677, msg: 'token expire' }, { status: 401 }),
      )
      .mockResolvedValueOnce(Response.json(tokens('rotated')))
      .mockResolvedValueOnce(
        Response.json(
          { code: 99991677, msg: 'token expire' },
          {
            status: 401,
            headers: { 'x-tt-logid': 'read-rejected-after-refresh' },
          },
        ),
      )
    const result = await call(actor, '/groups')
    expect(result.status).toBe(502)
    expect(await result.json()).toMatchObject({
      error: { details: { code: 99991677, logId: 'read-rejected-after-refresh' } },
    })
    expect(transport).toHaveBeenCalledTimes(3)
  })

  it('暂停已失效授权的群，其他账号照常查新，重新授权后从原游标继续', async () => {
    const first = await authorization()
    expect((await call(actor, first.callback)).status).toBe(303)
    expect((await call(actor, '/subscriptions', 'PUT', { groupId: 'oc_class' })).status).toBe(200)
    const otherGrant = await call(other, '/authorize', 'POST')
    expect(otherGrant.status).toBe(200)
    const otherState = new URL(((await otherGrant.json()) as { url: string }).url).searchParams.get(
      'state',
    )
    expect((await call(other, `/callback?state=${otherState}&code=test-code`)).status).toBe(303)
    expect((await call(other, '/subscriptions', 'PUT', { groupId: 'oc_course' })).status).toBe(200)

    const sentAt = Math.floor(Date.now() / 1000) * 1000 - 45_000
    const cursor = new Date(sentAt - 10_000)
    await testDb
      .update(feishuSubscriptions)
      .set({ cursor })
      .where(inArray(feishuSubscriptions.userId, [actor.userId, other.userId]))
    await testDb
      .update(feishuAuthorizations)
      .set({ refreshExpiresAt: new Date(0) })
      .where(eq(feishuAuthorizations.userId, actor.userId))
    messagePage = (url) => {
      const groupId = url.searchParams.get('container_id')!
      return page([message(`om_${groupId}`, groupId, sentAt)])
    }

    const poll = new FeishuPoll(deps)
    expect(await poll.tick()).toMatchObject({
      status: 'success',
      stats: { groups: 1, messages: 1 },
    })
    const sub = eq(feishuSubscriptions.userId, actor.userId)
    const [waiting] = await testDb.select().from(feishuSubscriptions).where(sub)
    expect(waiting).toMatchObject({ cursor, lastError: null })
    await call(other, '/subscriptions/oc_course', 'DELETE')
    expect(await poll.tick()).toBeNull()

    const next = await authorization()
    expect((await call(actor, next.callback)).status).toBe(303)
    expect(await poll.tick()).toMatchObject({
      status: 'success',
      stats: { groups: 1, messages: 1 },
    })
    const resumed = await testDb
      .select()
      .from(feishuInbox)
      .where(eq(feishuInbox.subscriptionId, waiting!.id))
    expect(resumed).toMatchObject([{ messageId: 'om_oc_class', sentAt: new Date(sentAt) }])
  })

  it('分页途中飞书授权到期时保留游标，重新授权后重读完整窗口', async () => {
    const { classGroup, course } = await prepareInbox()
    const now = Math.floor(Date.now() / 1000) * 1000
    const cursor = new Date(now - 60_000)
    const group = eq(feishuSubscriptions.id, classGroup.id)
    await testDb.update(feishuSubscriptions).set({ cursor }).where(group)
    await testDb.delete(feishuSubscriptions).where(eq(feishuSubscriptions.id, course.id))
    messagePage = async (url) => {
      if (!url.searchParams.has('page_token')) {
        return page([message('om_staged', 'oc_class', now - 20_000, meetingText)], 'next')
      }
      await testDb
        .update(feishuAuthorizations)
        .set({ refreshExpiresAt: new Date(0) })
        .where(eq(feishuAuthorizations.userId, actor.userId))
      return page([message('om_late', 'oc_class', now - 10_000, meetingText)])
    }

    const poll = new FeishuPoll(deps)
    const readInbox = () =>
      testDb.select().from(feishuInbox).where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(await poll.tick()).toMatchObject({ stats: { ignored: 1, messages: 0 } })
    expect(await testDb.select().from(feishuSubscriptions).where(group)).toMatchObject([{ cursor }])
    expect(await readInbox()).toMatchObject([{ messageId: 'om_staged', processedAt: null }])

    const next = await authorization()
    expect((await call(actor, next.callback)).status).toBe(303)
    messagePage = (url) => {
      expect(Number(url.searchParams.get('start_time'))).toBe(cursor.getTime() / 1000 - 1)
      return page([message('om_current', 'oc_class', now - 20_000, deadlineText)])
    }
    expect(await poll.tick()).toMatchObject({ status: 'success', stats: { messages: 1 } })
    expect(await readInbox()).toMatchObject([{ messageId: 'om_current', text: deadlineText }])
  })

  it.each([true, false])('飞书授权到期暂停已保存通知，授权后只处理一次（开始前到期=%s）', async (beforeClaim) => {
    const { course } = await prepareInbox()
    const pending = eq(feishuInbox.subscriptionId, course.id)
    const expire = () =>
      testDb
        .update(feishuAuthorizations)
        .set({ refreshExpiresAt: new Date(0) })
        .where(eq(feishuAuthorizations.userId, actor.userId))
    await testDb.insert(feishuInbox).values({
      subscriptionId: course.id,
      messageId: 'om_queued_when_expired',
      sentAt: new Date(+course.cursor - 1000),
      text: deadlineText,
    })
    let alreadyExpired = beforeClaim
    if (alreadyExpired) await expire()
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (!alreadyExpired) {
          await expire()
          alreadyExpired = true
        }
        return extractionReply([deadline])
      },
    })
    const inbox = new FeishuInbox({ ...deps, agentModel: model })
    const getItems = () => testDb.select().from(tasks).where(eq(tasks.userId, actor.userId))
    const getTurns = () => testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    await inbox.tick()
    expect(model.doGenerateCalls).toHaveLength(beforeClaim ? 0 : 1)
    expect(await getItems()).toEqual([])
    expect(await getTurns()).toEqual([])
    expect(await testDb.select().from(feishuInbox).where(pending)).toMatchObject([
      { processedAt: null, text: deadlineText, lastError: null },
    ])

    const next = await authorization()
    expect((await call(actor, next.callback)).status).toBe(303)
    await testDb.update(feishuInbox).set({ retryAt: new Date(0) }).where(pending)
    await inbox.tick()
    await inbox.tick()
    expect(model.doGenerateCalls).toHaveLength(beforeClaim ? 1 : 2)
    expect(await getItems()).toMatchObject([{ title: deadline.title, source: 'feishu' }])
    expect(await getTurns()).toMatchObject([{ source: 'feishu', status: 'verified' }])
    expect(await testDb.select().from(feishuInbox).where(pending)).toMatchObject([
      { processedAt: expect.any(Date), text: '', lastError: null },
    ])
  })

  it.each([false, true])('查新失去租约后不保存迟到的页面或错误（上游拒绝=%s）', async (reject) => {
    const { classGroup, course } = await prepareInbox()
    const now = Math.floor(Date.now() / 1000) * 1000
    const cursor = new Date(now - 60_000)
    await testDb
      .update(feishuSubscriptions)
      .set({ cursor })
      .where(eq(feishuSubscriptions.id, classGroup.id))
    await testDb.delete(feishuSubscriptions).where(eq(feishuSubscriptions.id, course.id))
    const jobs = new JobsService(deps)
    const poll = new FeishuPoll(deps)
    messagePage = async () => {
      await testDb
        .update(jobRuns)
        .set({ startedAt: new Date(Date.now() - LEASE_MS - 1000) })
        .where(and(eq(jobRuns.kind, 'feishu_poll'), eq(jobRuns.status, 'running')))
      await jobs.reapExpiredLeases(null, 'feishu_poll')
      return reject
        ? Response.json({ code: 42, msg: '已被回收的请求返回' })
        : page([message('om_revoked_lease', 'oc_class', now - 10_000, meetingText)])
    }

    expect(await poll.tick()).toMatchObject({
      status: 'failed',
      errorSummary: expect.stringContaining('租约'),
    })
    const [group] = await testDb
      .select()
      .from(feishuSubscriptions)
      .where(eq(feishuSubscriptions.id, classGroup.id))
    expect(group).toMatchObject({ cursor, lastError: null })
    const readInbox = () =>
      testDb.select().from(feishuInbox).where(eq(feishuInbox.subscriptionId, classGroup.id))
    expect(await readInbox()).toHaveLength(0)

    messagePage = () => page([message('om_fresh', 'oc_class', now - 10_000, deadlineText)])
    expect(await poll.tick()).toMatchObject({ status: 'success', stats: { messages: 1 } })
    expect(await readInbox()).toMatchObject([{ messageId: 'om_fresh', text: deadlineText }])
  })

  it('刷新一次个人凭据，单群分页失败不阻断其余群，重跑不重复入库', async () => {
    const { callback } = await authorization()
    expect((await call(actor, callback)).status).toBe(303)
    for (const groupId of ['oc_class', 'oc_course'])
      expect((await call(actor, '/subscriptions', 'PUT', { groupId })).status).toBe(200)
    const now = Math.floor(Date.now() / 1000) * 1000
    const cursor = new Date(now - 59_500)
    await testDb
      .update(feishuSubscriptions)
      .set({ cursor })
      .where(eq(feishuSubscriptions.userId, actor.userId))
    await testDb
      .update(feishuAuthorizations)
      .set({ accessExpiresAt: cursor })
      .where(eq(feishuAuthorizations.userId, actor.userId))
    transport.mockClear()
    let fails = true
    messagePage = (url) => {
      const group = url.searchParams.get('container_id')!
      expect(['oc_class', 'oc_course']).toContain(group)
      if (group === 'oc_course') return page([message('course-1', group, now - 5000)])
      if (!url.searchParams.has('page_token'))
        return page(
          [
            message('first', group, now - 9000, fails ? '周五交材料' : '改为周四交材料'),
            {
              ...message('revoked', group, now - 8000, '这条通知随后撤回'),
              deleted: !fails,
            },
            { ...message('old', group, +cursor - 1), body: { content: '{' } },
            {
              ...message('after', group, Number(url.searchParams.get('end_time')) * 1000),
              body: null,
            },
            message('at-cursor', group, +cursor),
          ],
          'more',
        )
      if (fails)
        return Response.json(
          { code: 230027, msg: '缺少权限' },
          { headers: { 'x-tt-logid': 'test-log' } },
        )
      return page([message('first', group, now - 9000), message('second', group, now - 4000)])
    }
    const poll = new FeishuPoll(deps)
    const runIds: string[] = []
    try {
      const first = await poll.tick()
      if (first) runIds.push(first.id)
      expect(first?.status).toBe('partial')
      expect(
        transport.mock.calls.filter(([url]) => String(url).endsWith('/oauth/v3/token')),
      ).toHaveLength(1)
      expect(
        transport.mock.calls
          .filter(([url]) => String(url).includes('/messages'))
          .every(
            ([, init]) =>
              new Headers(init?.headers).get('authorization') === 'Bearer test-access-rotated',
          ),
      ).toBe(true)
      const classGroup = and(
        eq(feishuSubscriptions.userId, actor.userId),
        eq(feishuSubscriptions.groupId, 'oc_class'),
      )
      const [failed] = await testDb.select().from(feishuSubscriptions).where(classGroup)
      expect(failed?.cursor).toEqual(cursor)
      expect(failed?.lastError).toContain('test-log')
      const [accepted] = await testDb
        .insert(feishuInbox)
        .values({
          subscriptionId: failed!.id,
          messageId: 'accepted',
          sentAt: new Date(+cursor - 1000),
          text: '前一次完整查新留下的待处理通知',
        })
        .returning()
      const [advanced] = await testDb
        .select()
        .from(feishuSubscriptions)
        .where(
          and(
            eq(feishuSubscriptions.userId, actor.userId),
            eq(feishuSubscriptions.groupId, 'oc_course'),
          ),
        )
      expect(advanced?.cursor.getTime()).toBeGreaterThan(cursor.getTime())
      fails = false
      const second = await poll.tick()
      if (second) runIds.push(second.id)
      expect(second?.status).toBe('success')
      const rows = await testDb
        .select()
        .from(feishuInbox)
        .where(eq(feishuInbox.subscriptionId, failed!.id))
      expect(rows.map((row) => row.messageId).sort()).toEqual([
        'accepted',
        'at-cursor',
        'first',
        'second',
      ])
      expect(rows.find(({ messageId }) => messageId === 'accepted')).toEqual(accepted)
      expect(rows.find(({ messageId }) => messageId === 'first')?.text).toBe('改为周四交材料')
      expect(
        (await testDb.select().from(feishuSubscriptions).where(classGroup))[0]?.lastError,
      ).toBeNull()
      expect((await call(actor, '/subscriptions/oc_class', 'DELETE')).status).toBe(200)
      expect(
        await testDb.select().from(feishuInbox).where(eq(feishuInbox.subscriptionId, failed!.id)),
      ).toEqual([])
    } finally {
      for (const id of runIds) await testDb.delete(jobRuns).where(eq(jobRuns.id, id))
    }
  })
})
