import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getRequestListener } from '@hono/node-server'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import { agentTaskResponseSchema } from '@tm/shared/contracts'
import { parseAssignments } from '@tm/shared/elearning'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import {
  agentArtifacts,
  agentAutomationRuns,
  agentDevices,
  agentExecutionOutput,
  agentExecutions,
  agentMaterials,
  agentSchoolSubmissions,
  agentSchoolWorkItems,
  agentTasks,
  agentWorkItems,
  jobRuns,
  tasks,
} from '../src/db/schema.js'
import {
  AgentSchoolSubmissions,
  createSchoolSubmissionTools,
} from '../src/services/agent/schoolSubmissions.js'
import { AgentService } from '../src/services/agent.js'
import { AgentMaterialsService } from '../src/services/agent/materials.js'
import { readAssignmentSnapshot } from '../src/services/agent/automationSources.js'
import { AgentUploadsService } from '../src/services/agent/uploads.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentContext } from '../src/services/agent/context.js'
import {
  coursePdfExperience,
  workspacePdfExperience,
} from '../src/services/agent/courseExperience.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { AgentCourseAutomations } from '../src/services/agent/courseAutomations.js'
import { inspectRunnerEnvironment, LocalAgentRunner } from '../src/runner/runtime.js'
import { listenForReviewFiles, reviewDeviceKey } from '../src/runner/reviewFiles.js'
import { CredentialsService } from '../src/services/credentials.js'
import { FudanSyncService } from '../src/services/fudanSync.js'
import { SemestersService } from '../src/services/semesters.js'
import { createApp } from '../src/app.js'
import { listenForFetch } from './http.js'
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

const actors: TestActor[] = [],
  roots: string[] = []
afterEach(async () => {
  await flushBackground()
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('tm-school-submission-'))
      throw new Error('清理目录越界')
    await rm(root, { recursive: true, force: true })
  }
}, 60000)
const source = { kind: 'elearning_assignment' as const, courseId: '12', assignmentId: '34' }
async function setup({ restrictExtensions = true, readUploadedFile = false } = {}) {
  const actor = await createTestActor()
  actors.push(actor)
  const root = await mkdtemp(join(tmpdir(), 'tm-school-submission-'))
  roots.push(root)
  const bytes = Buffer.from('%PDF-1.7\n协议测试夹具内容\n%%EOF')
  const remote = {
    id: 91,
    display_name: '成果.pdf',
    size: bytes.length,
    'content-type': 'application/pdf',
    uuid: 'remote-uuid',
    modified_at: '2026-11-01T00:00:00Z',
    locked_for_user: false,
    url: ELEARNING_TARGET.baseUrl + '/files/91/download',
  }
  const initial = {
    id: 77,
    assignment_id: 34,
    user_id: 8,
    submission_type: null as string | null,
    workflow_state: 'unsubmitted',
    attempt: null as number | null,
    submitted_at: null as string | null,
    extra_attempts: null,
    attachments: [] as (typeof remote)[],
  }
  const state = {
    receipt: structuredClone(initial),
    detail: {
      id: 34,
      course_id: 12,
      name: '实验',
      description: '<p>完成实验</p>',
      html_url: ELEARNING_TARGET.baseUrl + '/courses/12/assignments/34',
      due_at: '2027-01-01T00:00:00Z',
      lock_at: null,
      unlock_at: null,
      updated_at: '2026-11-01T00:00:00Z',
      submission_types: ['online_upload'],
      ...(restrictExtensions ? { allowed_extensions: ['pdf'] } : {}),
      allowed_attempts: 3,
      published: true,
      locked_for_user: false,
      submission: { workflow_state: 'unsubmitted', submitted_at: null as string | null },
    },
    posts: [] as string[],
    uploaded: null as Buffer | null,
    breakAt: null as 'prepare' | 'upload' | 'submit' | null,
    throwAfterSubmit: false,
    corruptRead: false,
    onPost: null as null | ((stage: string) => Promise<void>),
  }
  const session: FudanSession = {
    target: ELEARNING_TARGET,
    cookieHeader: () => 'school=fixture-secret',
    fetchText: async () => {
      throw new Error('不读页面')
    },
    fetchJsonPage: async () => {
      throw new Error('不分页')
    },
    fetchJson: async (url) =>
      structuredClone(
        url.includes('/submissions/self')
          ? state.receipt
          : url.includes('/api/v1/files/')
            ? remote
            : state.detail,
      ),
    fetchBinary: async () => {
      const content = state.uploaded ?? bytes
      return new Response(state.corruptRead ? Buffer.alloc(content.length) : content)
    },
    schoolRequest: async (url, init) => {
      const stage = url.endsWith('/files')
        ? 'prepare'
        : url.endsWith('/submissions')
          ? 'submit'
          : 'upload'
      state.posts.push(stage)
      if (state.onPost) await state.onPost(stage)
      if (state.breakAt === stage)
        throw new Error(
          '模拟' +
            stage +
            '断线 school=fixture-secret https://elearning.fudan.edu.cn/files/91?verifier=hidden',
        )
      if (stage === 'prepare')
        return Response.json({
          upload_url: ELEARNING_TARGET.baseUrl + '/files_api',
          upload_params: { policy: 'signed' },
        })
      if (stage === 'upload') {
        const chunks: Uint8Array[] = []
        for await (const part of init.body as unknown as AsyncIterable<Uint8Array>) {
          if (readUploadedFile) chunks.push(part)
        }
        if (readUploadedFile) {
          const form = await new Response(Buffer.concat(chunks), {
            headers: init.headers!,
          }).formData()
          const file = form.get('file')
          if (!(file instanceof File)) throw new Error('测试学校未接收到 PDF 文件')
          state.uploaded = Buffer.from(await file.arrayBuffer())
          remote.display_name = file.name
          remote.size = file.size
        }
        return Response.json(remote)
      }
      state.receipt = {
        ...initial,
        submission_type: 'online_upload',
        workflow_state: 'submitted',
        attempt: 1,
        submitted_at: '2026-11-16T00:00:00Z',
        attachments: [remote],
      }
      if (state.throwAfterSubmit) throw new Error('学校已受理但连接中断')
      return Response.json(state.receipt)
    },
  }
  const deps = makeTestDeps(testDb, { elearningAuthenticate: async () => session })
  deps.env = { ...deps.env, AGENT_STORAGE_ROOT: root }
  await new CredentialsService(deps).putFudan(actor.userId, {
    username: 'fixture-school-user',
    password: 'fixture-school-password',
  })
  const uploads = new AgentUploadsService(deps)
  const artifactId = randomUUID()
  await uploads.register(actor.userId, {
    id: artifactId,
    name: '成果.pdf',
    size: bytes.length,
    contentType: 'application/pdf',
  })
  await uploads.receive(actor.userId, artifactId, new Response(bytes), new AbortController().signal)
  const taskId = randomUUID()
  const work = await new AgentWorksService(deps).open(actor.userId, {
    requestId: taskId,
    message: '提交指定实验成果',
    mode: 'preview',
  })
  await testDb.insert(agentTasks).values({
    id: taskId,
    userId: actor.userId,
    conversationId: work.conversationId,
    workItemId: work.id,
    mode: 'preview',
    status: 'needs_input',
    messages: [
      {
        role: 'user',
        text: '提交指定实验成果',
        requestId: taskId,
        attachments: await uploads.attachments(actor.userId, [artifactId]),
      },
    ],
  })
  const service = new AgentSchoolSubmissions(deps)
  const draft = () =>
    service.prepare(actor.userId, taskId, { source, artifactIds: [artifactId], resubmit: false })
  const approve = async () => {
    const value = await draft()
    return service.approve(actor.userId, value.id, value.updatedAt)
  }
  return {
    actor,
    root,
    bytes,
    artifactId,
    taskId,
    work,
    state,
    deps,
    service,
    session,
    draft,
    approve,
  }
}

