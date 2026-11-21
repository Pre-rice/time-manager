import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { serve } from '@hono/node-server'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  agentDeviceSchema,
  agentExecutionClaimSchema,
  agentExecutionSchema,
  agentExecutionReceiptsSchema,
  loginResponseSchema,
} from '@tm/shared/contracts'
import { createApp, createDepsFromEnv } from '../src/app.js'
import { users, agentWorkItems } from '../src/db/schema.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { runnerConfigSchema } from '../src/runner/runtime.js'
import { protectRunnerCredential, saveRunnerState, readRunnerState } from '../src/runner/storage.js'

// 显式调用才运行；不消费模型额度，只创建并精确清理本脚本的独立账号和临时目录。
process.loadEnvFile(new URL('../../../.env', import.meta.url))
assert.equal(process.platform, 'win32', '本机安全存储与互斥量验收要求 Windows')
const deps = createDepsFromEnv()
const root = await mkdtemp(join(tmpdir(), 'tm-runner-smoke-'))
const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const secrets = [deps.env.DATABASE_URL, deps.env.SESSION_SECRET, deps.env.CREDENTIAL_MASTER_KEY]
const redact = (value: string) =>
  secrets.reduce((text, secret) => text.replaceAll(secret, '[已隐藏凭据]'), value)
const username = `runner-smoke-${randomUUID()}`
let userId: string | null = null
let offline = false
let loseResultResponse = false
let lostResponses = 0
const app = createApp(deps)
const server = serve({
  fetch: async (request) => {
    const path = new URL(request.url).pathname
    if (offline && path.startsWith('/api/v1/agent/runner/'))
      return new Response('受控断线验收：共享服务暂不可达', { status: 503 })
    const response = await app.fetch(request)
    if (loseResultResponse && path.endsWith('/result') && response.ok) {
      loseResultResponse = false
      lostResponses++
      return new Response('受控断线验收：结果已保存但回执响应丢失', { status: 503 })
    }
    return response
  },
  hostname: '127.0.0.1',
  port: 0,
})
let backgroundRunner: ReturnType<typeof spawnRunner> | null = null

function runnerEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      [
        'systemroot',
        'windir',
        'path',
        'userprofile',
        'appdata',
        'localappdata',
        'temp',
        'tmp',
      ].includes(key.toLowerCase()),
    ),
  )
}

