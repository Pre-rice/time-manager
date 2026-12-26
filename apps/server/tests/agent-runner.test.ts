import type { RequestListener } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
  appendFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici'
import { fileURLToPath } from 'node:url'
import {
  agentExecutionClaimSchema,
  agentExecutionResultSchema,
  type AgentExecutionResult,
} from '@tm/shared/contracts'
import { RunnerClient, RunnerRequestError, runnerServiceUrl } from '../src/runner/client.js'
import { RunnerJournal } from '../src/runner/output.js'
import {
  LocalAgentRunner,
  inspectRunnerEnvironment,
  runnerConfigSchema,
} from '../src/runner/runtime.js'
import {
  acquireRunnerLock,
  protectRunnerCredential,
  readRunnerState,
  saveRunnerState,
} from '../src/runner/storage.js'
import { listenForFetch } from './http.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function temporary() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'tm-runner-test-'))
  roots.push(root)
  return root
}

function testServer(handler?: RequestListener) {
  return listenForFetch((request, response) => {
    if (request.method === 'OPTIONS') response.writeHead(204).end()
    else if (handler) handler(request, response)
    else response.writeHead(404).end()
  })
}

// 模拟服务端在领取或续约时签发租约，不能让测试环境的启动时间占用租期。
const leaseExpiry = () => new Date(Date.now() + 30_000).toISOString()

