import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createAgentExecutionSchema, type AgentExecutionResult } from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import {
  agentDevices,
  agentExecutionReceipts,
  agentExecutions,
  agentMemories,
  agentTasks,
  agentWorkItems,
  sessions,
} from '../src/db/schema.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { LocalWorkspaces } from '../src/runner/localWorkspaces.js'
import { saveRunnerState } from '../src/runner/storage.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  SKIP_REASON,
  testDb,
  type TestActor,
} from './helpers.js'

const capabilities = {
  protocolVersion: 1 as const,
  platform: 'win32' as const,
  runnerVersion: 'test-fixture',
  programs: [{ name: 'node', version: 'v24.0.0', path: 'C:\\test\\node.exe' }],
  workspaces: [{ id: randomUUID(), path: 'C:\\test', available: true, reason: null }],
}
const actors: TestActor[] = []
afterEach(async () => {
  for (const actor of actors.splice(0)) await deleteTestActor(actor)
})

async function setup() {
  const actor = await createTestActor()
  actors.push(actor)
  const deps = makeTestDeps()
  const devices = new AgentDevicesService(deps)
  const executions = new AgentExecutionsService(deps)
  const conversation = await new AgentWorksService(deps).main(actor.userId)
  const [work] = await testDb
    .insert(agentWorkItems)
    .values({
      id: randomUUID(),
      userId: actor.userId,
      conversationId: conversation.id,
      goal: '协议环境核验',
    })
    .returning()
  const binding = await devices.register(actor.userId, {
    name: '协议测试电脑',
    kind: 'local',
    capabilities,
  })
  const identity = await devices.authenticate(`Bearer ${binding.token}`)
  const input = createAgentExecutionSchema.parse({
    id: randomUUID(),
    workItemId: work!.id,
    workRevision: 1,
    deviceId: binding.device.id,
    toolCallId: randomUUID(),
    spec: {
      kind: 'inspect_environment',
      workspace: { id: capabilities.workspaces[0]!.id, path: capabilities.workspaces[0]!.path },
      requiredPrograms: [{ name: 'node', version: null }],
    },
  })
  const create = () => executions.create(actor.userId, input)
  const result = (attemptId: string): AgentExecutionResult => ({
    receiptId: randomUUID(),
    attemptId,
    outcome: 'succeeded',
    processesEnded: true,
    message: '测试夹具报告',
    report: capabilities,
  })
  return { actor, deps, devices, executions, binding, identity, input, create, result }
}