function spawnRunner(args: string[]) {
  const runnerEntry = process.argv.includes('--built')
    ? ['dist/runner.js']
    : ['--import', 'tsx', 'scripts/agent-runner.ts']
  return spawn(process.execPath, [...runnerEntry, ...args], {
    cwd,
    env: runnerEnvironment(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function startBackground(configPath: string) {
  const child = spawnRunner(['run', '--config', configPath])
  child.stdin.end()
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const done = new Promise<number | null>((finish, fail) => {
    child.once('close', finish)
    child.once('error', fail)
  })
  return {
    child,
    done,
    get stdout() {
      return stdout
    },
    get stderr() {
      return stderr
    },
    async waitForOutput(stream: 'stdout' | 'stderr', expression: RegExp) {
      await new Promise<void>((finish, fail) => {
        const timer = setTimeout(() => complete(new Error('常驻 runner 验收等待超时')), 40_000)
        const complete = (error?: Error) => {
          clearTimeout(timer)
          child[stream].off('data', check)
          if (error) fail(error)
          else finish()
        }
        const check = () => {
          if (expression.test(stream === 'stdout' ? stdout : stderr)) complete()
        }
        child[stream].on('data', check)
        void done.then(
          (code) => complete(new Error(`常驻 runner 提前退出${code}：${redact(stderr)}`)),
          fail,
        )
        check()
      })
    },
  }
}

async function stopLockHelper(parentId: number) {
  const { stdout } = await promisify(execFile)(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$children = @(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parentId}' -ErrorAction Stop | Where-Object { $_.Name -eq 'powershell.exe' } | ForEach-Object { [int]$_.ProcessId }); ConvertTo-Json -Compress -InputObject $children`,
    ],
    { windowsHide: true, env: runnerEnvironment(), timeout: 10_000 },
  )
  const children = z.array(z.number().int().positive()).parse(JSON.parse(stdout))
  assert.equal(children.length, 1, '只允许终止本次 runner 唯一的直接锁辅助进程')
  process.kill(children[0]!)
}

async function cli(args: string[], input?: string, expectSuccess = true) {
  const child = spawnRunner(args)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const done = new Promise<number | null>((finish, fail) => {
    child.once('error', fail)
    child.once('close', finish)
  })
  child.stdin.end(input)
  const code = await done
  if (expectSuccess) assert.equal(code, 0, redact(stderr))
  else assert.notEqual(code, 0)
  for (const secret of secrets) {
    assert(!stdout.includes(secret), 'runner stdout 出现凭据')
    assert(!stderr.includes(secret), 'runner stderr 出现凭据')
  }
  return { stdout, stderr, code }
}

try {
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  async function request<T>(
    path: string,
    schema: z.ZodType<T>,
    token: string | null,
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const raw = await response.text()
    assert(response.ok, redact(`HTTP${response.status} ${path} ${raw}`))
    return schema.parse(JSON.parse(raw))
  }
  const password = randomUUID()
  secrets.push(password)
  const account = await request('/auth/register', loginResponseSchema, null, { username, password })
  userId = account.user.id
  secrets.push(account.token)
  const workspace = join(root, '用户指定工作区')
  await mkdir(workspace)
  await writeFile(join(workspace, '保留.txt'), '不修改、不重排用户目录', 'utf8')
  const binding = await cli(
    [
      'bind',
      '--server',
      origin,
      '--session-stdin',
      '--home',
      join(root, 'agent-home'),
      '--workspace',
      workspace,
    ],
    account.token,
  )
  const { configPath } = z
    .object({ bound: z.literal(true), configPath: z.string() })
    .parse(JSON.parse(binding.stdout))
  const configRaw = await readFile(configPath, 'utf8')
  const config = runnerConfigSchema.parse(JSON.parse(configRaw))
  const deviceToken = await protectRunnerCredential(config.protectedCredential, 'unprotect')
  secrets.push(deviceToken)
  assert(!configRaw.includes(deviceToken))
  assert(!configRaw.includes(account.token))
  const tamperedConfig = join(dirname(configPath), 'wrong-account.json')
  await saveRunnerState(tamperedConfig, { ...config, userId: randomUUID() })
  await cli(['run', '--config', tamperedConfig, '--once'], undefined, false)
  assert.equal(await readRunnerState(join(dirname(configPath), 'execution.json')), null)
  const { devices } = await request(
    '/agent/devices',
    z.object({ devices: z.array(agentDeviceSchema) }),
    account.token,
  )
  const device = devices.find((value) => value.id === config.deviceId)
  assert(device)
  const conversation = await new AgentWorksService(deps).main(userId)
  const [work] = await deps.db
    .insert(agentWorkItems)
    .values({
      id: randomUUID(),
      userId,
      conversationId: conversation.id,
      goal: '独立 runner 真进程验收',
    })
    .returning()
  assert(work)
  async function enqueue() {
    const { execution } = await request(
      '/agent/executions',
      z.object({ execution: agentExecutionSchema }),
      account.token,
      {
        id: randomUUID(),
        workItemId: work!.id,
        workRevision: work!.revision,
        deviceId: device!.id,
        toolCallId: randomUUID(),
        spec: {
          kind: 'inspect_environment',
          workspace: {
            id: device!.capabilities.workspaces[0]!.id,
            path: device!.capabilities.workspaces[0]!.path,
          },
          requiredPrograms: [{ name: 'node', version: process.version }],
        },
      },
    )
    return execution
  }
  const execution = await enqueue()
  const ran = JSON.parse((await cli(['run', '--config', configPath, '--once'])).stdout) as {
    state: string
    accepted: boolean
  }
  assert.equal(ran.state, 'executed')
  assert.equal(ran.accepted, true)
  const current = await request(
    `/agent/executions/${execution.id}`,
    z.object({ execution: agentExecutionSchema }),
    account.token,
  )
  assert.equal(current.execution.status, 'succeeded')
  assert(current.execution.result)
  assert.equal(current.execution.result.report?.programs[0]?.version, process.version)
  assert.equal(current.execution.result.report?.workspaces[0]?.available, true)
  assert.equal(
    JSON.parse((await cli(['run', '--config', configPath, '--once'])).stdout).state,
    'idle',
  )
  await saveRunnerState(join(dirname(configPath), 'execution.json'), {
    executionId: execution.id,
    attemptId: current.execution.result.attemptId,
    result: current.execution.result,
    acknowledged: false,
  })
  assert.equal(
    JSON.parse((await cli(['run', '--config', configPath, '--once'])).stdout).state,
    'recovered',
  )
  assert.equal(
    (
      await request(
        `/agent/executions/${execution.id}/receipts`,
        agentExecutionReceiptsSchema,
        account.token,
      )
    ).receipts.length,
    1,
  )
  const interrupted = await enqueue()
  const { claim } = await request(
    '/agent/runner/claim',
    z.object({ claim: agentExecutionClaimSchema.nullable() }),
    deviceToken,
    {},
  )
  assert.equal(claim?.execution.id, interrupted.id)
  const recovered = JSON.parse((await cli(['run', '--config', configPath, '--once'])).stdout) as {
    state: string
    accepted: boolean
  }
  assert.equal(recovered.state, 'recovered')
  assert.equal(recovered.accepted, false)
  const unknown = await request(
    `/agent/executions/${interrupted.id}`,
    z.object({ execution: agentExecutionSchema }),
    account.token,
  )
  assert.equal(unknown.execution.status, 'unknown')
  assert.equal(unknown.execution.result, null)
  assert(unknown.execution.endedAt)
  const stopped = await enqueue()
  assert(
    (
      await request(
        '/agent/runner/claim',
        z.object({ claim: agentExecutionClaimSchema.nullable() }),
        deviceToken,
        {},
      )
    ).claim,
  )
  const stop = await request(
    `/agent/executions/${stopped.id}/stop`,
    z.object({ execution: agentExecutionSchema }),
    account.token,
    {},
  )
  assert.equal(stop.execution.status, 'stop_requested')
  assert.equal(
    JSON.parse((await cli(['run', '--config', configPath, '--once'])).stdout).accepted,
    false,
  )
  assert.equal(
    (
      await request(
        `/agent/executions/${stopped.id}`,
        z.object({ execution: agentExecutionSchema }),
        account.token,
      )
    ).execution.status,
    'stopped',
  )
  assert.deepEqual(await readdir(workspace), ['保留.txt'])
  assert.equal(await readFile(join(workspace, '保留.txt'), 'utf8'), '不修改、不重排用户目录')

  // 常驻进程保持存活并先回送持久化回执；恢复连接不能重做已经完成的步骤。
  offline = true
  let background = startBackground(configPath)
  backgroundRunner = background.child
  await background.waitForOutput('stderr', /"state":"disconnected"/)
  const copiedConfig = join(root, 'copied-home', 'runner.json')
  await saveRunnerState(copiedConfig, config)
  assert.match(
    (await cli(['run', '--config', copiedConfig, '--once'], undefined, false)).stderr,
    /此绑定已有 runner/,
  )
  await stopLockHelper(background.child.pid!)
  assert.equal(await background.done, 1)
  assert.match(background.stderr, /互斥量失效，立即退出/)
  for (const secret of secrets) {
    assert(!background.stdout.includes(secret), '失锁 runner stdout 出现凭据')
    assert(!background.stderr.includes(secret), '失锁 runner stderr 出现凭据')
  }
  backgroundRunner = null
  background = startBackground(configPath)
  backgroundRunner = background.child
  await background.waitForOutput('stderr', /"state":"disconnected"/)
  const reconnectExecution = await enqueue()
  loseResultResponse = true
  offline = false
  await background.waitForOutput('stdout', /"state":"recovered","received":true,"accepted":true/)
  assert.equal(lostResponses, 1)
  assert.match(background.stdout, /"state":"reconnected"/)
  assert.equal(
    (
      await request(
        `/agent/executions/${reconnectExecution.id}/receipts`,
        agentExecutionReceiptsSchema,
        account.token,
      )
    ).receipts.length,
    1,
  )
  assert.equal(
    (
      await request(
        `/agent/executions/${reconnectExecution.id}`,
        z.object({ execution: agentExecutionSchema }),
        account.token,
      )
    ).execution.status,
    'succeeded',
  )
  await request(
    `/agent/devices/${device.id}/revoke`,
    z.object({ revoked: z.literal(true) }),
    account.token,
    {},
  )
  assert.equal(await background.done, 1)
  backgroundRunner = null
  assert.match(background.stderr, /HTTP401/)
  for (const secret of secrets) {
    assert(!background.stdout.includes(secret), '常驻 runner stdout 出现凭据')
    assert(!background.stderr.includes(secret), '常驻 runner stderr 出现凭据')
  }
  assert.match(
    (await cli(['run', '--config', configPath, '--once'], undefined, false)).stderr,
    /HTTP401/,
  )
  console.log(
    JSON.stringify({
      binding: true,
      dpapi: true,
      independentProcess: true,
      duplicateConfigBlocked: true,
      lockLossStopsRunner: true,
      actualEnvironment: true,
      replayDeduplication: true,
      restartUnknownNotReplayed: true,
      reconnectWithoutReplay: true,
      lostResponseRecovered: true,
      stopAcknowledged: true,
      revocation: true,
      workspaceUntouched: true,
    }),
  )
} catch (cause) {
  console.error(redact(cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)))
  process.exitCode = 1
} finally {
  backgroundRunner?.kill()
  if (userId) await deps.db.delete(users).where(eq(users.id, userId))
  else await deps.db.delete(users).where(eq(users.username, username))
  const leftovers = await deps.db.execute(
    sql`select count(*)::int as count from users where username = ${username}`,
  )
  assert.equal(leftovers.rows[0]?.['count'], 0)
  if ('closeAllConnections' in server) server.closeAllConnections()
  await new Promise<void>((done, fail) => server.close((cause) => (cause ? fail(cause) : done())))
  assert(resolve(root).startsWith(resolve(tmpdir())), '拒绝清理临时目录之外的位置')
  await rm(root, { recursive: true, force: true })
  console.log(JSON.stringify({ temporaryAccountRemaining: 0, temporaryHomeRemoved: true }))
}
