import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import { FudanFetchError, parseCourseTablePage } from '@tm/shared/fudan'
import {
  agentArtifacts,
  agentDevices,
  agentMaterials,
  agentMemories,
  agentTasks,
  jobRuns,
  tasks,
} from '../src/db/schema.js'
import {
  AgentAutomationSources,
  readAssignmentSnapshot,
} from '../src/services/agent/automationSources.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { AgentMaterialsService } from '../src/services/agent/materials.js'
import { AgentMemoryService } from '../src/services/agent/memory.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentUploadsService } from '../src/services/agent/uploads.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { CredentialsService } from '../src/services/credentials.js'
import { FudanSyncService } from '../src/services/fudanSync.js'
import { JobsService, LEASE_MS } from '../src/services/jobs.js'
import { SemestersService } from '../src/services/semesters.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  stubElearningFetch,
  testDb,
  type TestActor,
} from './helpers.js'

const source = { kind: 'elearning_assignment' as const, courseId: '12', assignmentId: '34' }
const detail = () => ({
  id: 34,
  course_id: 12,
  name: '实验一',
  description: '<p>按要求完成实验</p><a href="/files/56/download?verifier=one">附件</a>',
  html_url: `${ELEARNING_TARGET.baseUrl}/courses/12/assignments/34`,
  due_at: '2026-12-01T00:00:00Z',
  lock_at: null,
  unlock_at: null,
  submission_types: ['online_upload'],
  locked_for_user: false,
  updated_at: '2026-11-01T00:00:00Z',
  submission: { workflow_state: 'unsubmitted', submitted_at: null as string | null },
})
const file = () => ({
  id: 56,
  display_name: '要求.pdf',
  'content-type': 'application/pdf',
  size: 120,
  url: `${ELEARNING_TARGET.baseUrl}/files/56/download?verifier=one`,
  locked_for_user: false,
  uuid: 'file-uuid',
  modified_at: '2026-11-01T00:00:00Z',
})
function school(fetchJson: FudanSession['fetchJson']): FudanSession {
  return {
    target: ELEARNING_TARGET,
    fetchJson,
    cookieHeader: () => 'school=fixture-cookie',
    fetchText: async () => {
      throw new Error('本测试不读文本')
    },
    fetchJsonPage: async () => {
      throw new Error('本测试不读分页')
    },
    fetchBinary: async () => {
      throw new Error('本测试不下载文件')
    },
  }
}
const actors: TestActor[] = []
const roots: string[] = []
afterEach(async () => {
  await flushBackground()
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('tm-source-materials-'))
      throw new Error('测试资料清理路径越界')
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

async function setup(localTool = false) {
  const actor = await createTestActor()
  actors.push(actor)
  const data = { detail: detail(), file: file() }
  let calls = 0,
    schoolCalls = 0
  const prompts: string[] = []
  const session = school(async (url) => {
    schoolCalls++
    return url.includes('/assignments/') ? structuredClone(data.detail) : structuredClone(data.file)
  })
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      calls++
      prompts.push(JSON.stringify(prompt))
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
          : [{ type: 'text', text: '本轮处理结果保留。' }],
        finishReason: {
          unified: localTool ? 'tool-calls' : 'stop',
          raw: localTool ? 'tool-calls' : 'stop',
        },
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
  await credentials.putAi(actor.userId, { apiKey: 'fixture-ai-key' })
  await credentials.putFudan(actor.userId, {
    username: 'fixture-school-user',
    password: 'fixture-school-password',
  })
  const capabilities = {
    protocolVersion: 1 as const,
    platform: 'win32' as const,
    runnerVersion: 'source-fixture',
    programs: [],
    workspaces: [
      { id: randomUUID(), path: 'D:\\tm-source-fixture', available: true, reason: null },
    ],
    tools: {
      fileAccess: 'workspace-write' as const,
      approval: 'ask' as const,
      executor: 'windows-job' as const,
      enforcement: 'partial' as const,
    },
  }
  const devices = new AgentDevicesService(deps)
  const binding = await devices.register(actor.userId, {
    name: '作业来源测试设备',
    kind: 'local',
    capabilities,
  })
  const identity = await devices.authenticate(`Bearer ${binding.token}`)
  const automations = new AgentAutomationsService(deps)
  const sources = new AgentAutomationSources(deps)
  const saved = await automations.create(actor.userId, {
    id: randomUUID(),
    definition: {
      instruction: '处理指定实验，保留成果，不提交。',
      sourceText: '电脑上线后处理这份实验，不提交。',
      source,
      startAt: new Date(Date.now() - 60_000).toISOString(),
      startBefore: null,
      executionTarget: { deviceId: binding.device.id, workspaceId: capabilities.workspaces[0]!.id },
      allowedAction: 'prepare_local',
      modelSteps: 5,
    },
  })
  const id = saved.runs[0]!.id
  const executions = new AgentExecutionsService(deps)
  const heartbeat = () => executions.heartbeat(identity, capabilities)
  const get = async () => (await automations.get(actor.userId, saved.rule.id)).runs[0]!
  const tick = async () => {
    await heartbeat()
    await automations.tick({ userId: actor.userId })
    await flushBackground()
  }
  return {
    actor,
    data,
    deps,
    session,
    saved,
    id,
    sources,
    automations,
    executions,
    identity,
    capabilities,
    prompts,
    get,
    tick,
    counts: () => ({ calls, schoolCalls }),
  }
}

/** 固定在持久等待后的有效模型段，资料操作走正式服务及数据库资格校验。 */
async function materialSetup() {
  const f = await setup(true)
  const root = await mkdtemp(join(tmpdir(), 'tm-source-materials-'))
  roots.push(root)
  f.deps.env = { ...f.deps.env, AGENT_STORAGE_ROOT: root }
  await testDb.insert(tasks).values({
    userId: f.actor.userId,
    title: '实验一',
    source: 'elearning',
    externalId: 'elearning|527|12|34',
  })
  await f.tick()
  const [row] = await testDb
    .update(agentTasks)
    .set({ runExpiresAt: new Date(Date.now() + 300_000) })
    .where(eq(agentTasks.id, f.id))
    .returning()
  const signal = new AbortController().signal
  const run = {
    taskId: f.id,
    token: row!.runToken!,
    signal,
    assertActive: () => signal.throwIfAborted(),
  }
  return { ...f, run, materials: new AgentMaterialsService(f.deps) }
}

describe('作业真实版本解析，学校网络为协议夹具', () => {
  it('签名、提交和教师更新时间单独变化不制造新输入；附件同大小替换可以识别', async () => {
    const data = { detail: detail(), file: file() }
    const session = school(async (url) => (url.includes('/assignments/') ? data.detail : data.file))
    const first = (await readAssignmentSnapshot(session, source)).snapshot
    data.detail.description = data.detail.description.replace('verifier=one', 'verifier=two')
    data.file.url += '&token=temporary'
    data.detail.updated_at = '2026-11-02T00:00:00Z'
    data.detail.submission = { workflow_state: 'submitted', submitted_at: '2026-11-02T00:00:00Z' }
    const receipt = (await readAssignmentSnapshot(session, source)).snapshot
    expect(receipt.version).toBe(first.version)
    expect(receipt.completed).toBe(true)
    data.file.modified_at = '2026-11-03T00:00:00Z'
    expect((await readAssignmentSnapshot(session, source)).snapshot.version).not.toBe(first.version)
  })
})

describe.skipIf(!hasDatabase)('自动作业来源：真实数据库，学校与模型为协议夹具', () => {
  it('指定作业开工前加载课程约定，等待期间同课程变更撤销旧资格，其他课程不影响', async () => {
    const f = await setup(true)
    const works = new AgentWorksService(f.deps)
    const memories = new AgentMemoryService(f.deps)
    const conversation = await works.createConversation(f.actor.userId, '约定来源')
    const message = '以后记住，通用回答简洁，课程12的实验用Python，课程99的实验用Java。'
    const input = {
      requestId: randomUUID(),
      message,
      mode: 'preview' as const,
      conversationId: conversation.id,
    }
    const work = await works.open(f.actor.userId, input)
    const token = randomUUID()
    await testDb.insert(agentTasks).values({
      id: input.requestId,
      userId: f.actor.userId,
      conversationId: conversation.id,
      workItemId: work.id,
      workRevision: work.revision,
      status: 'running',
      mode: 'preview',
      messages: [{ requestId: input.requestId, role: 'user', text: message }],
      runToken: token,
      runExpiresAt: new Date(Date.now() + 300_000),
    })
    const saved = []
    for (const entry of [
      { scope: { kind: 'account' as const, key: '' }, content: '通用回答简洁' },
      { scope: { kind: 'course' as const, key: '12' }, content: '课程12的实验用Python' },
      { scope: { kind: 'course' as const, key: '99' }, content: '课程99的实验用Java' },
    ]) {
      saved.push(
        await memories.save(
          f.actor.userId,
          {
            ...entry,
            topic: '实验约定',
            sourceQuote: message,
          },
          { taskId: input.requestId, requestId: input.requestId, token, message },
        ),
      )
    }
    await new AgentTasksService(f.deps).stop(f.actor.userId, input.requestId)
    await f.tick()
    expect(f.counts().calls).toBe(1)
    const prompt = JSON.parse(f.prompts[0]!) as {
      content: string | { type: string; text?: string }[]
    }[]
    const prefix = '当前工作与有效约定（约定不授予执行权限）：'
    const contextText = prompt
      .flatMap(({ content }) =>
        typeof content === 'string' ? [content] : content.flatMap((part) => part.text ?? []),
      )
      .find((text) => text.startsWith(prefix))!
    const context = JSON.parse(contextText.slice(prefix.length)) as {
      memories: { content: string }[]
    }
    expect(context.memories.map(({ content }) => content).sort()).toEqual(
      ['通用回答简洁', '课程12的实验用Python'].sort(),
    )
    const task = await new AgentTasksService(f.deps).get(f.actor.userId, f.id)
    expect((await works.get(f.actor.userId, task.workItemId!)).scopes).toEqual([
      { kind: 'course', key: source.courseId },
    ])
    const [row] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, f.id))
    expect(row!.memoryVersions).toEqual(
      expect.arrayContaining(saved.slice(0, 2).map(({ id, version }) => ({ id, version }))),
    )
    expect(row!.memoryVersions).toHaveLength(2)
    const { claim } = await f.executions.claim(f.identity)
    expect(claim).not.toBeNull()
    await testDb
      .update(agentMemories)
      .set({ content: '无关课程改用Kotlin', version: 2 })
      .where(eq(agentMemories.id, saved[2]!.id))
    expect(
      (await f.executions.renew(f.identity, claim!.execution.id, claim!.attemptId)).control,
    ).toBe('continue')
    await testDb
      .update(agentMemories)
      .set({ content: '当前课程改用Rust', version: 2 })
      .where(eq(agentMemories.id, saved[1]!.id))
    expect(
      (await f.executions.renew(f.identity, claim!.execution.id, claim!.attemptId)).control,
    ).toBe('stop')
    const receipt = await f.executions.result(f.identity, claim!.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim!.attemptId,
      outcome: 'succeeded',
      processesEnded: true,
      message: '按旧课程约定取得的迟到结果',
      report: f.capabilities,
      toolResult: { type: 'list_files', value: { entries: [], nextOffset: null } },
      logBytes: { stdout: 0, stderr: 0 },
    })
    expect(receipt.accepted).toBe(false)
    await flushBackground()
    expect(f.counts().calls).toBe(1)
  }, 90_000)

  it('设备离线不回读学校或调用模型，未开工的更新使用最新要求', async () => {
    const f = await setup()
    await testDb
      .update(agentDevices)
      .set({ lastSeenAt: new Date(0) })
      .where(eq(agentDevices.id, f.identity.id))
    await f.automations.tick({ userId: f.actor.userId })
    expect(f.counts()).toEqual({ calls: 0, schoolCalls: 0 })
    await f.sources.sync(f.actor.userId)
    const original = (await f.get()).latestSnapshot!.version
    f.data.detail.description += '<p>补充实验要求</p>'
    await f.tick()
    await f.automations.tick({ userId: f.actor.userId })
    const run = await f.get()
    expect(run.status).toBe('finished')
    expect(run.inputSnapshot!.version).not.toBe(original)
    expect(run.inputSnapshot!.version).toBe(run.latestSnapshot!.version)
    expect(f.counts().calls).toBe(1)
    expect(
      await testDb.select().from(agentTasks).where(eq(agentTasks.userId, f.actor.userId)),
    ).toHaveLength(1)
  }, 90_000)

  it('锁定作业记录本次检查以参与调度轮转，解锁后按最新要求开始', async () => {
    const f = await setup()
    f.data.detail.locked_for_user = true
    expect((await f.get()).checkedAt).toBeNull()
    await f.tick()
    expect(await f.get()).toMatchObject({
      status: 'waiting',
      checkedAt: expect.any(String),
      startedAt: null,
      inputSnapshot: null,
      latestSnapshot: { lockedForUser: true },
    })
    expect((await f.get()).reason).toContain('锁定')
    expect(f.counts().calls).toBe(0)
    f.data.detail.locked_for_user = false
    f.data.detail.description += '<p>开放时补充的要求</p>'
    await f.tick()
    await f.automations.tick({ userId: f.actor.userId })
    const run = await f.get()
    expect(run.status).toBe('finished')
    expect(run.inputSnapshot!.version).toBe(run.latestSnapshot!.version)
    expect(f.counts().calls).toBe(1)
  }, 90_000)

  it('完成后正文变化在原对话报告一次，旧成果和原输入保留且不自动重做', async () => {
    const f = await setup()
    await f.tick()
    await f.automations.tick({ userId: f.actor.userId })
    const before = await f.get()
    const [original] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, f.id))
    f.data.detail.description += '<p>改用新要求</p>'
    await Promise.all([f.sources.sync(f.actor.userId), f.sources.sync(f.actor.userId)])
    await f.sources.sync(f.actor.userId)
    await f.tick()
    const run = await f.get()
    expect(run.status).toBe('source_changed')
    expect(run.inputSnapshot).toEqual(before.inputSnapshot)
    expect(run.latestSnapshot!.version).not.toBe(run.inputSnapshot!.version)
    const records = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, f.actor.userId))
    expect(records).toHaveLength(2)
    expect(records.find((row) => row.id === f.id)?.messages).toEqual(original!.messages)
    const notice = records.find((row) => row.id !== f.id)!
    expect(notice.conversationId).toBe(f.saved.rule.conversationId)
    expect(notice.messages.every((message) => message.role === 'assistant')).toBe(true)
    expect(notice.messages[0]!.text).toContain('保留')
    expect(f.counts().calls).toBe(1)

    // 用户明确继续时另起手动运行，原自动实例和成果仍可追溯。
    const tasks = new AgentTasksService(f.deps)
    const continued = await tasks.start(f.actor.userId, {
      requestId: randomUUID(),
      message: '按新版要求继续处理，保留原有成果，不提交。',
      mode: 'preview',
      conversationId: f.saved.rule.conversationId,
      workItemId: original!.workItemId!,
      executionTarget: f.saved.rule.definition.executionTarget,
    })
    expect(continued.workItemId).toBe(original!.workItemId)
    expect(continued.workRevision).toBe(original!.workRevision + 1)
    expect(continued.status).toBe('needs_input')
    expect(continued.error).toBeNull()
    expect(continued.messages[0]?.role).toBe('user')
    expect(continued.messages.at(-1)?.text).toBe('本轮处理结果保留。')
    const work = await new AgentWorksService(f.deps).get(f.actor.userId, continued.workItemId!)
    expect(work.scopes).toContainEqual({ kind: 'course', key: source.courseId })
    await f.tick()
    expect(f.counts().calls).toBe(2)
    expect(await f.get()).toMatchObject({
      status: 'source_changed',
      inputSnapshot: before.inputSnapshot,
    })
    const preserved = await tasks.get(f.actor.userId, f.id)
    const [stored] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, f.id))
    expect(stored?.messages).toEqual(original!.messages)
    expect(preserved.messages).toEqual(original!.messages.slice(1))
    expect(preserved.superseded).toBe(true)
  }, 90_000)

  it('执行中同ID同大小附件替换撤销旧步骤资格，迟到回执不被采用', async () => {
    const f = await setup(true)
    await f.tick()
    const { claim } = await f.executions.claim(f.identity)
    expect(claim).not.toBeNull()
    f.data.file.modified_at = '2026-11-04T00:00:00Z'
    await f.sources.sync(f.actor.userId)
    expect((await f.get()).status).toBe('source_changed')
    const execution = await f.executions.get(f.actor.userId, claim!.execution.id)
    expect(
      (await f.executions.renew(f.identity, claim!.execution.id, claim!.attemptId)).control,
      JSON.stringify({ execution }),
    ).toBe('stop')
    const receipt = await f.executions.result(f.identity, claim!.execution.id, {
      receiptId: randomUUID(),
      attemptId: claim!.attemptId,
      outcome: 'succeeded',
      processesEnded: true,
      message: '旧输入的迟到读取结果',
      report: f.capabilities,
      toolResult: { type: 'list_files', value: { entries: [], nextOffset: null } },
      logBytes: { stdout: 0, stderr: 0 },
    })
    expect(receipt.accepted).toBe(false)
    await new AgentTasksService(f.deps).get(f.actor.userId, f.id)
    await f.tick()
    expect((await f.get()).status).toBe('source_changed')
    expect(f.counts().calls).toBe(1)
  }, 90_000)

  it('开工前回读到已提交时不调用模型，保存学校回执而非本地完成状态', async () => {
    const f = await setup()
    f.data.detail.submission = { workflow_state: 'graded', submitted_at: '2026-11-02T00:00:00Z' }
    await f.tick()
    expect(await f.get()).toMatchObject({
      status: 'not_needed',
      startedAt: null,
      inputSnapshot: null,
      latestSnapshot: {
        completed: true,
        submissionState: 'graded',
        submittedAt: '2026-11-02T00:00:00Z',
      },
    })
    expect(f.counts().calls).toBe(0)
  }, 60_000)

  it('已完成执行的作业保留原状态，同时记录学校提交和后续要求变化', async () => {
    const f = await setup()
    await f.tick()
    await f.automations.tick({ userId: f.actor.userId })
    const finished = await f.get()
    expect(finished.status).toBe('finished')

    f.data.detail.submission = { workflow_state: 'graded', submitted_at: '2026-11-06T00:00:00Z' }
    f.data.detail.locked_for_user = true
    await expect(f.sources.sync(f.actor.userId)).resolves.toEqual([])
    expect(await f.get()).toMatchObject({
      status: finished.status,
      reason: finished.reason,
      endedAt: finished.endedAt,
      latestSnapshot: { completed: true, lockedForUser: true, submissionState: 'graded' },
    })

    f.data.detail.description = '<p>老师补充了新版要求</p>'
    await expect(f.sources.sync(f.actor.userId)).resolves.toEqual([])
    expect(await f.get()).toMatchObject({
      status: 'source_changed',
      inputSnapshot: finished.inputSnapshot,
      endedAt: finished.endedAt,
    })
    expect(f.counts().calls).toBe(1)
  }, 60_000)

  it('学校回执早于调度回写时，仍保留已完成的执行', async () => {
    const f = await setup()
    await f.tick()
    expect((await f.get()).status).toBe('running')
    const [finished] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, f.id))
    expect(finished).toMatchObject({ status: 'needs_input', stopRequestedAt: null, error: null })

    f.data.detail.submission = { workflow_state: 'graded', submitted_at: '2026-11-06T00:00:00Z' }
    f.data.detail.locked_for_user = true
    await expect(f.sources.sync(f.actor.userId)).resolves.toEqual([])
    await f.automations.tick({ userId: f.actor.userId })

    expect(await f.get()).toMatchObject({
      status: 'finished',
      reason: null,
      endedAt: expect.any(String),
      latestSnapshot: { completed: true, lockedForUser: true, submissionState: 'graded' },
    })
    expect(await testDb.select().from(agentTasks).where(eq(agentTasks.id, f.id))).toEqual([
      finished,
    ])
    expect(f.counts().calls).toBe(1)
  }, 60_000)

  it('并发同步已记录学校锁定时，旧回读不能允许助手继续执行', async () => {
    const f = await setup(true)
    await f.tick()
    expect((await f.get()).latestSnapshot?.lockedForUser).toBe(false)

    const read = f.session.fetchJson
    let synchronized = false
    f.session.fetchJson = async (url, description) => {
      const result = await read(url, description)
      if (!synchronized && url.includes('/assignments/34?')) {
        synchronized = true
        f.data.detail.locked_for_user = true
        await expect(f.sources.sync(f.actor.userId)).resolves.toEqual([])
      }
      return result
    }

    await expect(
      f.sources.checkTask(f.actor.userId, f.id, new AbortController().signal),
    ).rejects.toThrow('学校作业要求、提交状态或开工资格已变化')
    expect(await f.get()).toMatchObject({ latestSnapshot: { lockedForUser: true } })
    expect(f.counts().calls).toBe(1)
  }, 60_000)

  it('来源字段缺失中断本次运行并保留原因，重复调度不重试；其他账号不能刷新', async () => {
    const f = await setup()
    const other = await createTestActor()
    actors.push(other)
    expect(await f.sources.refresh(other.userId, f.id)).toBeNull()
    expect(f.counts().schoolCalls).toBe(0)
    delete (f.data.detail as Partial<ReturnType<typeof detail>>).submission
    await expect(f.tick()).rejects.toThrow('学校作业操作失败')
    expect(await f.get()).toMatchObject({
      status: 'interrupted',
      startedAt: null,
      inputSnapshot: null,
      latestSnapshot: null,
      endedAt: expect.any(String),
    })
    expect((await f.get()).reason).toContain('submission')
    expect(f.counts().calls).toBe(0)
    const messages = new AgentTasksService(f.deps)
    const notice = await messages.conversation(f.actor.userId, {
      conversationId: f.saved.rule.conversationId,
    })
    expect(notice.tasks).toHaveLength(1)
    expect(notice.tasks[0]).toMatchObject({
      status: 'needs_input',
      result: null,
      messages: [
        {
          role: 'assistant',
          requestId: f.id,
          text: expect.stringContaining('submission'),
        },
      ],
    })
    await expect(messages.get(other.userId, notice.tasks[0]!.id)).rejects.toThrow('不存在')
    const before = f.counts()
    await f.tick()
    expect(f.counts()).toEqual(before)
    expect(
      await messages.conversation(f.actor.userId, { conversationId: f.saved.rule.conversationId }),
    ).toEqual(notice)
  }, 60_000)

  it.each([false, true])(
    '登记任务前教师改版（暂时锁定：%s）直接使用最新要求，原对话没有改版通知',
    async (locked) => {
      const f = await setup()
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => {
        enter = resolve
      })
      const blocked = new Promise<void>((resolve) => {
        release = resolve
      })
      const attachments = vi
        .spyOn(AgentUploadsService.prototype, 'attachments')
        .mockImplementationOnce(async () => {
          enter()
          await blocked
          return []
        })
      const pending = f.tick()
      let originalVersion: string | undefined
      try {
        await entered
        const before = await f.get()
        expect(before.status).toBe('starting')
        originalVersion = before.inputSnapshot?.version
        f.data.detail.description += '<p>开工前更新了实验要求</p>'
        f.data.detail.locked_for_user = locked
        await expect(f.sources.sync(f.actor.userId)).resolves.toEqual([])
      } finally {
        release()
        attachments.mockRestore()
      }
      await pending
      expect(f.counts().calls).toBe(0)
      if (locked) f.data.detail.locked_for_user = false
      await f.tick()
      const current = await f.get()
      expect(current.inputSnapshot?.version).toBe(current.latestSnapshot?.version)
      expect(current.inputSnapshot?.version).not.toBe(originalVersion)
      expect(f.counts().calls).toBe(1)
      const history = await new AgentTasksService(f.deps).conversation(f.actor.userId, {
        conversationId: f.saved.rule.conversationId,
      })
      expect(history.tasks.map(({ id }) => id)).toEqual([f.id])
    },
    60_000,
  )

  it('学校鉴权失败中断本次运行，后续定时扫描不反复尝试凭据', async () => {
    const f = await setup()
    let attempts = 0
    f.deps.elearningAuthenticate = async () => {
      attempts++
      throw new Error('学校认证拒绝此凭据 fixture-school-user fixture-school-password')
    }
    await expect(f.tick()).rejects.toThrow('学校认证拒绝此凭据')
    expect(await f.get()).toMatchObject({
      status: 'interrupted',
      endedAt: expect.any(String),
      reason: expect.stringContaining('学校认证拒绝此凭据'),
    })
    await f.tick()
    await f.tick()
    expect(attempts).toBe(1)
    expect(f.counts().calls).toBe(0)
    const notice = await new AgentTasksService(f.deps).conversation(f.actor.userId, {
      conversationId: f.saved.rule.conversationId,
    })
    expect(notice.tasks).toHaveLength(1)
    const message = notice.tasks[0]!.messages[0]!
    expect(message.role).toBe('assistant')
    expect(message.text).toContain('学校认证拒绝此凭据')
    expect(message.text).toContain(`${ELEARNING_TARGET.baseUrl}/courses/12/assignments/34`)
    expect(message.text).not.toContain('fixture-school-user')
    expect(message.text).not.toContain('fixture-school-password')
  }, 60_000)

  it.each(['撤销规则', '同时开工', '同步确认锁定'])(
    '%s后，先前尚未完成的核验失败不再中断作业或报告失败',
    async (change) => {
      const f = await setup()
      const read = f.session.fetchJson
      let begin!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => {
        begin = resolve
      })
      const blocked = new Promise<void>((resolve) => {
        release = resolve
      })
      f.session.fetchJson = async () => {
        f.session.fetchJson = read
        begin()
        await blocked
        throw new Error('先前的学校核验未能返回')
      }
      const pending = f.tick().then(
        () => null,
        (error: unknown) => error,
      )
      try {
        await entered
        if (change === '撤销规则') {
          await f.automations.revoke(f.actor.userId, f.saved.rule.id)
        } else if (change === '同时开工') {
          await f.tick()
        } else {
          f.data.detail.locked_for_user = true
          await expect(f.sources.sync(f.actor.userId)).resolves.toEqual([])
        }
      } finally {
        release()
      }
      expect(await pending).toBeNull()
      const run = await f.get()
      expect(run.status).toBe(
        change === '撤销规则' ? 'revoked' : change === '同时开工' ? 'running' : 'waiting',
      )
      if (change === '同步确认锁定') expect(run.latestSnapshot?.lockedForUser).toBe(true)
      expect(f.counts().calls).toBe(change === '同时开工' ? 1 : 0)
      const history = await new AgentTasksService(f.deps).conversation(f.actor.userId, {
        conversationId: f.saved.rule.conversationId,
      })
      expect(
        history.tasks.flatMap((task) => task.messages.map((message) => message.text)).join('\n'),
      ).not.toContain('先前的学校核验未能返回')
    },
    60_000,
  )

  it.each([1, 3])(
    '学校临时不可用 %s 次时，有限重试后开工或保留失败原因',
    async (failures) => {
      const f = await setup()
      const original = f.session.fetchJson
      let attempts = 0
      f.session.fetchJson = async (url, context) => {
        if (url.includes('/assignments/34?') && ++attempts <= failures)
          throw new FudanFetchError('学校作业接口返回 503', { status: 503 })
        return original(url, context)
      }
      if (failures === 1) {
        await f.tick()
        // 开工核验重试成功后，首次模型调用前还会重新核验一次。
        expect(attempts).toBe(3)
        expect((await f.get()).status).toBe('running')
        expect(f.counts().calls).toBe(1)
      } else {
        await expect(f.tick()).rejects.toThrow('学校作业接口返回 503')
        expect(attempts).toBe(3)
        expect(await f.get()).toMatchObject({ status: 'interrupted', startedAt: null })
        await f.tick()
        expect(attempts).toBe(3)
        expect(f.counts().calls).toBe(0)
        const history = await new AgentTasksService(f.deps).conversation(f.actor.userId, {
          conversationId: f.saved.rule.conversationId,
        })
        expect(history.tasks).toHaveLength(1)
        expect(history.tasks[0]?.messages[0]?.text).toContain('学校作业接口返回 503')
      }
    },
    60_000,
  )

  it('开工条件通过后，首次模型前的学校连接故障恢复后才执行', async () => {
    const f = await setup()
    const original = f.session.fetchJson
    let reads = 0
    f.session.fetchJson = async (url, context) => {
      if (url.includes('/assignments/34?') && ++reads === 2)
        throw new FudanFetchError('学校作业接口返回 503', { status: 503 })
      return original(url, context)
    }
    await f.tick()
    expect(reads).toBe(3)
    expect(f.counts().calls).toBe(1)
    await f.automations.tick({ userId: f.actor.userId })
    expect((await f.get()).status).toBe('finished')
  }, 60_000)

  it('一份作业的开工核验失败后，同一轮继续启动其他作业', async () => {
    const f = await setup()
    const otherRule = await f.automations.create(f.actor.userId, {
      id: randomUUID(),
      definition: {
        ...f.saved.rule.definition,
        source: { ...source, assignmentId: '35' },
      },
    })
    const otherRunId = otherRule.runs[0]!.id
    f.session.fetchJson = async (url) => {
      if (url.includes('/assignments/34?')) throw new Error('第一份作业的附件不可访问')
      if (url.includes('/assignments/35?')) {
        return {
          ...detail(),
          id: 35,
          html_url: `${ELEARNING_TARGET.baseUrl}/courses/12/assignments/35`,
        }
      }
      return file()
    }

    await expect(f.tick()).rejects.toThrow('第一份作业的附件不可访问')
    await flushBackground()
    expect((await f.get()).status).toBe('interrupted')
    const [started] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, otherRunId))
    expect(started?.userId).toBe(f.actor.userId)
    expect(f.counts().calls).toBe(1)
  }, 60_000)

  it('晚到的旧观察不能覆盖较新的输入版本', async () => {
    const f = await setup()
    const old = (await readAssignmentSnapshot(f.session, source)).snapshot
    f.data.detail.description += '<p>新版要求</p>'
    const latest = (await readAssignmentSnapshot(f.session, source)).snapshot
    await f.sources.observe(f.actor.userId, f.id, null, latest)
    await f.sources.observe(f.actor.userId, f.id, null, old)
    expect((await f.get()).latestSnapshot!.version).toBe(latest.version)
  }, 60_000)

  it.each([false, true])(
    '同一份作业有多个跟踪实例时只核对一次（上游失败=%s）',
    async (fail) => {
      const f = await setup()
      const second = await f.automations.create(f.actor.userId, {
        id: randomUUID(),
        definition: f.saved.rule.definition,
      })
      const read = f.session.fetchJson
      const visited: string[] = []
      f.session.fetchJson = async (url, context) => {
        visited.push(new URL(url).pathname)
        if (fail) throw new Error('作业详情临时不可访问')
        return read(url, context)
      }
      const failures = await f.sources.sync(f.actor.userId)
      expect(visited).toEqual(
        fail
          ? ['/api/v1/courses/12/assignments/34']
          : ['/api/v1/courses/12/assignments/34', '/api/v1/files/56'],
      )
      if (fail) {
        expect(failures).toMatchObject([
          { itemRef: '12/34', message: expect.stringContaining('作业详情临时不可访问') },
        ])
        return
      }
      expect(failures).toEqual([])
      const original = await f.get()
      const repeated = (await f.automations.get(f.actor.userId, second.rule.id)).runs[0]!
      expect(original.latestSnapshot).not.toBeNull()
      expect(repeated.latestSnapshot).toEqual(original.latestSnapshot)
    },
    60_000,
  )

  it('学校作业详情返回时同步已被接管，不改变旧成果或发送改版通知', async () => {
    const f = await setup()
    await f.tick()
    await f.automations.tick({ userId: f.actor.userId })
    const before = await f.get()
    expect(before.status).toBe('finished')
    const jobs = new JobsService(f.deps)
    const { run } = await jobs.acquire(f.actor.userId, 'daily_sync', 'manual', 'elearning')
    await new SemestersService(f.deps).save(f.actor.userId, {
      externalId: '527',
      name: '测试学期',
      startDate: '2025-01-01',
      endDate: '2030-01-01',
      weekCount: 18,
    })
    f.deps.elearningFetch = stubElearningFetch
    f.data.detail.description += '<p>旧同步返回的改版正文</p>'
    const read = f.session.fetchJson
    f.session.fetchJson = async (url, context) => {
      if (url.includes('/assignments/34?')) {
        await testDb
          .update(jobRuns)
          .set({ startedAt: new Date(Date.now() - LEASE_MS - 1000) })
          .where(eq(jobRuns.id, run.id))
        expect((await jobs.acquire(f.actor.userId, 'daily_sync', 'manual')).alreadyRunning).toBe(
          false,
        )
      }
      return read(url, context)
    }

    const sync = new FudanSyncService(f.deps)
    expect(await sync.run(f.actor.userId, run.id, 'elearning')).toMatchObject({
      status: 'failed',
      errorSummary: expect.stringContaining('租约'),
    })
    expect(await f.get()).toEqual(before)
    expect(
      await testDb.select().from(agentTasks).where(eq(agentTasks.userId, f.actor.userId)),
    ).toHaveLength(1)
  }, 60_000)

  it('每轮同步共用一次 eLearning 认证，已结束作业的变化只通知一次', async () => {
    const f = await setup()
    await f.tick()
    await f.automations.tick({ userId: f.actor.userId })
    expect((await f.get()).status).toBe('finished')
    const page = parseCourseTablePage(
      readFileSync(
        new URL(
          '../../../packages/shared/src/fudan/__fixtures__/course-table-page.html',
          import.meta.url,
        ),
        'utf8',
      ),
    )
    const courses = JSON.parse(
      readFileSync(
        new URL(
          '../../../packages/shared/src/elearning/__fixtures__/courses.json',
          import.meta.url,
        ),
        'utf8',
      ),
    )
    f.deps.fudanFetch = async () => ({
      semesters: page.semesters.map((semester) => ({ ...semester, weekCount: 18 })),
      currentSemesterId: page.currentSemesterId,
      courses: [],
      exams: [],
      unscheduledExams: [],
      papers: [],
      periods: [],
    })
    let authentications = 0
    let assignmentLists = 0
    delete f.deps.elearningFetch
    f.deps.elearningAuthenticate = async () => {
      authentications++
      return {
        ...f.session,
        fetchJsonPage: async (url) => {
          if (url.includes('/assignments?')) {
            assignmentLists++
            return { body: [], nextUrl: null }
          }
          return { body: courses, nextUrl: null }
        },
      }
    }
    f.data.detail.description += '<p>同步时发现的新要求</p>'
    const sync = new FudanSyncService(f.deps)
    for (let count = 0; count < 2; count++) {
      const lease = await sync.start(f.actor.userId, 'manual', count === 0 ? 'full' : 'elearning')
      expect(lease.alreadyRunning).toBe(false)
      await flushBackground()
      expect(
        (await testDb.select().from(jobRuns).where(eq(jobRuns.id, lease.run.id)))[0]!.status,
      ).toBe('success')
      expect(authentications).toBe(count + 1)
    }
    expect(assignmentLists).toBeGreaterThan(1)
    expect((await f.get()).status).toBe('source_changed')
    const reports = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, f.actor.userId))
    expect(
      reports.filter((row) => row.messages[0]?.text.includes('学校作业的正文、附件或要求有变化')),
    ).toHaveLength(1)
    expect(reports.filter((row) => row.messages[0]?.text.includes('首份教务安排'))).toHaveLength(1)
    expect(f.counts().calls).toBe(1)
  }, 90_000)

  it('开工核验后实际取得正文发生变化时不发布新资料，并在原对话报告', async () => {
    const f = await materialSetup()
    const fetchJson = f.session.fetchJson
    let reads = 0
    f.session.fetchJson = async (url, stage) => {
      if (url.includes('/assignments/')) {
        reads++
        f.data.detail.description += '<p>读取时老师更新正文</p>'
      }
      return fetchJson(url, stage)
    }
    await expect(f.materials.acquire(f.actor.userId, 'elearning|527|12|34', f.run)).rejects.toThrow(
      '实际取得的作业资料与开工输入不同',
    )
    expect(reads).toBe(1)
    expect((await f.get()).status).toBe('source_changed')
    expect(
      await testDb.select().from(agentMaterials).where(eq(agentMaterials.userId, f.actor.userId)),
    ).toHaveLength(0)
  }, 90_000)

  it('首次获取只读一次学校正文，回读已经保存的资料仍核对学校新版', async () => {
    const f = await materialSetup()
    const fetchJson = f.session.fetchJson
    const reads: string[] = []
    f.session.fetchJson = async (url, stage) => {
      reads.push(url)
      return fetchJson(url, stage)
    }
    const target = 'elearning|527|12|34'
    const material = await f.materials.acquire(f.actor.userId, target, f.run)
    expect(reads.filter((url) => url.includes('/assignments/'))).toHaveLength(1)
    expect(reads.filter((url) => url.includes('/files/'))).toHaveLength(1)
    f.data.detail.description += '<p>保存后更新正文</p>'
    await expect(f.materials.acquire(f.actor.userId, target, f.run)).rejects.toThrow(
      '学校作业要求、提交状态或开工资格已变化',
    )
    expect((await f.get()).status).toBe('source_changed')
    expect(await f.materials.read(f.actor.userId, material.id as string)).toMatchObject({
      text: expect.stringContaining('按要求完成实验'),
    })
  }, 90_000)

  it.each(['下载前', '下载中'])(
    '%s同大小附件替换时拒绝发布，已有教师正文仍可回读',
    async (when) => {
      const f = await materialSetup()
      const material = await f.materials.acquire(f.actor.userId, 'elearning|527|12|34', f.run)
      const fetchJson = f.session.fetchJson
      let fileReads = 0,
        downloads = 0
      f.session.fetchJson = async (url, stage) => {
        if (when === '下载前' && url.includes('/files/') && ++fileReads === 2)
          f.data.file.modified_at = '2026-11-05T00:00:00Z'
        return fetchJson(url, stage)
      }
      f.session.fetchBinary = async () => {
        downloads++
        if (when === '下载中') f.data.file.modified_at = '2026-11-05T00:00:00Z'
        const bytes = Buffer.alloc(f.data.file.size, 65)
        bytes.write('%PDF-1.7\n')
        return new Response(bytes, {
          headers: { 'content-type': 'application/pdf' },
        })
      }
      await expect(
        f.materials.download(f.actor.userId, material.id as string, '56', f.run),
      ).rejects.toThrow('学校作业要求、提交状态或开工资格已变化')
      expect((await f.get()).status).toBe('source_changed')
      expect(downloads).toBe(when === '下载前' ? 0 : 1)
      const artifacts = await testDb
        .select()
        .from(agentArtifacts)
        .where(eq(agentArtifacts.userId, f.actor.userId))
      const body = artifacts.find((row) => row.fileId === 'body')!
      expect(body.state).toBe('saved')
      expect(artifacts.some((row) => row.fileId === '56' && row.state === 'saved')).toBe(false)
      const saved = await f.materials.downloadSaved(f.actor.userId, body.id)
      expect(await new Response(saved.stream).text()).toContain('按要求完成实验')
    },
    90_000,
  )

  it.each(['提交', '锁定'])(
    '持久等待期间学校%s后设备停止，旧输入不能接续',
    async (change) => {
      const f = await setup(true)
      await f.tick()
      const { claim } = await f.executions.claim(f.identity)
      expect(claim).not.toBeNull()
      if (change === '提交')
        f.data.detail.submission = {
          workflow_state: 'submitted',
          submitted_at: '2026-11-06T00:00:00Z',
        }
      else f.data.detail.locked_for_user = true
      await f.sources.sync(f.actor.userId)
      expect(
        (await f.executions.renew(f.identity, claim!.execution.id, claim!.attemptId)).control,
      ).toBe('stop')
      await expect(
        f.sources.checkTask(f.actor.userId, f.id, new AbortController().signal),
      ).rejects.toThrow('学校作业要求、提交状态或开工资格已变化')
      expect(f.counts().calls).toBe(1)
    },
    90_000,
  )
})
