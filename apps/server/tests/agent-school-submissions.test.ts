import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import {
  agentArtifacts,
  agentSchoolSubmissions,
  agentTasks,
  agentWorkItems,
} from '../src/db/schema.js'
import { AgentSchoolSubmissions } from '../src/services/agent/schoolSubmissions.js'
import { AgentUploadsService } from '../src/services/agent/uploads.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { CredentialsService } from '../src/services/credentials.js'
import { createApp } from '../src/app.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

const actors: TestActor[] = [],
  roots: string[] = []
afterEach(async () => {
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('tm-school-submission-'))
      throw new Error('清理目录越界')
    await rm(root, { recursive: true, force: true })
  }
}, 60000)
const source = { kind: 'elearning_assignment' as const, courseId: '12', assignmentId: '34' }
async function setup() {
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
      allowed_extensions: ['pdf'],
      allowed_attempts: 3,
      published: true,
      locked_for_user: false,
      submission: { workflow_state: 'unsubmitted', submitted_at: null },
    },
    posts: [] as string[],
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
    fetchBinary: async () => new Response(state.corruptRead ? Buffer.alloc(bytes.length) : bytes),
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
        for await (const _ of init.body as unknown as AsyncIterable<Uint8Array>) {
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
  it('草稿只读，重复批准及并发执行只产生一次上传和提交，保存双回执与原始响应', async () => {
    const f = await setup(),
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
})
