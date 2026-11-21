import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import type { AgentDevice, AgentToolPolicy } from '@tm/shared/contracts'
import {
  AgentExecutionError,
  StateConflictError,
  UnauthorizedError,
  ValidationError,
} from '../lib/errors.js'
import { AgentDevicesService } from '../services/agent/devices.js'
import { inspectRunnerEnvironment, runnerConfigSchema } from './runtime.js'
import { protectRunnerCredential, readRunnerState, saveRunnerState } from './storage.js'

const tools = { fileAccess: 'workspace-write', approval: 'ask' } as const
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const childEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(systemroot|windir|path|pathext|temp|tmp|userprofile|homedrive|homepath|appdata|localappdata|programfiles(?:\(x86\))?|programdata)$/i.test(
        key,
      ),
    ),
  )

async function pickWindowsDirectory(signal: AbortSignal) {
  signal.throwIfAborted()
  const { pickNativeDirectory } = await import('@deepseek-ai/dsh-host-directory-picker-native')
  return pickNativeDirectory(signal)
}

export class LocalWorkspaces {
  private picking = false
  private closing = false
  private readonly runners = new Map<
    string,
    { child: ChildProcess; ready: Promise<void>; exited: Promise<void> }
  >()
  private readonly accounts: string

  constructor(
    readonly origin: URL,
    private readonly server: string,
    private readonly home: string,
    private readonly runnerArgs: string[],
    private readonly pick = pickWindowsDirectory,
  ) {
    this.accounts = join(home, 'accounts', digest(server))
  }

  async restore(devices: AgentDevicesService) {
    const bindings = await readdir(this.accounts, { withFileTypes: true }).catch(
      (cause: unknown) => {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw cause
      },
    )
    await Promise.all(
      bindings
        .filter((entry) => entry.isDirectory() && z.uuid().safeParse(entry.name).success)
        .map(async ({ name: userId }) => {
          const root = join(this.accounts, userId, 'local-workspaces')
          const configs = await readdir(root, { withFileTypes: true })
          const active = new Set(
            (await devices.list(userId))
              .filter((device) => !device.revokedAt)
              .map((device) => device.id),
          )
          await Promise.all(
            configs
              .filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
              .map(async ({ name }) => {
                const configPath = join(root, name, 'runner.json')
                const config = runnerConfigSchema.parse(await readRunnerState(configPath))
                if (config.userId !== userId || config.server !== this.server)
                  throw new Error('本机目录的绑定配置与账号或共享服务不符')
                if (active.has(config.deviceId)) await this.startRunner(configPath)
              }),
          )
        }),
    )
  }

  async close() {
    this.closing = true
    await Promise.all(
      [...this.runners.values()].map(({ child, exited }) => {
        if (child.connected) child.disconnect()
        return exited
      }),
    )
  }

  private async bindingFor(userId: string, device: AgentDevice) {
    const [workspace] = device.capabilities.workspaces
    if (
      device.kind !== 'local' ||
      device.revokedAt ||
      device.capabilities.workspaces.length !== 1 ||
      !workspace
    )
      return null
    const configPath = join(
      this.accounts,
      userId,
      'local-workspaces',
      digest(workspace.path.toLowerCase()),
      'runner.json',
    )
    const stored = await readRunnerState(configPath)
    if (stored === null) return null
    const config = runnerConfigSchema.parse(stored)
    if (
      config.userId !== userId ||
      config.server !== this.server ||
      config.deviceId !== device.id ||
      config.workspaces[0]?.id !== workspace.id ||
      config.workspaces[0].path.toLowerCase() !== workspace.path.toLowerCase()
    )
      return null
    return { config, configPath }
  }

  async listPolicies(userId: string, devices: AgentDevice[]) {
    const entries = await Promise.all(
      devices.map(async (device) => {
        const binding = await this.bindingFor(userId, device)
        return [device.id, binding?.config.tools] as const
      }),
    )
    return Object.fromEntries(
      entries.filter(
        (entry): entry is readonly [string, AgentToolPolicy] => entry[1] !== undefined,
      ),
    )
  }

  async setPolicy(userId: string, device: AgentDevice, policy: AgentToolPolicy) {
    const binding = await this.bindingFor(userId, device)
    if (!binding) throw new ValidationError('只能更改在这台电脑上选择的工作目录权限', null)
    await saveRunnerState(binding.configPath, { ...binding.config, tools: policy })
  }