describe('本地 runner 的真实环境与连接边界', () => {
  it('已确认空闲时直接领取，合并短间隔相同心跳，目录变化时立即上报', async () => {
    const root = await temporary()
    const workspace = { id: randomUUID(), path: join(root, 'workspace') }
    const userId = randomUUID()
    const deviceId = randomUUID()
    const requests: string[] = []
    const availability: boolean[] = []
    const { server, origin } = await testServer(async (request, response) => {
      const endpoint = request.url!.split('/').at(-1)!
      requests.push(endpoint)
      if (endpoint === 'heartbeat') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(chunk)
        availability.push(JSON.parse(Buffer.concat(chunks).toString()).workspaces[0].available)
      }
      const data = {
        identity: { userId, deviceId },
        active: { claim: null },
        heartbeat: { received: true },
        claim: { claim: null, retainTemporaryExecutions: [] },
      }[endpoint]
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(data))
    })
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000)
    try {
      const runner = new LocalAgentRunner(
        {
          version: 1,
          server: origin,
          userId,
          deviceId,
          protectedCredential: 'test',
          workspaces: [workspace],
        },
        'test',
        join(root, 'config.json'),
      )
      const onHeartbeat = vi.fn()
      expect(await runner.cycle(undefined, onHeartbeat)).toEqual({ state: 'idle' })
      now.mockReturnValue(11_000)
      expect(await runner.cycle(undefined, onHeartbeat)).toEqual({ state: 'idle' })
      await mkdir(workspace.path)
      now.mockReturnValue(12_000)
      expect(await runner.cycle(undefined, onHeartbeat)).toEqual({ state: 'idle' })
      now.mockReturnValue(17_000)
      expect(await runner.cycle(undefined, onHeartbeat)).toEqual({ state: 'idle' })

      expect(requests).toEqual([
        'identity',
        'active',
        'heartbeat',
        'claim',
        'claim',
        'heartbeat',
        'claim',
        'heartbeat',
        'claim',
      ])
      expect(availability).toEqual([false, true, true])
      expect(onHeartbeat).toHaveBeenCalledTimes(3)
    } finally {
      now.mockRestore()
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })

  it('领取响应丢失后先找回服务端步骤并报告未知，不重新执行', async () => {
    const root = await temporary()
    const userId = randomUUID()
    const deviceId = randomUUID()
    const now = new Date().toISOString()
    const claim = agentExecutionClaimSchema.parse({
      execution: {
        id: randomUUID(),
        workItemId: randomUUID(),
        workRevision: 1,
        deviceId,
        toolCallId: '领取响应丢失',
        spec: { kind: 'inspect_environment', workspace: null, requiredPrograms: [] },
        status: 'running',
        reason: null,
        sequence: 0,
        checkpoint: null,
        result: null,
        stopRequestedAt: null,
        endedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      attemptId: randomUUID(),
      leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    })
    const requests: string[] = []
    let claimed = false
    let result: AgentExecutionResult | undefined
    const { server, origin } = await testServer(async (request, response) => {
      const endpoint = request.url!.split('/').at(-1)!
      requests.push(endpoint)
      if (endpoint === 'claim') {
        claimed = true
        response.destroy()
        return
      }
      if (endpoint === 'result') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(chunk)
        result = agentExecutionResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString()))
      }
      response.setHeader('content-type', 'application/json').end(
        JSON.stringify(
          {
            identity: { userId, deviceId },
            active: { claim: claimed ? claim : null },
            heartbeat: { received: true },
            result: { received: true, accepted: false },
          }[endpoint],
        ),
      )
    })
    const runner = new LocalAgentRunner(
      { version: 1, server: origin, userId, deviceId, protectedCredential: 'test', workspaces: [] },
      'test',
      join(root, 'runner.json'),
    )
    try {
      await expect(runner.cycle()).rejects.toMatchObject({ retryable: true })
      expect(await runner.cycle()).toMatchObject({ state: 'recovered', accepted: false })
      expect(requests).toEqual(['identity', 'active', 'heartbeat', 'claim', 'active', 'result'])
      expect(result).toMatchObject({ attemptId: claim.attemptId, outcome: 'unknown' })
    } finally {
      await runner.close()
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })

  it.skipIf(process.platform !== 'win32')(
    '受限命令按事项复用 TEMP，停止和退出后清理',
    async () => {
      const root = await temporary()
      const workspace = join(root, 'workspace')
      await mkdir(workspace)
      const userId = randomUUID()
      const deviceId = randomUUID()
      const files = { id: randomUUID(), path: workspace }
      const policy = { fileAccess: 'workspace-write' as const, approval: 'never' as const }
      const now = new Date().toISOString()
      const claimFor = (workItemId: string, command: string) =>
        agentExecutionClaimSchema.parse({
          execution: {
            id: randomUUID(),
            workItemId,
            workRevision: 1,
            deviceId,
            toolCallId: randomUUID(),
            spec: {
              kind: 'local_tool',
              workspace: files,
              policy,
              requiredPrograms: [],
              operation: { type: 'run_command', command },
            },
            status: 'running',
            reason: null,
            sequence: 0,
            checkpoint: null,
            result: null,
            stopRequestedAt: null,
            endedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          attemptId: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
        })
      type Claim = ReturnType<typeof claimFor>
      let claim: Claim | null = null
      let retain: string[] = []
      let reported: string[] = []
      let identityChecks = 0
      const { server, origin } = await testServer(async (request, response) => {
        try {
          const endpoint = request.url?.split('/').at(-1)
          let payload: unknown = { received: true }
          if (endpoint === 'identity') {
            identityChecks++
            payload = { userId, deviceId }
          }
          if (endpoint === 'active') payload = { claim: null }
          if (endpoint === 'renew') payload = { control: 'continue', leaseExpiresAt: leaseExpiry() }
          if (endpoint === 'result') payload = { received: true, accepted: true }
          if (endpoint === 'claim') {
            let body = ''
            for await (const chunk of request) body += chunk
            reported = JSON.parse(body).temporaryExecutions
            if (claim) claim.leaseExpiresAt = leaseExpiry()
            payload = { claim, retainTemporaryExecutions: retain }
          }
          response.setHeader('Content-Type', 'application/json').end(JSON.stringify(payload))
        } catch (cause) {
          response.writeHead(500).end(String(cause))
        }
      })
      const runner = new LocalAgentRunner(
        runnerConfigSchema.parse({
          version: 1,
          server: origin,
          userId,
          deviceId,
          protectedCredential: '夹具',
          workspaces: [files],
          tools: policy,
        }),
        'fixture-token',
        join(root, 'runner.json'),
      )
      const execute = async (next: Claim, keep: string[]) => {
        claim = next
        retain = keep
        expect(await runner.cycle()).toMatchObject({ state: 'executed', accepted: true })
        const journal = await RunnerJournal.read(join(root, 'execution.json'))
        expect(journal?.value.result).toMatchObject({
          outcome: 'succeeded',
          toolResult: { value: { temporaryDirectoryScope: 'run' } },
        })
        return (await readFile(join(journal!.directory, 'stdout'), 'utf8')).trim()
      }
      try {
        const create =
          '$p = Join-Path $env:TEMP marker.txt; Set-Content -LiteralPath $p -Value first -ErrorAction Stop; Write-Output $p'
        const first = claimFor(randomUUID(), create)
        const firstPath = await execute(first, [])
        const second = claimFor(randomUUID(), create)
        const secondPath = await execute(second, [first.execution.id])
        expect(reported).toEqual([first.execution.id])
        expect(secondPath).not.toBe(firstPath)
        const read = claimFor(
          first.execution.workItemId,
          'Get-Content -LiteralPath (Join-Path $env:TEMP marker.txt) -ErrorAction Stop',
        )
        expect(await execute(read, [first.execution.id, second.execution.id])).toBe('first')
        claim = null
        retain = [second.execution.id]
        expect(await runner.cycle()).toEqual({ state: 'idle' })
        expect(identityChecks).toBe(1)
        expect(reported).toEqual([read.execution.id, second.execution.id])
        await expect(readFile(firstPath)).rejects.toMatchObject({ code: 'ENOENT' })
        expect((await readFile(secondPath, 'utf8')).trim()).toBe('first')
        await runner.dispose()
        await expect(readFile(secondPath)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        await runner.dispose()
        server.closeAllConnections()
        await new Promise((done) => server.close(done))
      }
    },
    // 三次独立的 PowerShell 命令及其工作区清理。
    120_000,
  )

  it.skipIf(process.platform !== 'win32').each([
    ...['heartbeat', 'renew', 'checkpoint'].flatMap((stage) => [
      { stage, once: false },
      { stage, once: true },
    ]),
    { stage: 'idle', once: false },
    { stage: 'after-result', once: false },
    { stage: 'rejected-result', once: false },
  ])(
    'CLI在$stage期间收到停止后正常退出，不继续后续步骤，单次=$once',
    async ({ stage, once: runOnce }) => {
      const root = await temporary()
      const userId = randomUUID()
      const deviceId = randomUUID()
      const now = new Date().toISOString()
      const claim = agentExecutionClaimSchema.parse({
        execution: {
          id: randomUUID(),
          workItemId: randomUUID(),
          workRevision: 1,
          deviceId,
          toolCallId: 'stop-before-execution',
          spec: { kind: 'inspect_environment', workspace: null, requiredPrograms: [] },
          status: 'running',
          reason: null,
          sequence: 0,
          checkpoint: null,
          result: null,
          stopRequestedAt: null,
          endedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        attemptId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
      })
      const requested: string[] = []
      let nextClaim: typeof claim | null = claim
      let child: ChildProcess | undefined
      const protocol = new AbortController()
      let deadline: NodeJS.Timeout | undefined
      const polling = ['idle', 'after-result', 'rejected-result'].includes(stage)
      const { server, origin } = await testServer(async (request, response) => {
        try {
          const endpoint = request.url?.split('/').at(-1) ?? ''
          // 首次请求前还要启动 Windows 凭据服务和进程锁。进入协议后仍须在 15 秒内退出。
          deadline ??= setTimeout(() => protocol.abort(), 15_000)
          requested.push(endpoint)
          if (endpoint === stage) {
            const stopped = once(child!, 'message', { signal: AbortSignal.timeout(10_000) })
            child!.send('stop')
            expect((await stopped)[0]).toBe('stopped')
          }
          if (endpoint === 'claim' && nextClaim) nextClaim.leaseExpiresAt = leaseExpiry()
          const responses: Record<string, unknown> = {
            identity: { userId, deviceId },
            active: { claim: null },
            heartbeat: { received: true },
            claim: { claim: nextClaim },
            renew: { control: 'continue', leaseExpiresAt: leaseExpiry() },
            checkpoint: { received: true },
            result: { received: true, accepted: stage !== 'rejected-result' },
          }
          if (endpoint === 'claim') nextClaim = null
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify(responses[endpoint]))
        } catch (cause) {
          response.writeHead(500)
          response.end(String(cause))
        }
      })
      try {
        const configPath = join(root, 'runner.json')
        await saveRunnerState(configPath, {
          version: 1,
          server: origin,
          userId,
          deviceId,
          protectedCredential: await protectRunnerCredential(
            `tm_runner_${'a'.repeat(64)}`,
            'protect',
          ),
          workspaces: [],
        })
        const script = new URL('../scripts/agent-runner.ts', import.meta.url)
        const wrapper = `
        ${
          polling
            ? `
        import timers from 'node:timers/promises'
        import { syncBuiltinESMExports } from 'node:module'
        const delay = timers.setTimeout
        const now = performance.now.bind(performance)
        let offsetMs = 0
        Object.defineProperty(performance, 'now', { value: () => now() + offsetMs })
        timers.setTimeout = (ms, ...args) => {
          if (ms === 1000 || ms === 2000) {
            process.send(ms)
            if (ms === 1000 && '${stage}' === 'after-result' && offsetMs === 0) {
              offsetMs = 10000
              return delay(0, ...args)
            }
            process.emit('SIGINT')
          }
          return delay(ms, ...args)
        }
        syncBuiltinESMExports()
        `
            : ''
        }
        process.on('message', (message) => {
          if (message === 'stop') {
            process.emit('SIGINT')
            process.send('stopped')
          }
        })
        process.channel.unref()
      `
        child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            '--import',
            `data:text/javascript,${encodeURIComponent(wrapper)}`,
            fileURLToPath(script),
            'run',
            '--config',
            configPath,
            ...(runOnce ? ['--once'] : []),
          ],
          {
            cwd: fileURLToPath(new URL('../', import.meta.url)),
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          },
        )
        const messages: unknown[] = []
        child.on('message', (message) => messages.push(message))
        let diagnostics = ''
        child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
          diagnostics += chunk
        })
        child.stdout!.resume()
        const [code] = await once(child, 'exit', {
          signal: AbortSignal.any([protocol.signal, AbortSignal.timeout(60_000)]),
        })
        expect({ code, diagnostics }).toEqual({ code: 0, diagnostics: '' })
        const sequence = ['identity', 'active', 'heartbeat', 'claim', 'renew', 'checkpoint']
        if (polling) {
          const cycle = ['heartbeat', 'claim']
          const fastCycle = ['claim']
          switch (stage) {
            case 'after-result':
              expect(messages).toEqual([1000, 2000])
              expect(requested).toEqual([...sequence, 'result', ...fastCycle, ...cycle])
              break
            case 'rejected-result':
              expect(messages).toEqual([2000])
              expect(requested).toEqual([...sequence, 'result'])
              break
            default:
              expect(messages).toEqual([1000])
              expect(requested).toEqual([...sequence, 'result', ...fastCycle])
          }
          return
        }
        expect(requested).toEqual(sequence.slice(0, sequence.indexOf(stage) + 1))
        const journal = await RunnerJournal.read(join(root, 'execution.json'))
        if (stage === 'heartbeat') expect(journal).toBeNull()
        else
          expect(journal?.value).toMatchObject({
            executionId: claim.execution.id,
            attemptId: claim.attemptId,
            result: null,
            acknowledged: false,
          })
      } finally {
        clearTimeout(deadline)
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill()
          await once(child, 'exit')
        }
        server.closeAllConnections()
        await new Promise((done) => server.close(done))
      }
    },
    120_000,
  )
  it.each(['before', 'identity', 'active', 'heartbeat'])(
    '在%s阶段停止轮询后，不再领取新步骤',
    async (stage) => {
      const root = await temporary()
      const userId = randomUUID()
      const deviceId = randomUUID()
      const stop = new AbortController()
      const reason = new Error('已停止轮询')
      const requested: string[] = []
      const { server, origin } = await testServer((request, response) => {
        const endpoint = request.url?.split('/').at(-1) ?? ''
        requested.push(endpoint)
        if (endpoint === stage) stop.abort(reason)
        response.setHeader('Content-Type', 'application/json')
        const responses: Record<string, unknown> = {
          identity: { userId, deviceId },
          active: { claim: null },
          heartbeat: { received: true },
          claim: { claim: null },
        }
        response.end(JSON.stringify(responses[endpoint]))
      })
      try {
        const runner = new LocalAgentRunner(
          runnerConfigSchema.parse({
            version: 1,
            server: origin,
            userId,
            deviceId,
            protectedCredential: '仅构造实例，不解密',
            workspaces: [],
          }),
          'fixture-token',
          join(root, 'runner.json'),
        )
        if (stage === 'before') stop.abort(reason)
        await expect(runner.cycle(stop.signal)).rejects.toBe(reason)
        const sequence = ['identity', 'active', 'heartbeat']
        expect(requested).toEqual(sequence.slice(0, sequence.indexOf(stage) + 1))
        expect(await RunnerJournal.read(join(root, 'execution.json'))).toBeNull()
      } finally {
        server.closeAllConnections()
        await new Promise((done) => server.close(done))
      }
    },
  )
  it.each([false, true])(
    '文件已经写入但同步失败时报告未知，同时停止=%s仍保留实际成果',
    async (stopDuringSync) => {
      const root = await temporary()
      const workspace = join(root, 'workspace')
      await mkdir(workspace)
      const path = join(workspace, '成果.txt')
      const original = '原有成果，等待修改'
      const replacement = '更新后的成果'
      await writeFile(path, original)
      const handle = await open(path, 'r')
      const prototype = Object.getPrototypeOf(handle)
      await handle.close()
      const stop = new AbortController()
      const failure = vi.spyOn(prototype, 'sync').mockImplementationOnce(async () => {
        if (stopDuringSync) stop.abort(new Error('同时停止执行'))
        throw new Error('模拟磁盘同步失败')
      })
      const userId = randomUUID()
      const deviceId = randomUUID()
      const workspaceId = randomUUID()
      const policy = { fileAccess: 'workspace-write' as const, approval: 'ask' as const }
      const now = new Date().toISOString()
      const claim = agentExecutionClaimSchema.parse({
        execution: {
          id: randomUUID(),
          workItemId: randomUUID(),
          workRevision: 1,
          deviceId,
          toolCallId: 'partial-write',
          spec: {
            kind: 'local_tool',
            workspace: { id: workspaceId, path: workspace },
            requiredPrograms: [],
            policy,
            operation: {
              type: 'write_file',
              path: '成果.txt',
              content: replacement,
              expectedSha256: createHash('sha256').update(original).digest('hex'),
              append: false,
            },
          },
          status: 'running',
          reason: null,
          sequence: 0,
          checkpoint: null,
          result: null,
          stopRequestedAt: null,
          endedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        attemptId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
      })
      const receipts: AgentExecutionResult[] = []
      const { server, origin } = await testServer(async (request, response) => {
        try {
          const chunks = []
          for await (const chunk of request) chunks.push(Buffer.from(chunk))
          const body = Buffer.concat(chunks).toString('utf8')
          const endpoint = request.url?.split('/').at(-1)
          const responses: Record<string, unknown> = {
            identity: { userId, deviceId },
            active: { claim: null },
            claim: { claim },
            renew: { control: 'continue', leaseExpiresAt: claim.leaseExpiresAt },
            heartbeat: { received: true },
            checkpoint: { received: true },
            result: { received: true, accepted: false },
          }
          if (!endpoint || !(endpoint in responses)) throw new Error('测试收到非预期协议请求')
          if (endpoint === 'result')
            receipts.push(agentExecutionResultSchema.parse(JSON.parse(body)))
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify(responses[endpoint]))
        } catch (cause) {
          response.writeHead(500)
          response.end(String(cause))
        }
      })
      try {
        const runner = new LocalAgentRunner(
          runnerConfigSchema.parse({
            version: 1,
            server: origin,
            userId,
            deviceId,
            protectedCredential: '仅构造实例，不解密',
            workspaces: [{ id: workspaceId, path: workspace }],
            tools: policy,
          }),
          'fixture-token',
          join(root, 'runner.json'),
        )
        expect(await runner.cycle(stop.signal)).toMatchObject({
          state: 'executed',
          received: true,
          accepted: false,
        })
        expect(failure).toHaveBeenCalledTimes(1)
        expect(await readFile(path, 'utf8')).toBe(replacement)
        expect(receipts).toHaveLength(1)
        expect(receipts[0]).toMatchObject({
          outcome: 'unknown',
          processesEnded: true,
          toolResult: { type: 'write_file', value: { errorKind: 'uncertain' } },
        })
        expect(receipts[0]!.message).toContain('模拟磁盘同步失败')
        expect((await RunnerJournal.read(join(root, 'execution.json')))!.value.result).toEqual(
          receipts[0],
        )
      } finally {
        failure.mockRestore()
        server.closeAllConnections()
        await new Promise((done) => server.close(done))
      }
    },
  )
  it('日志响应丢失后重启，重传原块；文件继续增长也不改变待确认字节', async () => {
    const root = await temporary()
    const path = join(root, 'execution.json')
    const journal = new RunnerJournal(path, {
      executionId: randomUUID(),
      attemptId: randomUUID(),
      result: null,
      acknowledged: false,
      output: { stdout: 0, stderr: 0, pending: null },
    })
    await mkdir(journal.directory, { recursive: true })
    const first = Buffer.from('首批真实日志\n'.repeat(5_000))
    await writeFile(join(journal.directory, 'stdout'), first)
    let lost: unknown
    await expect(
      journal.upload(async (input) => {
        lost = input
        throw new Error('响应丢失')
      }),
    ).rejects.toThrow('响应丢失')
    const later = Buffer.from('断线期间继续增长\n')
    await appendFile(join(journal.directory, 'stdout'), later)
    const recovered = (await RunnerJournal.read(path))!
    const received: { offset: number; data: string }[] = []
    await recovered.upload(async (input) => {
      expect(input).toEqual(lost)
      received.push(input)
    })
    while (
      await recovered.upload(async (input) => {
        received.push(input)
      })
    ) {
      /* 收齐真实日志。 */
    }
    expect(Buffer.concat(received.map((input) => Buffer.from(input.data, 'base64')))).toEqual(
      Buffer.concat([first, later]),
    )
    expect(await recovered.logBytes()).toEqual({ stdout: first.length + later.length, stderr: 0 })
    expect((await RunnerJournal.read(path))!.value.output).toEqual({
      stdout: first.length + later.length,
      stderr: 0,
      pending: null,
    })
  })
  it.each([
    'http://example.com',
    'http://localhost.evil.example',
    'https://user:secret@example.com',
    'https://example.com/path',
    'https://example.com/?token=secret',
    'file:///C:/tmp',
  ])('拒绝不安全或含凭据的服务地址 %s', (value) => {
    expect(() => runnerServiceUrl(value)).toThrow()
  })
  it.each([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
    'https://example.com',
  ])('允许明确的 HTTPS 或回环源 %s', (value) => {
    expect(runnerServiceUrl(value)).toBe(value)
  })
  it('只核验明确登记的目录，真实运行时和不可达原因均可回读', async () => {
    const root = await temporary()
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const report = await inspectRunnerEnvironment([
      { id: randomUUID(), path: workspace },
      { id: randomUUID(), path: join(root, 'missing') },
    ])
    expect(report.programs).toEqual([
      { name: 'node', version: process.version, path: process.execPath },
    ])
    expect(report.workspaces[0]!.available).toBe(true)
    expect(report.workspaces[1]!.available).toBe(false)
    expect(report.workspaces[1]!.reason).toContain('ENOENT')
  })
  it.each(['linux', 'darwin'])(
    '%s仅可报告只读环境，不冒充支持Windows工具执行',
    async (platform) => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!
      try {
        Object.defineProperty(process, 'platform', { ...original, value: platform })
        const report = await inspectRunnerEnvironment([])
        expect(report.platform).toBe(platform)
        expect(report.tools).toBeUndefined()
        await expect(
          inspectRunnerEnvironment([], { fileAccess: 'workspace-write', approval: 'ask' }),
        ).rejects.toThrow('本地工具执行适配尚不可用')
      } finally {
        Object.defineProperty(process, 'platform', original)
      }
    },
  )
  it('本机状态原子替换，格式异常不能静默当作无记录', async () => {
    const root = await temporary()
    const file = join(root, 'config', 'state.json')
    expect(await readRunnerState(file)).toBeNull()
    await saveRunnerState(file, { sequence: 1 })
    await saveRunnerState(file, { sequence: 2 })
    expect(await readRunnerState(file)).toEqual({ sequence: 2 })
    expect(runnerConfigSchema.safeParse({ version: 1 }).success).toBe(false)
  })
  it.skipIf(process.platform !== 'win32')(
    'Windows DPAPI 真正加密和解密，磁盘副本不含明文凭据',
    async () => {
      const root = await temporary()
      const file = join(root, 'credential.json')
      const token = `tm_runner_${randomUUID()}`
      const encrypted = await protectRunnerCredential(token, 'protect')
      expect(encrypted).not.toContain(token)
      await saveRunnerState(file, { protectedCredential: encrypted })
      expect(await readFile(file, 'utf8')).not.toContain(token)
      expect(await protectRunnerCredential(encrypted, 'unprotect')).toBe(token)
      await expect(protectRunnerCredential('invalid-ciphertext', 'unprotect')).rejects.toThrow(
        '保护失败',
      )
    },
    // 加密、解密、拒绝无效密文分别启动一个 Windows PowerShell 进程。
    120_000,
  )
  it.skipIf(process.platform !== 'win32')(
    '同一绑定不能启动两个 runner，释放后可以重启',
    async () => {
      const path = join(await temporary(), 'runner.lock')
      const lock = await acquireRunnerLock(path)
      try {
        await expect(acquireRunnerLock(path)).rejects.toThrow('已有 runner')
      } finally {
        await lock.release()
      }
      expect(lock.lost.aborted).toBe(false)
      await (await acquireRunnerLock(path)).release()
    },
  )
  it.skipIf(process.platform !== 'win32')(
    '同一设备的配置副本共用锁，账号、设备和服务分别隔离',
    async () => {
      const root = await temporary()
      const config = runnerConfigSchema.parse({
        version: 1,
        server: 'http://localhost:3000',
        userId: randomUUID(),
        deviceId: randomUUID(),
        protectedCredential: '仅构造实例，不解密或请求',
        workspaces: [],
      })
      const runner = new LocalAgentRunner(config, 'fixture', join(root, 'original.json'))
      const copy = new LocalAgentRunner(config, 'fixture', join(root, 'copy', 'runner.json'))
      const lock = await acquireRunnerLock(runner.bindingKey)
      try {
        expect(copy.bindingKey).toBe(runner.bindingKey)
        await expect(acquireRunnerLock(copy.bindingKey)).rejects.toThrow('已有 runner')
        for (const change of [
          { server: 'https://example.com' },
          { userId: randomUUID() },
          { deviceId: randomUUID() },
        ]) {
          const other = new LocalAgentRunner({ ...config, ...change }, 'fixture', 'unused.json')
          expect(other.bindingKey).not.toBe(runner.bindingKey)
          await (await acquireRunnerLock(other.bindingKey)).release()
        }
      } finally {
        await lock.release()
      }
    },
  )
  it.skipIf(process.platform !== 'win32')(
    '锁辅助进程意外退出会报告失锁，并允许后续进程重新取得锁',
    async () => {
      const binding = randomUUID()
      const lock = await acquireRunnerLock(binding)
      const lost = once(lock.lost, 'abort')
      process.kill(lock.processId)
      await lost
      expect(lock.lost.aborted).toBe(true)
      expect((lock.lost.reason as Error).message).toContain('互斥量失效')
      await (await acquireRunnerLock(binding)).release()
    },
  )
  it('拒绝重定向，不向第二个源转发凭据', async () => {
    let forwarded = 0
    const target = await testServer((_request, response) => {
      forwarded++
      response.end('{}')
    })
    let source: Awaited<ReturnType<typeof testServer>> | undefined
    try {
      source = await testServer((_request, response) => {
        response.writeHead(302, { location: `${target.origin}/leak` })
        response.end()
      })
      await expect(
        new RunnerClient(source.origin, 'test-token').request(
          'POST',
          '/agent/runner/claim',
          z.object({}),
        ),
      ).rejects.toThrow()
      expect(forwarded).toBe(0)
    } finally {
      await Promise.all(
        [source?.server, target.server].map(async (server) => {
          server?.closeAllConnections()
          if (server) await new Promise((done) => server.close(done))
        }),
      )
    }
  })
  it('回环登记、原件下载和成果上传不经过全局代理', async () => {
    const id = randomUUID()
    const attempt = randomUUID()
    const bytes = 'test payload'
    const artifact = {
      size: Buffer.byteLength(bytes),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const root = await temporary()
    const path = join(root, 'artifact.txt')
    await writeFile(path, bytes)
    const calls: string[] = []
    let uploaded = ''
    const { server, origin } = await testServer((request, response) => {
      const url = request.url!
      calls.push(url)
      if (url.endsWith(`/input?attemptId=${attempt}`)) {
        response.setHeader('X-TM-Input', Buffer.from(JSON.stringify(artifact)).toString('base64'))
        response.end(bytes)
      } else if (url.endsWith('/artifact')) {
        request.setEncoding('utf8').on('data', (chunk: string) => {
          uploaded += chunk
        })
        request.on('end', () => response.end('{"received":true}'))
      } else {
        response.end(url.endsWith('/revoke') ? '{"revoked":true}' : '{}')
      }
    })
    const proxy = new ProxyAgent('http://127.0.0.1:1')
    const previous = getGlobalDispatcher()
    const client = new RunnerClient(origin, 'fixture')
    setGlobalDispatcher(proxy)
    try {
      await client.request('POST', '/agent/devices', z.object({}))
      await client.request(
        'POST',
        `/agent/devices/${id}/revoke`,
        z.object({ revoked: z.literal(true) }),
      )
      const input = await client.downloadArtifact(id, attempt, AbortSignal.timeout(2_000))
      expect(await new Response(input.stream).text()).toBe(bytes)
      await client.uploadArtifact(
        id,
        { ...artifact, attemptId: attempt, name: 'artifact.txt', contentType: 'text/plain' },
        path,
      )
      expect(uploaded).toBe(bytes)
      expect(calls).toEqual([
        '/api/v1/agent/devices',
        `/api/v1/agent/devices/${id}/revoke`,
        `/api/v1/agent/runner/executions/${id}/input?attemptId=${attempt}`,
        `/api/v1/agent/runner/executions/${id}/artifact`,
      ])
    } finally {
      setGlobalDispatcher(previous)
      await Promise.all([proxy.destroy(), client.close()])
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })
  it('文件发送完仍收不到确认时可重连，重送的是同一快照', async () => {
    const id = randomUUID()
    const attemptId = randomUUID()
    const bytes = '固定交付快照'
    const path = join(await temporary(), 'artifact.txt')
    await writeFile(path, bytes)
    const input = {
      attemptId,
      name: 'artifact.txt',
      contentType: 'text/plain',
      size: Buffer.byteLength(bytes),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    let observeFirst!: () => void
    const firstArrived = new Promise<void>((resolve) => {
      observeFirst = resolve
    })
    const uploads: string[] = []
    const { server, origin } = await testServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      uploads.push(Buffer.concat(chunks).toString())
      if (uploads.length === 1) observeFirst()
      else response.end('{"received":true}')
    })
    const client = new RunnerClient(origin, 'fixture')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = client.uploadArtifact(id, input, path).catch((cause: unknown) => cause)
      await firstArrived
      await vi.advanceTimersByTimeAsync(15_000)
      const error = await first
      expect(error).toBeInstanceOf(RunnerRequestError)
      expect(error).toMatchObject({
        retryable: true,
        message: expect.stringContaining('等待服务端确认'),
      })
      await expect(client.uploadArtifact(id, input, path)).resolves.toEqual({ received: true })
      expect(uploads).toEqual([bytes, bytes])
    } finally {
      vi.useRealTimers()
      await client.close()
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })
  it.each([
    { status: 503, body: '<html>temporary unavailable</html>', retryable: true },
    { status: 429, body: '请求过多', retryable: true },
    { status: 401, body: '{"error":{"message":"设备已撤销"}}', retryable: false },
    { status: 200, body: '<html>unexpected proxy page</html>', retryable: false },
    { status: 200, body: '{"received":"wrong"}', retryable: false },
  ])('HTTP$status 或响应异常保留原文并区分重连资格', async ({ status, body, retryable }) => {
    const token = 'fixture-credential-to-redact'
    const { server, origin } = await testServer((_request, response) => {
      response.writeHead(status)
      response.end(`${body}${status === 503 ? token : ''}`)
    })
    try {
      const error = await new RunnerClient(origin, token)
        .request('POST', '/agent/runner/heartbeat', z.object({ received: z.literal(true) }), {})
        .catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(RunnerRequestError)
      expect((error as RunnerRequestError).retryable).toBe(retryable)
      expect((error as Error).message).toContain('原始响应')
      expect((error as Error).message).toContain(body.replaceAll('"', '\\"'))
      expect((error as Error).message).not.toContain(token)
    } finally {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })
  it('连接失败明确可重连，路径越界在发送前拒绝', async () => {
    const { server, origin } = await testServer()
    const client = new RunnerClient(origin, 'fixture')
    await new Promise((done) => server.close(done))
    for (const path of ['/events', '/agent/runner/../memories', '/agent/runner/claim?secret=x'])
      await expect(client.request('GET', path, z.object({}))).rejects.toThrow('非协议路径')
    const error = await client.request('POST', '/agent/runner/claim', z.object({})).catch((e) => e)
    expect(error).toBeInstanceOf(RunnerRequestError)
    expect(error.retryable).toBe(true)
    expect(error.message).toContain('连接未完成')
  })
})