describe.skipIf(!hasDatabase)('学校提交精确批准与持久状态（真实DB、学校替身）', () => {
  it.runIf(process.platform === 'win32').each(['confirm', 'automatic'] as const)(
    '新作业从离线等待到本机 PDF 和双回执，重启和教师改版不重交（%s）',
    async (submission) => {
      const f = await setup({ readUploadedFile: true })
      const { userId, token } = f.actor
      const workspace = { id: randomUUID(), path: join(f.root, 'workspace') }
      const policy = { fileAccess: 'workspace-write', approval: 'never' } as const
      const skillRoot = fileURLToPath(new URL('../skills', import.meta.url))
      const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
      const renderer = join(skillRoot, 'markdown-to-pdf', 'render.mjs')
      const course = {
        id: '12',
        name: '测试实验课',
        courseCode: null,
        lessonCode: null,
        term: null,
      }
      let modelCalls = 0
      f.state.detail.description = '<p>计算 1+1，给出 PDF。</p>'
      // 用固定工具决策隔离模型表现，资料、命令、上传和提交仍走实际服务。
      const model = new MockLanguageModelV4({
        doGenerate: async ({ prompt }) => {
          const results = prompt.flatMap((message) =>
            message.role === 'tool'
              ? message.content.flatMap((part) =>
                  part.type === 'tool-result' && part.output.type === 'json'
                    ? [{ toolName: part.toolName, value: part.output.value }]
                    : [],
                )
              : [],
          )
          const calls = [
            ['get_assignment', { target: f.state.detail.html_url }],
            [
              'local_tool',
              {
                type: 'write_file',
                path: '34.md',
                content: '# 实验\n\n$1+1=2$\n',
                expectedSha256: null,
              },
            ],
            [
              'local_tool',
              {
                type: 'run_command',
                command: `& ${quote(process.execPath)} ${quote(renderer)} '34.md' '34.pdf'; exit $LASTEXITCODE`,
              },
            ],
            [
              'local_tool',
              { type: 'publish_file', path: '34.pdf', contentType: 'application/pdf' },
            ],
          ] as const
          const step = modelCalls++
          let call: readonly [string, object] | undefined = calls[step]
          if (step === 1) {
            const assignment = results.find(({ toolName }) => toolName === 'get_assignment')
            expect(JSON.stringify(assignment?.value)).toContain('计算 1+1')
          }
          if (step === 4) {
            const assignment = results.find(({ toolName }) => toolName === 'get_assignment')
            const published = results.filter(({ toolName }) => toolName === 'local_tool').at(-1)
            const materialId = (assignment?.value as { materialId?: string })?.materialId
            const artifactId = (published?.value as { executionId?: string })?.executionId
            expect(materialId).toBeTypeOf('string')
            expect(published?.value).toMatchObject({
              outcome: 'succeeded',
              result: { type: 'publish_file' },
            })
            call = [
              'prepare_school_submission',
              { materialId, artifactIds: [artifactId], resubmit: false },
            ]
          }
          const reason = call ? 'tool-calls' : 'stop'
          return {
            content: call
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: randomUUID(),
                    toolName: call[0],
                    input: JSON.stringify(call[1]),
                  },
                ]
              : [{ type: 'text', text: '实验 PDF 已生成。' }],
            finishReason: { unified: reason, raw: reason },
            warnings: [],
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          }
        },
      })
      const deps = {
        ...f.deps,
        agentModel: model,
        tz: {
          ...testTz,
          businessDate: () => testTz.businessDate(new Date('2026-11-30T06:00:00Z')),
        },
        fudanFetch: async () => {
          throw new Error('只查作业，不应请求教务')
        },
        elearningFetch: async (options: Parameters<typeof stubElearningFetch>[0]) => {
          const baseline = await stubElearningFetch(options)
          if (!baseline.term) throw new Error('测试数据缺少学期')
          const term = { ...baseline.term, id: '527' }
          return {
            term,
            availableTerms: [term],
            courses: [course],
            assignments: parseAssignments([f.state.detail], course),
          }
        },
      }
      await new CredentialsService(deps).putAi(userId, { apiKey: 'fixture-ai-key' })
      await new SemestersService(deps).save(userId, {
        externalId: '527',
        name: '测试学期',
        startDate: '2026-09-06',
        endDate: '2027-01-09',
        weekCount: 18,
      })
      await mkdir(workspace.path)
      const binding = await new AgentDevicesService(deps).register(userId, {
        name: '闭环测试设备',
        kind: 'local',
        capabilities: await inspectRunnerEnvironment([workspace], policy),
      })
      await testDb
        .update(agentDevices)
        .set({ lastSeenAt: new Date(0) })
        .where(eq(agentDevices.id, binding.device.id))
      const automations = new AgentAutomationsService(deps)
      const inventory = await new AgentCourseAutomations(deps).record(userId, '527', [course], [])
      const activeSince = new Date(Date.now() - 60_000).toISOString()
      const rule = await automations.create(userId, {
        id: randomUUID(),
        definition: {
          instruction: '完成实验，生成 PDF。',
          sourceText: '有新实验就完成并生成 PDF。',
          outputPath: workspace.path,
          startAt: activeSince,
          startBefore: null,
          executionTarget: { deviceId: binding.device.id, workspaceId: workspace.id },
          allowedAction: 'prepare_local',
          modelSteps: 10,
          courseSource: {
            termId: '527',
            courseIds: [course.id],
            inventoryId: inventory.id,
            includeExisting: [],
            submission,
            budget: { startsAt: activeSince, periodHours: 24, maxStarts: 2 },
          },
        },
      })
      const runs = () =>
        testDb.select().from(agentAutomationRuns).where(eq(agentAutomationRuns.userId, userId))
      const synchronize = async () => {
        const lease = await new FudanSyncService(deps).start(userId, 'manual', 'elearning')
        expect(lease.alreadyRunning).toBe(false)
        await flushBackground()
        const [job] = await testDb.select().from(jobRuns).where(eq(jobRuns.id, lease.run.id))
        expect(job).toMatchObject({
          status: 'success',
          detail: { sources: { elearning: { status: 'success' } } },
        })
      }
      await synchronize()
      await automations.tick({ userId })
      await flushBackground()
      const waiting = await runs()
      expect(waiting).toMatchObject([{ ruleId: rule.rule.id, status: 'waiting', startedAt: null }])
      expect(modelCalls).toBe(0)
      const id = waiting[0]!.id
      let app = createApp(deps)
      const { server, origin } = await listenForFetch(
        getRequestListener((request) => app.fetch(request)),
      )
      let runner: LocalAgentRunner | undefined
      try {
        const config = {
          version: 1 as const,
          server: origin,
          userId,
          deviceId: binding.device.id,
          protectedCredential: 'fixture',
          workspaces: [workspace],
          tools: policy,
        }
        const createRunner = () =>
          new LocalAgentRunner(
            config,
            binding.token,
            join(f.root, 'runner.json'),
            undefined,
            skillRoot,
          )
        const cycle = async () => {
          await runner!.cycle()
          await flushBackground()
        }
        const request = async (path: string, body?: object) => {
          const response = await fetch(origin + '/api/v1' + path, {
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
          })
          const payload = await response.json()
          expect(response.status, JSON.stringify(payload)).toBe(200)
          return payload
        }
        const readTask = async () =>
          agentTaskResponseSchema.parse(await request('/agent/tasks/' + id)).task
        runner = createRunner()
        await cycle()
        // 在仍有本机步骤待领取时重建 Web 服务和 Runner。
        expect((await readTask()).status).toBe('running')
        expect(modelCalls).toBeGreaterThan(0)
        await runner.close()
        app = createApp(deps)
        runner = createRunner()
        let task = await readTask()
        for (let step = 0; step < 10 && task.status === 'running'; step++) {
          await cycle()
          task = await readTask()
        }
        expect(task.error).toBeNull()
        expect(task.schoolSubmissions).toHaveLength(1)
        const draft = task.schoolSubmissions![0]!
        expect(draft.files).toMatchObject([{ name: '34.pdf', openOnDevice: true }])
        expect(draft.files[0]?.localReview).toBeDefined()
        expect((await readdir(workspace.path)).sort()).toEqual(['34.md', '34.pdf'])
        const pdfPath = join(workspace.path, '34.pdf')
        const pdf = await readFile(pdfPath)
        expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
        if (submission === 'confirm') {
          expect(draft.status).toBe('draft')
          expect(f.state.posts).toEqual([])
          await request('/agent/school-submissions/' + draft.id + '/approve', {
            clientUpdatedAt: draft.updatedAt,
          })
          await flushBackground()
        }
        const submitted = (await readTask()).schoolSubmissions![0]!
        expect(submitted).toMatchObject({
          status: 'submitted',
          responseReceipt: { attempt: 1 },
          verifiedReceipt: { attempt: 1 },
          files: [{ name: '34.pdf', stage: 'verified' }],
        })
        expect(submitted.responseReceipt).toEqual(submitted.verifiedReceipt)
        expect(f.state.uploaded).toEqual(pdf)
        const posts = ['prepare', 'upload', 'submit']
        expect(f.state.posts).toEqual(posts)
        expect(modelCalls).toBeGreaterThanOrEqual(5)
        const completedCalls = modelCalls
        await runner.close()
        app = createApp(deps)
        await new AgentSchoolSubmissions(deps).recover()
        runner = createRunner()
        await cycle()
        expect(f.state.posts).toEqual(posts)
        const original = (await runs())[0]!
        expect(original.inputSnapshot).not.toBeNull()
        f.state.detail.submission = {
          workflow_state: 'submitted',
          submitted_at: f.state.receipt.submitted_at,
        }
        f.state.detail.description = '<p>新版改算 2+2，给出 PDF。</p>'
        await synchronize()
        await synchronize()
        await cycle()
        const changed = await runs()
        expect(changed).toMatchObject([
          { id, status: 'source_changed', inputSnapshot: original.inputSnapshot },
        ])
        expect(changed[0]?.latestSnapshot?.version).not.toBe(original.inputSnapshot?.version)
        expect(task.conversationId).toBe(rule.rule.conversationId)
        const conversation = await testDb
          .select({ summary: agentTasks.summary })
          .from(agentTasks)
          .where(eq(agentTasks.conversationId, rule.rule.conversationId))
        expect(
          conversation.filter(
            ({ summary }) => summary === '学校作业输入变化，保留已有成果，等待用户继续',
          ),
        ).toHaveLength(1)
        expect(await readFile(pdfPath)).toEqual(pdf)
        expect((await readTask()).schoolSubmissions![0]).toMatchObject({
          id: submitted.id,
          status: 'submitted',
          responseReceipt: submitted.responseReceipt,
          verifiedReceipt: submitted.verifiedReceipt,
        })
        expect(modelCalls).toBe(completedCalls)
        expect(f.state.posts).toEqual(posts)
      } finally {
        await runner?.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
    120_000,
  )

  it('跨主题接续同一份作业，浏览与报告变化不覆盖已有成果的要求版本', async () => {
    const f = await setup()
    const { userId } = f.actor
    const draft = await f.draft()
    const works = new AgentWorksService(f.deps)
    const topic = await works.createConversation(userId, '实验作业')
    await testDb
      .update(agentTasks)
      .set({ summary: '完成源稿和 PDF，等待审核' })
      .where(eq(agentTasks.id, f.taskId))
    async function start(conversationId: string) {
      const input = {
        requestId: randomUUID(),
        conversationId,
        message: '继续作业',
        mode: 'execute' as const,
      }
      const work = await works.open(userId, input)
      const token = randomUUID()
      await testDb.insert(agentTasks).values({
        id: input.requestId,
        userId,
        conversationId,
        workItemId: work.id,
        mode: input.mode,
        status: 'running',
        messages: [{ role: 'user', text: input.message, requestId: input.requestId }],
        runToken: token,
        runExpiresAt: new Date(Date.now() + 60_000),
      })
      return { id: input.requestId, token }
    }
    const changed = { ...f.state.detail, description: '<p>修改后的实验要求</p>' }
    const { snapshot, parsed } = await readAssignmentSnapshot(f.session, source, changed)
    expect(snapshot.version).not.toBe(draft.inputSnapshot.version)
    const saveRead = async (taskId: string) => {
      await testDb.insert(agentMaterials).values({
        id: randomUUID(),
        userId,
        taskId,
        sourceId: 'elearning|18|12|34',
        detail: { ...parsed.detail, inputSnapshot: snapshot },
      })
    }
    const viewed = await start(f.work.conversationId)
    await saveRead(viewed.id)
    await testDb
      .update(agentTasks)
      .set({ status: 'needs_input' })
      .where(eq(agentTasks.id, viewed.id))
    expect(
      await testDb
        .select()
        .from(agentSchoolWorkItems)
        .where(eq(agentSchoolWorkItems.userId, userId)),
    ).toEqual([])
    expect((await f.service.get(userId, draft.id)).status).toBe('draft')

    const continued = await start(topic.id)
    await saveRead(continued.id)
    const workId = await works.archiveSchool(userId, continued.id, continued.token, source)
    expect(workId).toBe(f.work.id)
    await works.attach(userId, continued.id, continued.token, workId, true)
    expect(await works.schoolState(userId, workId, continued.id, source)).toMatchObject({
      previousInputVersion: draft.inputSnapshot.version,
      previousSubmission: { id: draft.id },
    })
    await testDb
      .update(agentTasks)
      .set({
        status: 'needs_input',
        summary: '旧约定已失效的做法',
        memoryVersions: [{ id: randomUUID(), version: 1 }],
      })
      .where(eq(agentTasks.id, continued.id))
    // 连续三轮以上的失效摘要也不能挡住仍可采用的旧成果。
    for (let index = 0; index < 3; index++) {
      const review = await start(topic.id)
      await works.attach(userId, review.id, review.token, workId, true)
      await testDb
        .update(agentTasks)
        .set({
          status: 'needs_input',
          summary: '又一次采用了已失效的约定',
          memoryVersions: [{ id: randomUUID(), version: 1 }],
        })
        .where(eq(agentTasks.id, review.id))
    }

    const next = await start(f.work.conversationId)
    expect(await works.archiveSchool(userId, next.id, next.token, source)).toBe(workId)
    await works.attach(userId, next.id, next.token, workId, true)
    expect(await works.schoolState(userId, workId, next.id, source)).toMatchObject({
      previousInputVersion: draft.inputSnapshot.version,
      previousSubmission: { id: draft.id },
    })
    const [nextRow] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, next.id))
    const context = new AgentContext(
      f.deps,
      userId,
      nextRow!,
      next.token,
      {
        requestId: next.id,
        message: '继续作业',
        mode: 'execute',
      },
      async () => {
        throw new Error('作业已有归档，无需再次关联')
      },
    )
    expect(await context.schoolWork(source, snapshot.version, null)).toMatchObject({
      inputChanged: true,
      priorResult: { taskId: f.taskId, summary: '完成源稿和 PDF，等待审核' },
    })
    expect((await works.history(userId, workId)).map(({ id }) => id)).toEqual(
      expect.arrayContaining([f.taskId, continued.id, next.id]),
    )
    const unrelated = await start(topic.id)
    const otherSource = { ...source, assignmentId: '35' }
    const otherWorkId = await works.archiveSchool(
      userId,
      unrelated.id,
      unrelated.token,
      otherSource,
    )
    expect(otherWorkId).not.toBe(workId)
    expect(await works.schoolState(userId, otherWorkId, unrelated.id, otherSource)).toEqual({
      previousInputVersion: null,
      priorResult: null,
      previousSubmission: null,
      previousFiles: [],
    })
  })

  it('从本轮资料绑定真实作业，工具预算到达时仍能回复已准备审核', async () => {
    const f = await setup()
    const materialId = randomUUID()
    const { snapshot, parsed } = await readAssignmentSnapshot(f.session, source, f.state.detail)
    await testDb.insert(agentMaterials).values({
      id: materialId,
      userId: f.actor.userId,
      taskId: f.taskId,
      sourceId: 'elearning|18|12|34',
      detail: { ...parsed.detail, inputSnapshot: snapshot },
    })
    const input = { materialId, artifactIds: [f.artifactId], resubmit: false }
    const readSchool = vi.spyOn(f.session, 'fetchJson')
    const unrelated = createSchoolSubmissionTools(f.deps, f.actor.userId, randomUUID(), () => {})
    await expect(
      unrelated.prepare_school_submission.execute!(input, {
        toolCallId: 'wrong-turn',
        messages: [],
        context: {},
      }),
    ).rejects.toThrow('本轮作业资料')
    expect(readSchool).not.toHaveBeenCalled()
    await new CredentialsService(f.deps).putAi(f.actor.userId, {
      apiKey: 'fixture-school-model-key',
    })
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    }
    let step = 0
    f.deps.agentModel = new MockLanguageModelV4({
      doGenerate: async ({ tools }) => {
        step++
        if (step === 9) {
          expect(tools ?? []).toHaveLength(0)
          return {
            content: [{ type: 'text', text: 'PDF 等待审核。' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          }
        }
        const toolName = step === 8 ? 'prepare_school_submission' : 'get_context'
        return {
          content: [
            {
              type: 'tool-call',
              toolCallId: `step-${step}`,
              toolName,
              input: JSON.stringify(step === 8 ? input : {}),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage,
          warnings: [],
        }
      },
    })
    const response = await new AgentService(f.deps).query(
      f.actor.userId,
      '审核后帮我交实验作业',
      undefined,
      undefined,
      {
        history: [],
        tools: (assertActive) =>
          createSchoolSubmissionTools(f.deps, f.actor.userId, f.taskId, assertActive),
      },
    )
    expect(response).toMatchObject({ status: 'completed', text: 'PDF 等待审核。' })
    expect(await f.service.list(f.actor.userId, f.taskId)).toMatchObject([
      { source, status: 'draft' },
    ])
    expect(f.state.posts).toEqual([])
  })

  it.each([
    { message: '把这周概率论作业做了，我审核后你再帮我交。', expected: 'draft' },
    { message: '把这周概率论作业做了，我自己交。', expected: 'skip' },
    { message: '把这周概率论作业做了，我审核后你再帮我交。', expected: 'updated' },
    { message: '把这周概率论作业做了，我审核后你再帮我交。', expected: 'ambiguous' },
  ])('PDF 已发布但模型直接回答时仅按当轮意图收尾（$expected）', async ({ message, expected }) => {
    const f = await setup()
    const materialId = randomUUID()
    const { snapshot, parsed } = await readAssignmentSnapshot(f.session, source, f.state.detail)
    await testDb.insert(agentMaterials).values({
      id: materialId,
      userId: f.actor.userId,
      taskId: f.taskId,
      sourceId: 'elearning|18|12|34',
      detail: { ...parsed.detail, inputSnapshot: snapshot },
    })
    if (expected === 'updated') f.state.detail.description = '<p>老师更新了实验要求</p>'
    await new CredentialsService(f.deps).putAi(f.actor.userId, {
      apiKey: 'fixture-school-model-key',
    })
    const material = {
      name: 'get_assignment',
      input: { target: f.state.detail.html_url },
      output: { id: materialId, submissionTypes: ['online_upload'] },
    }
    const publication = {
      name: 'local_tool',
      input: { type: 'publish_file', path: '成果.pdf' },
      output: {
        executionId: f.artifactId,
        outcome: 'succeeded',
        result: { type: 'publish_file', value: { contentType: 'application/pdf' } },
        downloadUrl: `/api/v1/agent/artifacts/${f.artifactId}/download`,
      },
    }
    let calls = 0
    f.deps.agentModel = new MockLanguageModelV4({
      doGenerate: async ({ prompt, tools }) => {
        calls++
        if (calls === 2) {
          expect(tools ?? []).toHaveLength(0)
          expect(prompt.filter((item) => item.role !== 'system')).toEqual([
            { role: 'user', content: [{ type: 'text', text: message }] },
          ])
        }
        return {
          content: [
            {
              type: 'text',
              text: calls === 1 ? 'PDF 可在下方下载。' : expected === 'skip' ? 'SKIP' : 'PREPARE',
            },
          ],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }
      },
    })
    const response = await new AgentService(f.deps).query(
      f.actor.userId,
      message,
      undefined,
      undefined,
      {
        history: [],
        priorTools: [
          material,
          ...(expected === 'ambiguous'
            ? [{ ...material, output: { ...material.output, id: randomUUID() } }]
            : []),
          publication,
        ],
        tools: (assertActive) =>
          createSchoolSubmissionTools(f.deps, f.actor.userId, f.taskId, assertActive),
      },
    )
    const drafts = await f.service.list(f.actor.userId, f.taskId)
    expect(calls).toBe(expected === 'ambiguous' ? 1 : 2)
    expect(response.status).toBe('completed')
    expect(response.text).toContain('PDF 可在下方下载。')
    expect(response.usage.totalTokens).toBe(calls * 2)
    expect(f.state.posts).toEqual([])
    if (expected === 'draft') {
      expect(drafts).toMatchObject([
        { status: 'draft', source, files: [{ artifactId: f.artifactId }] },
      ])
      expect(response.text).toContain('提交草稿已准备好')
      expect(response.tools).toMatchObject([
        { name: 'prepare_school_submission', input: { materialId, resubmit: false } },
      ])
    } else {
      expect(drafts).toEqual([])
      if (expected === 'updated') {
        expect(response.text).toContain('作业要求或附件版本已变化')
      } else {
        expect(response.tools).toEqual([])
      }
    }
  })

  it('只读核验期间用户停止，不能在迟到结果上发布提交草稿', async () => {
    const f = await setup(),
      read = f.session.fetchJson
    f.session.fetchJson = async (url, stage) => {
      const value = await read(url, stage)
      if (url.includes('/submissions/self'))
        await testDb
          .update(agentTasks)
          .set({ stopRequestedAt: new Date() })
          .where(eq(agentTasks.id, f.taskId))
      return value
    }
    await expect(f.draft()).rejects.toThrow('未发布提交草稿')
    expect(await f.service.list(f.actor.userId, f.taskId)).toEqual([])
    expect(f.state.posts).toEqual([])
  })
  it('Canvas 未配置扩展名也可准备只读草稿，重复批准及并发执行只提交一次并保存双回执', async () => {
    const f = await setup({ restrictExtensions: false }),
      draft = await f.draft()
    expect(f.state.posts).toEqual([])
    const approved = await Promise.all([
      f.service.approve(f.actor.userId, draft.id, draft.updatedAt),
      f.service.approve(f.actor.userId, draft.id, draft.updatedAt),
    ])
    expect(approved.every((value) => value.status === 'approved')).toBe(true)
    await Promise.all([
      f.service.execute(f.actor.userId, draft.id),
      f.service.execute(f.actor.userId, draft.id),
    ])
    expect(f.state.posts).toEqual(['prepare', 'upload', 'submit'])
    const result = await f.service.get(f.actor.userId, draft.id)
    expect(result).toMatchObject({
      status: 'submitted',
      files: [{ stage: 'verified', schoolFileId: '91' }],
    })
    expect(result.responseReceipt).toEqual(result.verifiedReceipt)
    const [saved] = await testDb
      .select()
      .from(agentSchoolSubmissions)
      .where(eq(agentSchoolSubmissions.id, draft.id))
    expect(saved!.rawResponse).toMatchObject({ id: 77, attempt: 1 })
    const [task] = await testDb.select().from(agentTasks).where(eq(agentTasks.id, f.taskId))
    expect(task!.activity.map((entry) => entry.label)).toEqual([
      '正在上传学校作业文件',
      '学校文件已上传并核对内容',
      '正在提交学校作业',
      '学校提交回执与回读核验一致',
    ])
    const other = await createTestActor()
    actors.push(other)
    for (const path of ['', '/approve', '/stop', '/reconcile']) {
      const response = await createApp(f.deps).request(
        '/api/v1/agent/school-submissions/' + draft.id + path,
        {
          method: path ? 'POST' : 'GET',
          headers: other.headers,
          ...(path === '/approve'
            ? { body: JSON.stringify({ clientUpdatedAt: draft.updatedAt }) }
            : {}),
        },
      )
      expect(response.status).toBe(404)
    }
    await f.service.execute(f.actor.userId, draft.id)
    await f.service.reconcile(f.actor.userId, draft.id)
    expect(f.state.posts).toHaveLength(3)
  })
  it('本机 PDF 从原文件名准备提交，只有草稿持有人能打开精确原件', async () => {
    const f = await setup()
    const workspace = { id: randomUUID(), path: 'D:\\Learn' }
    const devices = new AgentDevicesService(f.deps)
    const register = () =>
      devices.register(f.actor.userId, {
        name: '本机',
        kind: 'local',
        capabilities: {
          platform: 'win32',
          protocolVersion: 1,
          runnerVersion: '0.1.0',
          opensReviewFiles: true,
          tools: {
            executor: 'windows-job',
            enforcement: 'partial',
            fileAccess: 'workspace-write',
            approval: 'ask',
          },
          programs: [],
          workspaces: [{ ...workspace, available: true, reason: null }],
        },
      })
    const origin = 'https://assistant.example'
    const open = vi.fn(async (_target: unknown) => {})
    // 设备编号决定审核端口。仅在端口已占用或受系统保留时更换测试设备。
    let identity
    for (let attempt = 1; ; attempt++) {
      const enrolled = await register()
      identity = await devices.authenticate('Bearer ' + enrolled.token)
      try {
        const close = await listenForReviewFiles(
          identity.id,
          [origin],
          reviewDeviceKey(identity.credentialHash, f.deps.env.SESSION_SECRET),
          open,
        )
        onTestFinished(close)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= 5 || (code !== 'EACCES' && code !== 'EADDRINUSE')) throw error
        await devices.revoke(f.actor.userId, identity.id)
      }
    }
    const attemptId = randomUUID()
    const published = {
      id: f.artifactId,
      userId: f.actor.userId,
      workItemId: f.work.id,
      workRevision: f.work.revision,
      memoryFingerprint: '',
      deviceId: identity.id,
      toolCallId: 'publish',
      spec: {
        kind: 'local_tool' as const,
        workspace,
        requiredPrograms: [],
        policy: { fileAccess: 'workspace-write' as const, approval: 'ask' as const },
        operation: {
          type: 'publish_file' as const,
          path: '概率论/12.pdf',
          name: '成果.pdf',
          contentType: 'application/pdf',
        },
      },
      status: 'succeeded' as const,
      attemptId,
      leaseExpiresAt: new Date(),
      endedAt: new Date(),
    }
    await testDb.insert(agentExecutions).values(published)
    await testDb
      .update(agentArtifacts)
      .set({ executionId: published.id, runToken: attemptId, upload: false, fileId: 'output' })
      .where(eq(agentArtifacts.id, f.artifactId))
    const { parsed, snapshot } = await readAssignmentSnapshot(f.session, source, f.state.detail)
    const beforePublication = new Date(Date.now() - 30_000)
    await testDb.insert(agentMaterials).values({
      id: randomUUID(),
      userId: f.actor.userId,
      taskId: f.taskId,
      sourceId: 'elearning|18|12|34',
      detail: { ...parsed.detail, inputSnapshot: snapshot },
      createdAt: beforePublication,
    })
    const target = {
      deviceId: identity.id,
      workspaceId: workspace.id,
      workspace,
      policy: published.spec.policy,
    }
    const next = { ...source, assignmentId: '35' }
    const experience = () => coursePdfExperience(f.deps, f.actor.userId, next, target)
    expect(await experience()).toBeNull()
    const renderer = {
      ...published,
      id: randomUUID(),
      toolCallId: 'render',
      spec: {
        ...published.spec,
        operation: {
          type: 'run_command' as const,
          command: "node 'D:\\skills\\markdown-to-pdf\\render.mjs' '12.md' '12.pdf'",
        },
      },
      createdAt: beforePublication,
      endedAt: beforePublication,
      result: {
        receiptId: randomUUID(),
        attemptId,
        outcome: 'succeeded' as const,
        processesEnded: true,
        message: '命令已结束',
        report: null,
        toolResult: { type: 'run_command' as const, value: { exitCode: 0 } },
      },
    }
    await testDb.insert(agentExecutions).values(renderer)
    const log = (sha256: string) => {
      const text = JSON.stringify({
        method: 'markdown-to-pdf',
        version: 1,
        sha256,
        bytes: f.bytes.length,
        pages: 1,
        path: 'D:\\Learn\\12.pdf',
        ignored: '旧题与临时路径不得进入下一轮',
      })
      return { data: Buffer.from(text).toString('base64'), byteLength: Buffer.byteLength(text) }
    }
    const [output] = await testDb
      .insert(agentExecutionOutput)
      .values({
        userId: f.actor.userId,
        executionId: renderer.id,
        stream: 'stdout',
        offset: 0,
        ...log('0'.repeat(64)),
      })
      .returning({ id: agentExecutionOutput.id })
    expect(await experience()).toBeNull()
    await testDb
      .update(agentExecutionOutput)
      .set(log(createHash('sha256').update(f.bytes).digest('hex')))
      .where(eq(agentExecutionOutput.id, output!.id))
    expect(await experience()).toEqual({
      skill: 'markdown-to-pdf',
      receiptVersion: 1,
      artifactId: f.artifactId,
      verifiedAt: expect.any(String),
    })
    expect(await coursePdfExperience(f.deps, f.actor.userId, source, target)).toBeNull()
    expect(
      await coursePdfExperience(f.deps, f.actor.userId, { ...next, courseId: '13' }, target),
    ).toBeNull()
    expect(
      await coursePdfExperience(f.deps, f.actor.userId, next, {
        ...target,
        workspace: { ...workspace, path: 'D:\\Other' },
      }),
    ).toBeNull()
    const draft = await f.draft()
    expect(draft.files).toMatchObject([{ name: '12.pdf', openOnDevice: true }])

    const other = await createTestActor()
    actors.push(other)
    expect(await coursePdfExperience(f.deps, other.userId, next, target)).toBeNull()
    const works = new AgentWorksService(f.deps)
    const scope = { kind: 'course' as const, key: '实验方法' }
    const prior = await works.open(f.actor.userId, {
      requestId: randomUUID(),
      message: '完成上一份本机实验',
      mode: 'execute',
    })
    await works.scopes(f.actor.userId, prior.id, prior.revision, [scope])
    await works.scopes(f.actor.userId, f.work.id, f.work.revision, [scope])
    const input = {
      requestId: randomUUID(),
      message: '完成实验方法的新作业',
      mode: 'execute' as const,
    }
    const current = await works.open(f.actor.userId, input)
    const targetWork = { id: current.id, scopes: [scope] }
    const workspaceExperience = () =>
      workspacePdfExperience(f.deps, f.actor.userId, targetWork, target)
    expect(await workspaceExperience()).toBeNull()
    const local = { workItemId: prior.id, workRevision: prior.revision }
    const renderId = randomUUID()
    const publishId = randomUUID()
    await testDb.insert(agentTasks).values({
      ...local,
      id: randomUUID(),
      userId: f.actor.userId,
      conversationId: prior.conversationId,
      mode: 'execute',
      status: 'needs_input',
      messages: [],
    })
    await testDb.insert(agentExecutions).values([
      { ...renderer, ...local, id: renderId },
      { ...published, ...local, id: publishId },
    ])
    const diagnostic = Buffer.from('patched: 图例已调整\r\n{"embedded":1}\r\n')
    const receipt = Buffer.from(
      log(createHash('sha256').update(f.bytes).digest('hex')).data,
      'base64',
    )
    const chunks = [diagnostic, receipt.subarray(0, 72), receipt.subarray(72)]
    let offset = 0
    await testDb.insert(agentExecutionOutput).values(
      chunks.map((chunk) => {
        const row = {
          userId: f.actor.userId,
          executionId: renderId,
          stream: 'stdout' as const,
          offset,
          byteLength: chunk.length,
          data: chunk.toString('base64'),
        }
        offset += chunk.length
        return row
      }),
    )
    const [original] = await testDb
      .select()
      .from(agentArtifacts)
      .where(eq(agentArtifacts.id, f.artifactId))
    const localArtifactId = randomUUID()
    await testDb
      .insert(agentArtifacts)
      .values({ ...original!, id: localArtifactId, executionId: publishId })
    const expectedExperience = {
      skill: 'markdown-to-pdf',
      receiptVersion: 1,
      artifactId: localArtifactId,
      verifiedAt: expect.any(String),
    }
    expect(await workspaceExperience()).toEqual(expectedExperience)
    expect(
      await workspacePdfExperience(
        f.deps,
        f.actor.userId,
        { id: prior.id, scopes: [scope] },
        target,
      ),
    ).toBeNull()
    expect(
      await workspacePdfExperience(
        f.deps,
        f.actor.userId,
        { ...targetWork, scopes: [{ ...scope, kind: 'project' }] },
        target,
      ),
    ).toBeNull()
    expect(
      await workspacePdfExperience(
        f.deps,
        f.actor.userId,
        { ...targetWork, scopes: [scope, { ...scope, key: '其他课' }] },
        target,
      ),
    ).toBeNull()
    expect(await workspacePdfExperience(f.deps, other.userId, targetWork, target)).toBeNull()
    expect(
      await workspacePdfExperience(f.deps, f.actor.userId, targetWork, {
        ...target,
        workspace: { ...workspace, path: 'D:\\Other' },
      }),
    ).toBeNull()
    const token = randomUUID()
    const [currentTask] = await testDb
      .insert(agentTasks)
      .values({
        id: input.requestId,
        userId: f.actor.userId,
        conversationId: current.conversationId,
        workItemId: current.id,
        workRevision: current.revision,
        mode: input.mode,
        status: 'running',
        runToken: token,
        messages: [],
      })
      .returning()
    const context = new AgentContext(
      f.deps,
      f.actor.userId,
      currentTask!,
      token,
      input,
      async () => currentTask!,
    )
    expect(JSON.stringify(await context.initial(target))).not.toContain(localArtifactId)
    const toolRun = context.tools(() => {}, target).use_memory_scope
    expect(
      await toolRun.execute!(scope, { toolCallId: 'scope', messages: [], context: {} }),
    ).toMatchObject({ courseExperience: expectedExperience })
    expect(JSON.stringify(await context.initial(target))).toContain(localArtifactId)
    const [listed] = await f.service.list(f.actor.userId, f.taskId)
    const grant = listed?.files[0]?.localReview
    expect(grant).toBeDefined()
    expect(await f.service.list(other.userId, f.taskId)).toEqual([])
    await testDb
      .update(agentTasks)
      .set({
        workRevision: f.work.revision,
        activity: [
          {
            id: randomUUID(),
            at: new Date().toISOString(),
            kind: 'tool_completed',
            label: '发布 PDF',
            details: { output: { executionId: published.id } },
          },
        ],
      })
      .where(eq(agentTasks.id, f.taskId))
    const unrelatedId = randomUUID()
    await testDb.insert(agentTasks).values({
      id: unrelatedId,
      userId: f.actor.userId,
      conversationId: f.work.conversationId,
      workItemId: f.work.id,
      workRevision: f.work.revision,
      mode: 'preview',
      status: 'verified',
      messages: [],
    })
    const history = new AgentTasksService(f.deps)
    const page = await history.conversation(f.actor.userId)
    const publishedTask = page.tasks.find(({ id }) => id === f.taskId)
    expect(publishedTask?.schoolSubmissions).toEqual([listed])
    expect(publishedTask?.artifacts).toMatchObject([{ id: f.artifactId, version: 1 }])
    expect(page.tasks.find(({ id }) => id === unrelatedId)).toMatchObject({
      schoolSubmissions: [],
      artifacts: [],
    })
    expect((await history.conversation(other.userId)).tasks).toEqual([])
    {
      const reviewUrl = `http://127.0.0.1:${grant!.port}/review-pdf`
      const request = (ticket: string, requestOrigin = origin) =>
        fetch(reviewUrl, {
          method: 'POST',
          headers: { Origin: requestOrigin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket }),
        })
      expect((await request(grant!.ticket, 'https://other.example')).status).toBe(403)
      expect((await request(grant!.ticket + '0')).status).toBe(403)
      expect((await request(grant!.ticket)).status).toBe(204)
      expect(open).toHaveBeenCalledExactlyOnceWith({
        workspace,
        path: published.spec.operation.path,
        size: draft.files[0]!.size,
        sha256: draft.files[0]!.sha256,
      })
    }
    const url = '/api/v1/agent/school-submissions/' + draft.id + '/open-file'
    const app = createApp(f.deps)
    const request = (actor: TestActor, artifactId: string) =>
      app.request(url, {
        method: 'POST',
        headers: actor.headers,
        body: JSON.stringify({ artifactId }),
      })
    expect((await request(other, f.artifactId)).status).toBe(404)
    expect((await request(f.actor, randomUUID())).status).toBe(404)
    const response = await request(f.actor, f.artifactId)
    expect(response.status).toBe(200)
    const { id } = (await response.json()) as { id: string }
    const { claim } = await new AgentExecutionsService(f.deps).claim(identity)
    expect(claim?.execution).toMatchObject({
      id,
      spec: {
        workspace,
        operation: {
          type: 'open_review_file',
          path: published.spec.operation.path,
          size: draft.files[0]!.size,
          sha256: draft.files[0]!.sha256,
        },
      },
    })
    expect(f.state.posts).toEqual([])
    const approved = await f.service.approve(f.actor.userId, draft.id, draft.updatedAt)
    expect(approved).toMatchObject({ status: 'approved', files: [{ name: '12.pdf' }] })
  })
  it('同作业不同草稿互斥；错误版本不能批准', async () => {
    const f = await setup(),
      first = await f.draft(),
      second = await f.draft()
    await expect(
      f.service.approve(f.actor.userId, first.id, '2000-01-01T00:00:00Z'),
    ).rejects.toThrow('草稿已变化')
    const results = await Promise.allSettled([
      f.service.approve(f.actor.userId, first.id, first.updatedAt),
      f.service.approve(f.actor.userId, second.id, second.updatedAt),
    ])
    expect(results.filter((value) => value.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((value) => value.status === 'rejected')).toHaveLength(1)
    expect(f.state.posts).toEqual([])
  })
  it('批准后文件字节变化、事项新要求、学校锁定均阻断第一个POST', async () => {
    for (const kind of ['file', 'work', 'lock'] as const) {
      const f = await setup(),
        approved = await f.approve()
      if (kind === 'file') {
        const [file] = await testDb
          .select()
          .from(agentArtifacts)
          .where(eq(agentArtifacts.id, f.artifactId))
        await writeFile(
          join(f.root, f.actor.userId, file!.storageId!),
          Buffer.alloc(f.bytes.length),
        )
      }
      if (kind === 'work')
        await testDb
          .update(agentWorkItems)
          .set({ revision: 2 })
          .where(eq(agentWorkItems.id, f.work.id))
      if (kind === 'lock') f.state.detail.locked_for_user = true
      const result = await f.service.execute(f.actor.userId, approved.id)
      expect(['failed', 'invalidated']).toContain(result.status)
      expect(result.error).toBeTruthy()
      expect(f.state.posts).toEqual([])
    }
  })
  it('学校正文变化使批准失效并保留成果', async () => {
    const f = await setup(),
      approved = await f.approve()
    f.state.detail.description = '<p>老师增加新的要求</p>'
    expect(await f.service.execute(f.actor.userId, approved.id)).toMatchObject({
      status: 'invalidated',
    })
    expect(f.state.posts).toEqual([])
    expect(
      await new AgentUploadsService(f.deps).attachments(f.actor.userId, [f.artifactId]),
    ).toHaveLength(1)
  })
  it.each(['教师正文', '附件版本'] as const)(
    '读取后%s有变化时不为旧成果建立新版草稿',
    async (kind) => {
      const f = await setup()
      f.state.detail.description = '<p>完成实验</p><a href="/courses/12/files/91/download">原件</a>'
      const read = f.session.fetchJson
      let changed = false
      f.session.fetchJson = async (url, stage) => {
        const raw = await read(url, stage)
        return changed &&
          kind === '附件版本' &&
          url.endsWith('/api/v1/files/91') &&
          raw &&
          typeof raw === 'object'
          ? { ...raw, modified_at: '2026-11-02T00:00:00Z' }
          : raw
      }
      const sourceId = 'elearning|18|12|34'
      await testDb.insert(tasks).values({
        userId: f.actor.userId,
        title: '实验',
        source: 'elearning',
        externalId: sourceId,
      })
      const token = randomUUID()
      await testDb
        .update(agentTasks)
        .set({
          status: 'running',
          runToken: token,
          runExpiresAt: new Date(Date.now() + 120_000),
        })
        .where(eq(agentTasks.id, f.taskId))
      const material = await new AgentMaterialsService(f.deps).acquire(f.actor.userId, sourceId, {
        taskId: f.taskId,
        token,
        signal: new AbortController().signal,
        assertActive: () => {},
      })
      changed = true
      if (kind === '教师正文') f.state.detail.description += '<p>补做第二问</p>'
      const { prepare_school_submission } = createSchoolSubmissionTools(
        f.deps,
        f.actor.userId,
        f.taskId,
        () => {},
      )
      await expect(
        prepare_school_submission.execute!(
          { materialId: material.id, artifactIds: [f.artifactId], resubmit: false },
          { toolCallId: 'prepared-from-old-material', messages: [], context: {} },
        ),
      ).rejects.toThrow('作业要求或附件版本已变化')
      await expect(f.draft()).rejects.toThrow('作业要求或附件版本已变化')
      expect(await f.service.list(f.actor.userId, f.taskId)).toEqual([])
      expect(f.state.posts).toEqual([])
      expect(
        await new AgentUploadsService(f.deps).attachments(f.actor.userId, [f.artifactId]),
      ).toHaveLength(1)
    },
  )
  it('批准前停止不发送，传输中停止保留已获上传ID并阻断最终提交', async () => {
    const f = await setup(),
      approved = await f.approve()
    await f.service.stop(f.actor.userId, approved.id)
    expect(await f.service.execute(f.actor.userId, approved.id)).toMatchObject({
      status: 'stopped',
    })
    expect(f.state.posts).toEqual([])
    const g = await setup(),
      current = await g.approve()
    g.state.onPost = async (stage) => {
      if (stage === 'upload') await g.service.stop(g.actor.userId, current.id)
    }
    const result = await g.service.execute(g.actor.userId, current.id)
    expect(result.status).toBe('unknown')
    expect(result.files[0]!.schoolFileId).toBe('91')
    expect(g.state.posts).toEqual(['prepare', 'upload'])
  })
  it('上传预备／传输／提交断线不重发，错误脱敏，重建服务只读回查', async () => {
    for (const stage of ['prepare', 'upload', 'submit'] as const) {
      const f = await setup(),
        approved = await f.approve()
      f.state.breakAt = stage
      const result = await f.service.execute(f.actor.userId, approved.id)
      expect(result.status).toBe('unknown')
      expect(result.error).not.toContain('fixture-secret')
      expect(result.error).not.toContain('verifier=hidden')
      const before = [...f.state.posts],
        restarted = new AgentSchoolSubmissions(f.deps)
      await restarted.execute(f.actor.userId, approved.id)
      expect(await restarted.reconcile(f.actor.userId, approved.id)).toMatchObject({
        status: 'unknown',
      })
      expect(f.state.posts).toEqual(before)
    }
  })
  it('学校已受理但POST回执丢失，只记录回查事实，不冒充双回执或重交', async () => {
    const f = await setup(),
      approved = await f.approve()
    f.state.throwAfterSubmit = true
    expect(await f.service.execute(f.actor.userId, approved.id)).toMatchObject({
      status: 'unknown',
      responseReceipt: null,
    })
    const result = await new AgentSchoolSubmissions(f.deps).reconcile(f.actor.userId, approved.id)
    expect(result).toMatchObject({ status: 'unknown', verifiedReceipt: { attempt: 1 } })
    expect(result.error).toContain('原始POST回执缺失')
    expect(f.state.posts).toEqual(['prepare', 'upload', 'submit'])
  })
  it('同名同大小但内容错误，上传阶段停在unknown，绝不提交', async () => {
    const f = await setup(),
      approved = await f.approve()
    f.state.corruptRead = true
    expect(await f.service.execute(f.actor.userId, approved.id)).toMatchObject({
      status: 'unknown',
      error: expect.stringContaining('SHA'),
    })
    expect(f.state.posts).toEqual(['prepare', 'upload'])
  })
  it('另一服务进程的活跃租约不被回查覆盖，过期执行只读恢复为unknown', async () => {
    const f = await setup(),
      draft = await f.approve()
    await testDb
      .update(agentSchoolSubmissions)
      .set({ status: 'uploading', runToken: randomUUID() })
      .where(eq(agentSchoolSubmissions.id, draft.id))
    expect(
      await new AgentSchoolSubmissions(f.deps).reconcile(f.actor.userId, draft.id),
    ).toMatchObject({ status: 'uploading' })
    const now = Date.now(),
      clock = vi.spyOn(Date, 'now').mockReturnValue(now + 91_000)
    try {
      expect(
        await new AgentSchoolSubmissions(f.deps).reconcile(f.actor.userId, draft.id),
      ).toMatchObject({ status: 'unknown' })
    } finally {
      clock.mockRestore()
    }
    expect(f.state.posts).toEqual([])
    await f.service.execute(f.actor.userId, draft.id)
    expect(f.state.posts).toEqual([])
  })
  it('恢复入口接续未发送的精确批准，过期执行只回查，unknown不自动扫描重交', async () => {
    const f = await setup(),
      draft = await f.approve()
    expect((await new AgentSchoolSubmissions(f.deps).recover()).checked).toBeGreaterThanOrEqual(1)
    expect(await f.service.get(f.actor.userId, draft.id)).toMatchObject({ status: 'submitted' })
    expect(f.state.posts).toEqual(['prepare', 'upload', 'submit'])
    const g = await setup(),
      pending = await g.approve()
    await testDb
      .update(agentSchoolSubmissions)
      .set({ status: 'uploading', runToken: randomUUID() })
      .where(eq(agentSchoolSubmissions.id, pending.id))
    const now = Date.now(),
      clock = vi.spyOn(Date, 'now').mockReturnValue(now + 91_000)
    try {
      await new AgentSchoolSubmissions(g.deps).recover()
    } finally {
      clock.mockRestore()
    }
    expect(await g.service.get(g.actor.userId, pending.id)).toMatchObject({ status: 'unknown' })
    await new AgentSchoolSubmissions(g.deps).recover()
    expect(g.state.posts).toEqual([])
  })

  it('旧提交的只读回查失败时继续恢复其他已批准的提交', async () => {
    const original = await setup()
    const old = await original.approve()
    await testDb
      .update(agentSchoolSubmissions)
      .set({ status: 'submitting', runToken: randomUUID() })
      .where(eq(agentSchoolSubmissions.id, old.id))
    await new CredentialsService(original.deps).putFudan(original.actor.userId, {
      username: 'fixture-school-old-user',
      password: 'fixture-school-old-password',
    })
    const other = await setup()
    const approved = await other.approve()
    const authenticate = other.deps.elearningAuthenticate!
    const recover = new AgentSchoolSubmissions({
      ...other.deps,
      elearningAuthenticate: async (options) => {
        if (options.username === 'fixture-school-old-user') throw new Error('旧提交暂时无法回读')
        return authenticate(options)
      },
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 91_000)
    try {
      await expect(recover.recover()).rejects.toThrow('旧提交暂时无法回读')
    } finally {
      clock.mockRestore()
    }
    expect(await original.service.get(original.actor.userId, old.id)).toMatchObject({
      status: 'submitting',
    })
    expect(original.state.posts).toEqual([])
    expect(await other.service.get(other.actor.userId, approved.id)).toMatchObject({
      status: 'submitted',
    })
    expect(other.state.posts).toEqual(['prepare', 'upload', 'submit'])
  })
})