  async select(
    devices: AgentDevicesService,
    userId: string,
    sessionId: string,
    signal: AbortSignal,
  ) {
    if (this.picking) throw new StateConflictError('已有工作目录选择窗口，请先完成或取消', {})
    this.picking = true
    try {
      const selected = await this.pick(signal)
      if (selected === null) return null
      signal.throwIfAborted()
      const path = await realpath(resolve(selected))
      const configPath = join(
        this.accounts,
        userId,
        'local-workspaces',
        digest(path.toLowerCase()),
        'runner.json',
      )
      const stored = await readRunnerState(configPath)
      const config = stored === null ? null : runnerConfigSchema.parse(stored)
      if (
        config &&
        (config.userId !== userId ||
          config.server !== this.server ||
          config.workspaces[0]?.path.toLowerCase() !== path.toLowerCase())
      )
        throw new Error('本机目录的绑定配置与所选目录不符')
      const previous =
        config && (await devices.list(userId)).find((item) => item.id === config.deviceId)
      const existing = previous?.revokedAt ? null : config
      const workspaceId = existing?.workspaces[0]?.id ?? randomUUID()
      const policy = existing?.tools ?? tools
      const capabilities = await inspectRunnerEnvironment([{ id: workspaceId, path }], policy)
      const workspace = capabilities.workspaces[0]!
      if (!workspace.available)
        throw new ValidationError(`工作目录不可用：${workspace.reason}`, null)
      const deviceId = existing?.deviceId ?? randomUUID()
      const credential = existing
        ? await protectRunnerCredential(existing.protectedCredential, 'unprotect')
        : `tm_runner_${randomBytes(32).toString('hex')}`
      if (!existing) {
        const previousRunner = this.runners.get(configPath)
        if (previousRunner) {
          if (previousRunner.child.connected) previousRunner.child.disconnect()
          await previousRunner.exited
        }
        await saveRunnerState(
          configPath,
          runnerConfigSchema.parse({
            version: 1,
            server: this.server,
            userId,
            deviceId,
            protectedCredential: await protectRunnerCredential(credential, 'protect'),
            workspaces: [{ id: workspaceId, path }],
            tools,
            skillRoots: [join(this.home, 'skills'), join(path, '.agents', 'skills')],
          }),
        )
      }
      signal.throwIfAborted()
      await devices.registerLocal(userId, sessionId, {
        deviceId,
        credential,
        name: `${hostname()} · ${basename(path) || path}`.slice(0, 100),
        capabilities,
      })
      await this.startRunner(configPath)
      const device = (await devices.list(userId)).find(
        (entry) => entry.id === deviceId && !entry.revokedAt,
      )
      if (!device) throw new StateConflictError('设备连接已撤销', {})
      return { device, workspaceId, policy }
    } catch (cause) {
      if (signal.aborted) throw new ValidationError('已取消选择工作目录', null)
      if (
        cause instanceof StateConflictError ||
        cause instanceof ValidationError ||
        cause instanceof UnauthorizedError
      )
        throw cause
      const reason = cause instanceof Error ? cause.message : String(cause)
      throw new AgentExecutionError(`连接本机工作目录失败：${reason}`, null)
    } finally {
      this.picking = false
    }
  }

  private startRunner(configPath: string) {
    if (this.closing) throw new StateConflictError('本机服务正在关闭，请稍后重试', {})
    const running = this.runners.get(configPath)
    if (running) return running.ready
    const child = spawn(
      process.execPath,
      [...this.runnerArgs, 'run', '--config', configPath, '--managed'],
      {
        env: childEnv(),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      },
    )
    let diagnostic = ''
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      diagnostic = (diagnostic + text).slice(-4_000)
    })
    const exited = new Promise<void>((done) => {
      const remove = () => {
        if (this.runners.get(configPath)?.child === child) this.runners.delete(configPath)
        done()
      }
      // Windows 上主动断开 IPC 后，子进程退出时可能只触发 exit。
      child.once('exit', remove)
      child.once('error', remove)
    })
    let online = false
    const ready = new Promise<void>((connected, reject) => {
      child.once('message', (message) => {
        if (message === 'ready') {
          online = true
          connected()
        } else {
          if (child.connected) child.disconnect()
          reject(new Error('本机执行器返回了无效的启动结果'))
        }
      })
      child.once('error', reject)
      child.once('exit', (code) => {
        const reason = diagnostic.trim() || `本机执行器退出，退出码 ${code}`
        if (!online) reject(new Error(reason))
        else if (code !== 0 && !this.closing) console.error('[本机执行器]', reason)
      })
    })
    this.runners.set(configPath, { child, ready, exited })
    return ready
  }
}