describe.skipIf(!hasDatabase)(`设备与执行资格${hasDatabase ? '' : `：${SKIP_REASON}`}`, () => {
  it('仅本机同源网页能打开目录选择，取消时不登记设备', async () => {
    const actor = await createTestActor()
    actors.push(actor)
    const origin = new URL('http://localhost:5173')
    let picks = 0
    const localWorkspaces = new LocalWorkspaces(origin, origin.origin, '.', [], async () => {
      picks += 1
      return null
    })
    const app = createApp(makeTestDeps(testDb, { localWorkspaces }))
    const endpoint = '/api/v1/agent/local-workspace'
    const headers = { ...actor.headers, Host: origin.host, Origin: origin.origin }
    const post = (extra: Record<string, string>) =>
      app.request(endpoint, { method: 'POST', headers: { ...headers, ...extra } })

    expect((await app.request(endpoint, { method: 'POST' })).status).toBe(401)
    for (const extra of [
      { Origin: '' },
      { Origin: 'https://example.com' },
      { Host: 'example.com' },
    ]) {
      expect((await post(extra)).status).toBe(403)
    }
    expect(
      (await createApp(makeTestDeps()).request(endpoint, { method: 'POST', headers })).status,
    ).toBe(403)
    expect(picks).toBe(0)

    const cancelled = await post({})
    expect(cancelled.status).toBe(200)
    expect(cancelled.headers.get('Cache-Control')).toBe('no-store')
    expect(await cancelled.json()).toEqual({ selection: null })
    expect(picks).toBe(1)
    const list = await app.request('/api/v1/agent/devices', { headers })
    expect(await list.json()).toEqual({
      devices: [],
      canChooseLocalWorkspace: true,
      localWorkspacePolicies: {},
    })
    const remote = await app.request('/api/v1/agent/devices', { headers: actor.headers })
    expect(await remote.json()).toEqual({ devices: [], canChooseLocalWorkspace: false })
    expect(
      (await app.request('/api/v1/agent/device-pairings', { method: 'POST', headers })).status,
    ).toBe(404)
  })

  it('只有本机同源登录会话可以更改归属自己的已绑定工作目录权限', async () => {
    const fixture = await setup()
    const other = await createTestActor()
    actors.push(other)
    const home = await mkdtemp(join(tmpdir(), 'tm-policy-test-'))
    try {
      const origin = new URL('http://localhost:5173')
      const localWorkspaces = new LocalWorkspaces(origin, origin.origin, home, [], async () => null)
      const app = createApp(makeTestDeps(testDb, { localWorkspaces }))
      const headers = {
        Host: origin.host,
        Origin: origin.origin,
        'content-type': 'application/json',
      }
      const deviceId = fixture.binding.device.id
      const policy = { fileAccess: 'read-only', approval: 'never' }
      const patch = (extra: Record<string, string>) =>
        app.request('/api/v1/agent/local-workspace/policy', {
          method: 'PATCH',
          headers: { ...headers, ...extra },
          body: JSON.stringify({ deviceId, policy }),
        })
      expect((await patch({})).status).toBe(401)
      expect(
        (await patch({ ...fixture.actor.headers, Origin: 'https://example.com' })).status,
      ).toBe(403)
      expect((await patch({ ...fixture.actor.headers, Host: 'example.com' })).status).toBe(403)
      expect((await patch(other.headers)).status).toBe(404)
      expect((await patch(fixture.actor.headers)).status).toBe(400)

      const workspace = capabilities.workspaces[0]!
      const digest = (value: string) => createHash('sha256').update(value).digest('hex')
      const configPath = join(
        home,
        'accounts',
        digest(origin.origin),
        fixture.actor.userId,
        'local-workspaces',
        digest(workspace.path.toLowerCase()),
        'runner.json',
      )
      await saveRunnerState(configPath, {
        version: 1,
        server: origin.origin,
        userId: fixture.actor.userId,
        deviceId,
        protectedCredential: 'fixture',
        workspaces: [{ id: workspace.id, path: workspace.path }],
        tools: { fileAccess: 'workspace-write', approval: 'ask' },
      })
      const updated = await patch(fixture.actor.headers)
      expect(updated.status).toBe(200)
      expect(updated.headers.get('Cache-Control')).toBe('no-store')
      expect(await updated.json()).toEqual({ deviceId, policy })
      const list = await app.request('/api/v1/agent/devices', {
        headers: { ...headers, ...fixture.actor.headers },
      })
      expect(await list.json()).toMatchObject({ localWorkspacePolicies: { [deviceId]: policy } })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('本机设备按会话登记，重选目录复用设备凭据，退出后拒绝登记', async () => {
    const actor = await createTestActor()
    const other = await createTestActor()
    actors.push(actor, other)
    const deps = makeTestDeps()
    const app = createApp(deps)
    const devices = new AgentDevicesService(deps)
    const deviceId = randomUUID()
    const [session] = await testDb
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, actor.userId))
    const sessionId = session!.id
    const credential = `tm_runner_${'a'.repeat(64)}`
    const input = { deviceId, credential, name: '本机目录测试', capabilities }
    await devices.registerLocal(actor.userId, sessionId, input)
    await devices.registerLocal(actor.userId, sessionId, input)
    expect(await devices.list(actor.userId)).toMatchObject([{ id: deviceId, lastSeenAt: null }])
    expect(await devices.list(other.userId)).toEqual([])
    await expect(
      devices.registerLocal(actor.userId, sessionId, {
        ...input,
        credential: `tm_runner_${'b'.repeat(64)}`,
      }),
    ).rejects.toThrow('凭据已撤销或变更')
    const logout = await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: actor.headers,
    })
    expect(logout.status).toBe(200)
    await expect(
      devices.registerLocal(actor.userId, sessionId, {
        ...input,
        deviceId: randomUUID(),
      }),
    ).rejects.toThrow('登录已失效')
  })

  it('设备只取得独立协议凭据，Cookie与用户会话不能代替它，设备不能调用业务接口', async () => {
    const f = await setup()
    const app = createApp(f.deps)
    const list = await app.request('/api/v1/agent/devices', { headers: f.actor.headers })
    expect(list.status).toBe(200)
    const text = await list.text()
    expect(text).not.toContain(f.binding.token)
    expect(text).not.toContain('credentialHash')
    const [stored] = await testDb
      .select()
      .from(agentDevices)
      .where(eq(agentDevices.id, f.identity.id))
    expect(stored!.credentialHash).not.toContain(f.binding.token)
    for (const headers of [
      { Authorization: `Bearer ${f.actor.token}` },
      { Cookie: `session=${f.actor.token}` },
    ]) {
      expect(
        (await app.request('/api/v1/agent/runner/claim', { method: 'POST', headers })).status,
      ).toBe(401)
    }
    expect(
      (
        await app.request('/api/v1/events', {
          headers: { Authorization: `Bearer ${f.binding.token}` },
        })
      ).status,
    ).toBe(401)
  })

  it('执行标识精确幂等，参数更改和重复工具调用被拒绝', async () => {
    const f = await setup()
    expect((await f.create()).status).toBe('queued')
    expect((await f.create()).id).toBe(f.input.id)
    await expect(
      f.executions.create(f.actor.userId, {
        ...f.input,
        spec: {
          kind: 'inspect_environment',
          requiredPrograms: f.input.spec.requiredPrograms,
          workspace: null,
        },
      }),
    ).rejects.toThrow('不能更改参数')
    await expect(
      f.executions.create(f.actor.userId, { ...f.input, id: randomUUID() }),
    ).rejects.toThrow('不可用于')
  })

  it('另一账号不能使用设备、读取或停止执行', async () => {
    const f = await setup()
    await f.create()
    const other = await createTestActor()
    actors.push(other)
    await expect(f.executions.get(other.userId, f.input.id)).rejects.toThrow()
    await expect(f.executions.stop(other.userId, f.input.id)).rejects.toThrow()
    await expect(f.devices.revoke(other.userId, f.identity.id)).rejects.toThrow()
    await expect(
      f.executions.create(other.userId, { ...f.input, id: randomUUID() }),
    ).rejects.toThrow()
    expect((await f.executions.get(f.actor.userId, f.input.id)).status).toBe('queued')
  })

  it('并发领取只有一个获胜，且只允许指定设备', async () => {
    const f = await setup()
    await f.create()
    const second = await f.devices.register(f.actor.userId, {
      name: '另一台电脑',
      kind: 'cloud',
      capabilities,
    })
    expect(
      (await f.executions.claim(await f.devices.authenticate(`Bearer ${second.token}`))).claim,
    ).toBeNull()
    const claims = await Promise.all([
      f.executions.claim(f.identity),
      f.executions.claim(f.identity),
    ])
    expect(claims.filter((value) => value.claim)).toHaveLength(1)
    expect((await f.executions.active(f.identity)).claim?.execution.id).toBe(f.input.id)
  })

  it('程序或工作区不可达时等待真实能力，不能把在线当成满足条件', async () => {
    const f = await setup()
    await f.create()
    await f.executions.heartbeat(f.identity, { ...capabilities, programs: [] })
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    await f.executions.heartbeat(f.identity, {
      ...capabilities,
      workspaces: [{ ...capabilities.workspaces[0]!, available: false, reason: 'ENOENT 测试夹具' }],
    })
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    await f.executions.heartbeat(f.identity, capabilities)
    expect((await f.executions.claim(f.identity)).claim).not.toBeNull()
  })

  it('检查点单调，重复同一内容可重送，旧内容不能覆盖新进度', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const progress = {
      attemptId: claim!.attemptId,
      sequence: 2,
      checkpoint: { phase: 'inspecting' as const, message: '核验工作区' },
    }
    await f.executions.checkpoint(f.identity, f.input.id, progress)
    await f.executions.checkpoint(f.identity, f.input.id, progress)
    await expect(
      f.executions.checkpoint(f.identity, f.input.id, { ...progress, sequence: 1 }),
    ).rejects.toThrow('检查点')
    await expect(
      f.executions.checkpoint(f.identity, f.input.id, {
        ...progress,
        checkpoint: { ...progress.checkpoint, message: '另一个内容' },
      }),
    ).rejects.toThrow('检查点')
    expect((await f.executions.get(f.actor.userId, f.input.id)).sequence).toBe(2)
  })

  it('回执先存后返回，成功重送不重复写结果，相同回执不能换内容', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const result = f.result(claim!.attemptId)
    expect(await f.executions.result(f.identity, f.input.id, result)).toEqual({
      received: true,
      accepted: true,
    })
    expect(await f.executions.result(f.identity, f.input.id, result)).toEqual({
      received: true,
      accepted: true,
    })
    await expect(
      f.executions.result(f.identity, f.input.id, { ...result, message: '篡改' }),
    ).rejects.toThrow('回执')
    expect(
      await testDb
        .select()
        .from(agentExecutionReceipts)
        .where(eq(agentExecutionReceipts.executionId, f.input.id)),
    ).toHaveLength(1)
    expect((await f.executions.get(f.actor.userId, f.input.id)).result).toEqual(result)
  })

  it('未领取可直接停止，领取后须等待设备确认，迟到成功不能发布', async () => {
    const f = await setup()
    await f.create()
    expect((await f.executions.stop(f.actor.userId, f.input.id)).status).toBe('stopped')
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    const next = { ...f.input, id: randomUUID(), toolCallId: randomUUID() }
    await f.executions.create(f.actor.userId, next)
    const { claim } = await f.executions.claim(f.identity)
    expect((await f.executions.stop(f.actor.userId, next.id)).status).toBe('stop_requested')
    expect((await f.executions.renew(f.identity, next.id, claim!.attemptId)).control).toBe('stop')
    expect(
      (await f.executions.result(f.identity, next.id, f.result(claim!.attemptId))).accepted,
    ).toBe(false)
    const stopped = await f.executions.get(f.actor.userId, next.id)
    expect(stopped.status).toBe('stopped')
    expect(stopped.result).toBeNull()
    expect(stopped.endedAt).not.toBeNull()
  })

  it.each([false, true])(
    '停止请求后的未知回执不降为确定停止，执行范围结束=%s',
    async (processesEnded) => {
      const f = await setup()
      await f.create()
      const { claim } = await f.executions.claim(f.identity)
      await f.executions.stop(f.actor.userId, f.input.id)
      const input: AgentExecutionResult = {
        ...f.result(claim!.attemptId),
        outcome: 'unknown',
        processesEnded,
        message: '设备诊断夹具：最终核验中断，实际变化须核对',
      }
      expect(await f.executions.result(f.identity, f.input.id, input)).toEqual({
        received: true,
        accepted: false,
      })
      const row = await f.executions.get(f.actor.userId, f.input.id)
      expect(row.status).toBe('unknown')
      expect(row.endedAt !== null).toBe(processesEnded)
      expect(row.reason).toContain(input.message)
      expect(row.result).toBeNull()
      expect(await f.executions.result(f.identity, f.input.id, input)).toEqual({
        received: true,
        accepted: false,
      })
      expect((await f.executions.get(f.actor.userId, f.input.id)).reason).toBe(row.reason)
      const receipts = await f.executions.receipts(f.actor.userId, f.input.id, 0)
      expect(receipts.receipts).toHaveLength(1)
      expect(receipts.receipts[0]!.payload).toEqual(input)
    },
  )

  it('租约过期不复活、不重派；未知结果阻挡设备直到确认执行范围结束', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    await testDb
      .update(agentExecutions)
      .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
      .where(eq(agentExecutions.id, f.input.id))
    await f.executions.create(f.actor.userId, {
      ...f.input,
      id: randomUUID(),
      toolCallId: randomUUID(),
    })
    expect((await f.executions.renew(f.identity, f.input.id, claim!.attemptId)).control).toBe(
      'unknown',
    )
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    expect(
      (await f.executions.result(f.identity, f.input.id, f.result(claim!.attemptId))).accepted,
    ).toBe(false)
    const row = await f.executions.get(f.actor.userId, f.input.id)
    expect(row.status).toBe('unknown')
    expect(row.result).toBeNull()
    expect((await f.executions.claim(f.identity)).claim?.execution.id).not.toBe(f.input.id)
  })

  it('工作修订使排队步骤失效，已领取的旧尝试不能继续或发布', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const queued = { ...f.input, id: randomUUID(), toolCallId: randomUUID() }
    await f.executions.create(f.actor.userId, queued)
    await testDb
      .update(agentWorkItems)
      .set({ revision: 2 })
      .where(eq(agentWorkItems.id, f.input.workItemId))
    expect((await f.executions.get(f.actor.userId, queued.id)).status).toBe('invalidated')
    expect((await f.executions.renew(f.identity, f.input.id, claim!.attemptId)).control).toBe(
      'stop',
    )
    expect(
      (await f.executions.result(f.identity, f.input.id, f.result(claim!.attemptId))).accepted,
    ).toBe(false)
  })

  it('新增适用记忆撤销旧资格，无关课程约定不打断执行', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const taskId = randomUUID()
    await testDb.insert(agentTasks).values({
      id: taskId,
      userId: f.actor.userId,
      status: 'needs_input',
      mode: 'preview',
      messages: [],
    })
    const base = {
      userId: f.actor.userId,
      content: '测试约定',
      topic: randomUUID(),
      sourceTaskId: taskId,
      sourceRequestId: randomUUID(),
      sourceQuote: '测试来源原话',
    }
    await testDb.insert(agentMemories).values({
      ...base,
      id: randomUUID(),
      scope: { kind: 'course', key: 'unrelated' },
      scopeKey: '["course","unrelated"]',
    })
    expect((await f.executions.renew(f.identity, f.input.id, claim!.attemptId)).control).toBe(
      'continue',
    )
    await testDb.insert(agentMemories).values({
      ...base,
      topic: randomUUID(),
      id: randomUUID(),
      scope: { kind: 'account', key: '' },
      scopeKey: '["account",""]',
    })
    expect((await f.executions.renew(f.identity, f.input.id, claim!.attemptId)).control).toBe(
      'stop',
    )
  })

  it('设备撤销即时阻断旧身份，即使鉴权已经成功也不能再领取或发布', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    await f.devices.revoke(f.actor.userId, f.identity.id)
    await expect(f.devices.authenticate(`Bearer ${f.binding.token}`)).rejects.toThrow('已撤销')
    await expect(f.executions.claim(f.identity)).rejects.toThrow('已撤销')
    await expect(f.executions.heartbeat(f.identity, capabilities)).rejects.toThrow('已撤销')
    await expect(
      f.executions.result(f.identity, f.input.id, f.result(claim!.attemptId)),
    ).rejects.toThrow()
    expect((await f.executions.get(f.actor.userId, f.input.id)).status).toBe('stop_requested')
  })

  it('协议拒绝夹带命令和未注册工具', async () => {
    const f = await setup()
    const app = createApp(f.deps)
    for (const spec of [
      { ...f.input.spec, command: 'whoami' },
      { ...f.input.spec, kind: 'shell' },
    ]) {
      const response = await app.request('/api/v1/agent/executions', {
        method: 'POST',
        headers: { ...f.actor.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...f.input, spec }),
      })
      expect(response.status).toBe(400)
    }
  })

  it('工作区标识相同但路径改变，不能沿用旧步骤领取资格', async () => {
    const f = await setup()
    await f.create()
    await f.executions.heartbeat(f.identity, {
      ...capabilities,
      workspaces: [{ ...capabilities.workspaces[0]!, path: 'C:\\another' }],
    })
    expect((await f.executions.claim(f.identity)).claim).toBeNull()
    expect((await f.executions.get(f.actor.userId, f.input.id)).reason).toContain('工作区')
  })

  it('运行中的有效续租刷新在线时间，伪造尝试不刷新', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const stale = new Date(Date.now() - 60_000)
    await testDb
      .update(agentDevices)
      .set({ lastSeenAt: stale })
      .where(eq(agentDevices.id, f.identity.id))

    await expect(f.executions.renew(f.identity, f.input.id, randomUUID())).rejects.toThrow()
    const devices = new AgentDevicesService(f.deps)
    expect((await devices.list(f.actor.userId))[0]?.lastSeenAt).toBe(stale.toISOString())

    const renewed = await f.executions.renew(f.identity, f.input.id, claim!.attemptId)
    expect(renewed.control).toBe('continue')
    const lastSeen = (await devices.list(f.actor.userId))[0]?.lastSeenAt
    expect(Date.parse(lastSeen!)).toBeGreaterThan(stale.getTime() + 30_000)
  })

  it('伪造尝试不能续租、保存检查点或混入回执', async () => {
    const f = await setup()
    await f.create()
    await f.executions.claim(f.identity)
    const wrong = randomUUID()
    await expect(f.executions.renew(f.identity, f.input.id, wrong)).rejects.toThrow()
    await expect(
      f.executions.checkpoint(f.identity, f.input.id, {
        attemptId: wrong,
        sequence: 1,
        checkpoint: { phase: 'claimed', message: '伪造尝试' },
      }),
    ).rejects.toThrow()
    await expect(f.executions.result(f.identity, f.input.id, f.result(wrong))).rejects.toThrow()
    expect((await f.executions.receipts(f.actor.userId, f.input.id, 0)).receipts).toHaveLength(0)
  })

  it('停止与结果并发时，以事务先后决定接受资格，不能同时报告已停和成功发布', async () => {
    const f = await setup()
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const [, result] = await Promise.all([
      f.executions.stop(f.actor.userId, f.input.id),
      f.executions.result(f.identity, f.input.id, f.result(claim!.attemptId)),
    ])
    const row = await f.executions.get(f.actor.userId, f.input.id)
    expect(row.status).toBe(result.accepted ? 'succeeded' : 'stopped')
    expect(row.result === null).toBe(!result.accepted)
  })

  it('成功报告不满足固定工作区或程序要求时，只存诊断回执', async () => {
    const f = await setup()
    for (const report of [
      { ...capabilities, programs: [] },
      { ...capabilities, workspaces: [{ ...capabilities.workspaces[0]!, path: 'C:\\changed' }] },
    ]) {
      const input = { ...f.input, id: randomUUID(), toolCallId: randomUUID() }
      await f.executions.create(f.actor.userId, input)
      const { claim } = await f.executions.claim(f.identity)
      const received = await f.executions.result(f.identity, input.id, {
        ...f.result(claim!.attemptId),
        report,
      })
      expect(received.accepted).toBe(false)
      const row = await f.executions.get(f.actor.userId, input.id)
      expect(row.status).toBe('unknown')
      expect(row.result).toBeNull()
      expect(row.reason).toContain('不满足固定要求')
      const receipts = await f.executions.receipts(f.actor.userId, input.id, 0)
      expect(receipts.receipts).toHaveLength(1)
      expect(receipts.receipts[0]!.payload.report).toEqual(report)
    }
  })

  it('工作适用范围更新后，排队及已领取步骤均须按新要求处理', async () => {
    const f = await setup()
    const works = new AgentWorksService(f.deps)
    await f.create()
    const { claim } = await f.executions.claim(f.identity)
    const queued = { ...f.input, id: randomUUID(), toolCallId: randomUUID() }
    await f.executions.create(f.actor.userId, queued)
    await works.scopes(f.actor.userId, f.input.workItemId, 1, [
      { kind: 'course', key: 'new-course' },
    ])
    expect((await f.executions.renew(f.identity, f.input.id, claim!.attemptId)).control).toBe(
      'stop',
    )
    expect((await f.executions.get(f.actor.userId, queued.id)).status).toBe('invalidated')
    expect(
      (await f.executions.result(f.identity, f.input.id, f.result(claim!.attemptId))).accepted,
    ).toBe(false)
  })
})
