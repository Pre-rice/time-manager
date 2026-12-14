import { parseArgs } from 'node:util'
import { homedir, hostname } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { agentDeviceSchema, agentToolPolicySchema } from '@tm/shared/contracts'
import { RunnerClient, RunnerRequestError, runnerServiceUrl } from '../src/runner/client.js'
import {
  LocalAgentRunner,
  inspectRunnerEnvironment,
  runnerConfigSchema,
} from '../src/runner/runtime.js'
import {
  acquireRunnerLock,
  protectRunnerCredential,
  saveRunnerState,
} from '../src/runner/storage.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string' },
    name: { type: 'string' },
    workspace: { type: 'string' },
    home: { type: 'string' },
    config: { type: 'string' },
    once: { type: 'boolean' },
    managed: { type: 'boolean' },
    'session-stdin': { type: 'boolean' },
    'file-access': { type: 'string' },
    approval: { type: 'string' },
    'skill-root': { type: 'string', multiple: true },
  },
})

async function main() {
  const home = resolve(
    values.home ?? process.env['TIME_MANAGER_HOME'] ?? join(homedir(), '.time-manager'),
  )
  if (positionals[0] === 'bind') {
    if (!values.server || !values['session-stdin'])
      throw new Error('绑定须指定 --server，并通过 --session-stdin 临时读取账号会话凭据')
    if (process.platform !== 'win32')
      throw new Error('此系统尚无安全凭据存储适配，不能绑定；不会明文保存令牌')
    const server = runnerServiceUrl(values.server)
    let sessionToken = ''
    for await (const chunk of process.stdin) sessionToken += String(chunk)
    sessionToken = sessionToken.trim()
    if (!/^[0-9a-f]{64}$/.test(sessionToken)) throw new Error('账号会话凭据格式无效')
    const workspaces = values.workspace
      ? [{ id: randomUUID(), path: resolve(values.workspace) }]
      : []
    const tools = agentToolPolicySchema.parse({
      fileAccess: values['file-access'] ?? 'workspace-write',
      approval: values.approval ?? 'ask',
    })
    const capabilities = await inspectRunnerEnvironment(workspaces, tools)
    const unavailable = capabilities.workspaces.find((workspace) => !workspace.available)
    if (unavailable) throw new Error(`工作区不可用：${unavailable.reason}`)
    const client = new RunnerClient(server, sessionToken)
    try {
      const binding = await client.request(
        'POST',
        '/agent/devices',
        z.object({
          userId: z.uuid(),
          device: agentDeviceSchema,
          token: z.string().regex(/^tm_runner_[0-9a-f]{64}$/),
        }),
        { name: values.name ?? hostname(), kind: 'local', capabilities },
      )
      const configPath = join(
        home,
        'accounts',
        createHash('sha256').update(server).digest('hex').slice(0, 24),
        binding.userId,
        'devices',
        binding.device.id,
        'runner.json',
      )
      try {
        const config = runnerConfigSchema.parse({
          version: 1,
          server,
          userId: binding.userId,
          deviceId: binding.device.id,
          protectedCredential: await protectRunnerCredential(binding.token, 'protect'),
          workspaces: capabilities.workspaces.map(({ id, path }) => ({ id, path })),
          tools,
          skillRoots: [
            join(home, 'skills'),
            ...workspaces.map(({ path }) => join(path, '.agents', 'skills')),
            ...(values['skill-root'] ?? []).map((path) => resolve(path)),
          ],
        })
        await saveRunnerState(configPath, config)
      } catch (cause) {
        // 只撤销本次新建的绑定，不能留下用户无法取回的有效凭据。
        try {
          await client.request(
            'POST',
            `/agent/devices/${binding.device.id}/revoke`,
            z.object({ revoked: z.literal(true) }),
          )
        } catch (revokeCause) {
          throw new Error(
            `本机绑定保存失败，且新设备撤销失败；设备${binding.device.id}须撤销。撤销错误：${revokeCause instanceof Error ? revokeCause.message : String(revokeCause)}。原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
          )
        }
        throw cause
      }
      console.log(JSON.stringify({ bound: true, configPath }))
    } finally {
      await client.close()
    }
    return
  }
  if (positionals[0] === 'run') {
    if (!values.config) throw new Error('运行须指定该账号设备的 --config 路径')
    return run(resolve(values.config), values.once)
  }
  throw new Error(
    '用法：bind --server <源地址> --session-stdin [--workspace <目录>] [--home <主目录>] [--file-access read-only|workspace-write|full-access] [--approval ask|never] [--skill-root <目录，可重复>]；或 run --config <绑定配置> [--once]。',
  )
}

async function run(configPath: string, once = false) {
  if (values.managed && !process.connected) throw new Error('托管执行器须由本机服务启动')
  const runner = await LocalAgentRunner.open(
    configPath,
    fileURLToPath(new URL('../skills', import.meta.url)),
  )
  const lock = await acquireRunnerLock(runner.bindingKey)
  const lockLost = () => {
    console.error('runner 互斥量失效，立即退出；未完成步骤由服务端核对，不自动重跑')
    // 不能只让主循环返回：仍在等待的请求或文件操作可能继续运行。
    process.exit(1)
  }
  lock.lost.addEventListener('abort', lockLost, { once: true })
  lock.lost.throwIfAborted()
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  if (values.managed) {
    process.once('disconnect', stop)
    if (!process.connected) stop()
  }
  let ready = !values.managed
  const onHeartbeat = () => {
    if (ready || !process.connected) return
    ready = true
    process.send?.('ready')
  }
  try {
    let disconnected: string | null = null
    let fastPollUntil = 0
    do {
      try {
        const result = await runner.cycle(abort.signal, onHeartbeat)
        if (disconnected !== null) console.log(JSON.stringify({ state: 'reconnected' }))
        disconnected = null
        if (once || result.state !== 'idle') console.log(JSON.stringify(result))
        if (result.state !== 'idle') {
          // 模型拿到回执后可能很快派发下一步。只在近期有回执时加快检查。
          fastPollUntil = result.accepted ? performance.now() + 8_000 : 0
          if (!once && result.accepted) continue
        }
      } catch (cause) {
        if (abort.signal.aborted && cause === abort.signal.reason) break
        if (!ready || once || !(cause instanceof RunnerRequestError) || !cause.retryable)
          throw cause
        if (disconnected !== cause.message)
          console.error(JSON.stringify({ state: 'disconnected', error: cause.message }))
        disconnected = cause.message
        fastPollUntil = 0
      }
      if (once || abort.signal.aborted) break
      const wait = disconnected !== null ? 5_000 : performance.now() < fastPollUntil ? 1_000 : 2_000
      await setTimeout(wait, undefined, {
        signal: abort.signal,
      }).catch((cause: unknown) => {
        if (!abort.signal.aborted) throw cause
      })
    } while (!abort.signal.aborted)
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    process.off('disconnect', stop)
    lock.lost.removeEventListener('abort', lockLost)
    try {
      await runner.close()
    } finally {
      await lock.release()
    }
  }
}

main().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : String(cause))
  process.exitCode = 1
})
