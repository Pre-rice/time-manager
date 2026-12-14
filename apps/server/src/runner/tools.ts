import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, openSync, closeSync, existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  stat,
  rename,
  rm,
  link,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { AgentExecutionSpec, AgentToolPolicy } from '@tm/shared/contracts'

type LocalSpec = Extract<AgentExecutionSpec, { kind: 'local_tool' }>
export type ToolEnvironment = {
  policy: AgentToolPolicy
  workspace: string
  stateDirectory: string
  skillRoots: string[]
  bundledSkillRoot?: string
  receiveArtifact?: (
    signal: AbortSignal,
  ) => Promise<{ stream: ReadableStream<Uint8Array>; size: number; sha256: string }>
  approvedPath?: string
  commandSandbox?: () => ReturnType<typeof createCommandSandbox>
}

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
export class LocalToolError extends Error {
  constructor(
    message: string,
    readonly errorKind: 'permission' | 'uncertain',
    readonly processesEnded = true,
    readonly permissionScope?: string,
  ) {
    super(message)
    this.name = 'LocalToolError'
  }
}
const within = (root: string, path: string) => {
  const part = relative(root, path)
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`))
}

/** 只为不存在的末端向上找真实父目录，不把解析失败当作可写。 */
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause
    const parent = dirname(path)
    if (parent === path) throw cause
    return resolve(await canonical(parent), relative(parent, path))
  }
}

export async function toolPath(environment: ToolEnvironment, value: string, write = false) {
  if (
    process.platform === 'win32' &&
    (/(^\\\\[?.]\\|(^|[\\/])(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))/i.test(value) ||
      value.replace(/^[a-z]:[\\/]/i, '').includes(':'))
  )
    throw new Error(
      '文件路径格式无效：请使用正常绝对路径或工作区相对路径，不能使用设备路径、保留文件名或备用数据流',
    )
  const target = await canonical(resolve(environment.workspace, value))
  if (write && environment.policy.fileAccess === 'read-only' && environment.approvedPath !== target)
    throw new LocalToolError('当前授权只读，不能写入文件', 'permission', true, target)
  if (
    write &&
    environment.policy.fileAccess === 'workspace-write' &&
    !within(environment.workspace, target) &&
    environment.approvedPath !== target
  )
    throw new LocalToolError(`文件写入超出已授权工作区：${target}`, 'permission', true, target)
  return target
}

async function sha256(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    signal?.throwIfAborted()
    hash.update(chunk)
  }
  signal?.throwIfAborted()
  return hash.digest('hex')
}

/** 游标以UTF-8字节为单位；页尾不切断多字节字符，二进制另交CLI处理。 */
export async function readToolFile(
  path: string,
  offset: number,
  length: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('指定路径不是普通文件')
    if (offset > info.size) throw new Error('读取游标已超过实际文件大小')
    const buffer = Buffer.alloc(Math.min(length + 4, info.size - offset))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    let end = Math.min(length, bytesRead)
    if (offset + end < info.size) while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--
    if (end === 0 && bytesRead > 0) {
      end = 1
      while (end < bytesRead && (buffer[end]! & 0xc0) === 0x80) end++
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end))
    let fingerprint: string | null = null
    if (offset === 0) {
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
        signal?.throwIfAborted()
        hash.update(chunk)
      }
      fingerprint = hash.digest('hex')
    }
    const after = await file.stat()
    signal?.throwIfAborted()
    if (
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      after.ctimeMs !== info.ctimeMs
    )
      throw new Error('文件在读取期间变化，请重新读取真实内容')
    return {
      path,
      size: info.size,
      offset,
      text,
      nextOffset: offset + end < info.size ? offset + end : null,
      sha256: fingerprint,
    }
  } finally {
    await file.close()
  }
}

async function skills(environment: ToolEnvironment, signal: AbortSignal) {
  const found: { name: string; path: string; source: string }[] = []
  const { skillRoots, bundledSkillRoot } = environment
  const roots = bundledSkillRoot ? [...skillRoots, bundledSkillRoot] : skillRoots
  for (const [index, root] of roots.entries()) {
    signal.throwIfAborted()
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') continue
      throw cause
    }
    for (const entry of entries) {
      signal.throwIfAborted()
      if (!entry.isDirectory()) continue
      // 自定义技能沿用原有发现规则，同名时不附加内置版本。
      if (index >= skillRoots.length && found.some(({ name }) => name === entry.name)) continue
      const path = join(root, entry.name, 'SKILL.md')
      try {
        if ((await stat(path)).isFile()) found.push({ name: entry.name, path, source: root })
      } catch (cause) {
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause
      }
    }
  }
  signal.throwIfAborted()
  return found.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source))
}

/** 在指定工作区复用 DSH 的授权和私有临时目录；调用方负责销毁。 */
export async function createCommandSandbox(
  workspaceRoot: string,
  mode: 'read-only' | 'workspace-write',
  sessionId?: string,
) {
  const [{ Context }, { LocalSandboxProvider }] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-sandbox-local'),
  ])
  const ctx = new Context()
  const policy = {
    mode,
    workspaceRoot,
    ...(sessionId === undefined
      ? {}
      : {
          sessionId: sessionId as NonNullable<
            Parameters<typeof ctx.sandbox.confine>[1]['sessionId']
          >,
        }),
  }
  ctx.provide('sandboxPolicy', { defaultMode: mode, resolve: () => policy })
  try {
    await ctx.plugin(LocalSandboxProvider, {})
  } catch (cause) {
    await ctx.fiber.dispose()
    throw cause
  }
  return {
    confine: (argv: string[]) => ctx.sandbox.confine(argv, policy),
    async temporaryDirectory() {
      // DSH 的 Windows 启动参数携带这次会话的私有目录和独立写入能力。
      const { argv } = ctx.sandbox.confine([], policy)
      const flags = argv.slice(0, argv.indexOf('--'))
      const path = flags[flags.indexOf('--temp') + 1]
      if (!flags.includes('--temp') || !flags.includes('--temp-write-sid') || !path)
        throw new Error('本次设备执行没有可复用的私有临时目录')
      const [directory, root] = await Promise.all([realpath(path), realpath(tmpdir())])
      if (!within(root, directory) || relative(root, directory) === '')
        throw new Error('DSH 临时目录没有位于系统临时目录的独立子目录中')
      return directory
    },
    dispose: () => ctx.fiber.dispose(),
  }
}

/** 只在runner动态加载原生模块，API与共享包不加载Windows依赖。 */
async function command(environment: ToolEnvironment, spec: LocalSpec, signal: AbortSignal) {
  if (spec.operation.type !== 'run_command') throw new Error('命令参数类型错误')
  if (process.platform !== 'win32')
    throw new Error('此平台尚无通过验收的完整进程范围适配，不降级执行')
  const native = await import('@deepseek-ai/dsh-win32-process')
  const api = native.loadWin32ProcessBindings()
  native.probeCurrentTokenJobSupport(api)
  const cwd = await toolPath(environment, spec.operation.cwd ?? '.')
  if (!(await stat(cwd)).isDirectory()) throw new Error('命令工作目录不是目录')
  const fullAccess =
    environment.policy.fileAccess === 'full-access' ||
    spec.approval?.scope === 'command:full-access'
  if (!fullAccess && !within(environment.workspace, cwd)) {
    // 免审批模式下不能扩大范围。命令尚未启动，允许模型修正参数后在原授权内继续。
    if (environment.policy.approval === 'never')
      throw new Error('工作目录超出已授权工作区。命令未启动，请省略cwd或选择工作区内的子目录。')
    throw new LocalToolError(
      '命令工作目录超出指定工作区，不能通过cwd扩大授权',
      'permission',
      true,
      'command:full-access',
    )
  }
  const shared =
    !fullAccess && environment.policy.fileAccess === 'workspace-write'
      ? environment.commandSandbox
      : undefined
  let sandbox: Awaited<ReturnType<typeof createCommandSandbox>> | undefined
  let job: ReturnType<typeof native.spawnCurrentTokenJobProcess> | undefined
  let processClosed = false
  let ended = false
  try {
    if (!fullAccess)
      sandbox = await (shared?.() ??
        createCommandSandbox(
          environment.workspace,
          environment.policy.fileAccess === 'read-only' ? 'read-only' : 'workspace-write',
        ))
    const shell = join(
      process.env['SystemRoot'] ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    )
    // PowerShell 重定向到文件时默认使用系统代码页，统一为日志读取约定的 UTF-8。
    const script = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '$OutputEncoding = [Console]::OutputEncoding',
      spec.operation.command,
    ].join('\n')
    const argv = [
      shell,
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      // 原生启动参数使用 Unicode；避免编码命令把进度流序列化为 CLIXML 混进 stderr。
      '-Command',
      script,
    ]
    const confined = fullAccess ? { argv, enforcement: 'unrestricted' } : sandbox!.confine(argv)
    // 与文件工具使用同一工作区、模式。DSH私有临时目录仅供运行时，文件工具不额外放开整个系统temp。
    await mkdir(environment.stateDirectory, { recursive: true })
    const descriptors: number[] = []
    const allowed =
      /^(systemroot|windir|path|pathext|comspec|userprofile|appdata|localappdata|temp|tmp|programfiles|programfiles\(x86\)|programdata|number_of_processors|processor_architecture|os)$/i
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) => allowed.test(key) && value !== undefined,
      ),
    ) as Record<string, string>
    // Python 重定向输出在中文 Windows 默认使用 GBK，与命令日志 UTF-8 契约统一。
    env['PYTHONIOENCODING'] = 'utf-8'
    try {
      const input = openSync(join(environment.stateDirectory, 'stdin'), 'w+')
      descriptors.push(input)
      const output = openSync(join(environment.stateDirectory, 'stdout'), 'w')
      descriptors.push(output)
      const errors = openSync(join(environment.stateDirectory, 'stderr'), 'w')
      descriptors.push(errors)
      signal.throwIfAborted()
      job = native.spawnCurrentTokenJobProcess(api, {
        applicationName: confined.argv[0]!,
        command: confined.argv[0]!,
        args: confined.argv.slice(1),
        cwd,
        env,
        stdio: { stdin: input, stdout: output, stderr: errors },
      })
    } finally {
      let failure: unknown
      for (const fd of descriptors)
        try {
          closeSync(fd)
        } catch (cause) {
          failure ??= cause
        }
      if (failure) throw failure
    }
    const owned = job
    let termination: unknown
    const stop = () => {
      try {
        native.terminateJob(api, owned.job, 1)
      } catch (cause) {
        termination = cause
      }
    }
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    const deadline =
      spec.operation.timeoutMs === undefined ? null : Date.now() + spec.operation.timeoutMs
    let timedOut = false
    try {
      while (!native.isJobEmpty(api, owned.job)) {
        if (termination) throw termination
        if (deadline !== null && Date.now() >= deadline && !timedOut) {
          timedOut = true
          stop()
        }
        await delay(50)
      }
      ended = true
      const exitCode = native.pollProcessExit(api, owned.process)
      if (exitCode === undefined) throw new Error('Job已结束但根进程退出事实不可读')
      native.closeHandleChecked(api, owned.process, '命令进程')
      processClosed = true
      if (timedOut)
        throw new Error(`命令达到用户指定时限${spec.operation.timeoutMs}ms，已确认整个Job结束`)
      signal.throwIfAborted()
      return {
        exitCode,
        enforcement: confined.enforcement,
        logStreams: ['stdout', 'stderr'],
        ...(shared ? { temporaryDirectoryScope: 'run' as const } : {}),
      }
    } finally {
      signal.removeEventListener('abort', stop)
    }
  } finally {
    let cleanupError: unknown
    if (job) {
      try {
        if (!ended) {
          native.terminateJob(api, job.job, 1)
          const deadline = Date.now() + 10_000
          while (!native.isJobEmpty(api, job.job) && Date.now() < deadline) await delay(50)
          ended = native.isJobEmpty(api, job.job)
          if (!ended) throw new Error('终止后仍不能确认整个Job为空')
        }
      } catch (cause) {
        cleanupError = cause
      }
      try {
        native.closeHandleChecked(api, job.job, '命令Job')
      } catch (cause) {
        cleanupError ??= cause
      }
      if (!processClosed)
        try {
          native.closeHandleChecked(api, job.process, '命令进程清理')
        } catch (cause) {
          cleanupError ??= cause
        }
    }
    try {
      if (!shared) await sandbox?.dispose()
    } catch (cause) {
      cleanupError ??= cause
    }
    if (cleanupError)
      throw new LocalToolError(
        `命令清理异常：${errorText(cleanupError)}；执行范围结束${ended ? '已确认' : '未确认'}`,
        'uncertain',
        ended,
      )
  }
}

export async function executeLocalTool(
  environment: ToolEnvironment,
  spec: LocalSpec,
  signal: AbortSignal,
) {
  if (JSON.stringify(environment.policy) !== JSON.stringify(spec.policy))
    throw new LocalToolError('设备本机授权与固定步骤授权不一致，拒绝执行', 'permission')
  signal.throwIfAborted()
  const operation = spec.operation
  if (operation.type === 'import_artifact' && operation.temporary && spec.approval)
    throw new Error('临时原件不能附加文件写入授权')
  // 一次范围来自该固定执行的网页批准，基础策略仍须完全一致。
  if (spec.approval && (operation.type === 'write_file' || operation.type === 'import_artifact')) {
    const path = await toolPath(environment, operation.path)
    if (path !== spec.approval.scope)
      throw new LocalToolError('实际目标路径与本次批准范围不同，请重新核对', 'permission')
    environment = { ...environment, approvedPath: path }
  }
  if (operation.type === 'run_command' && environment.policy.approval === 'ask' && !spec.approval)
    throw new LocalToolError(
      '此命令等待本次批准',
      'permission',
      true,
      `command:${environment.policy.fileAccess}`,
    )
  switch (operation.type) {
    case 'open_review_file': {
      const path = await toolPath(environment, operation.path)
      const workspace = await realpath(environment.workspace)
      if (!within(workspace, path) || extname(path).toLowerCase() !== '.pdf')
        throw new Error('只能打开原工作区内的 PDF')
      const source = await open(path, 'r')
      try {
        const before = await source.stat()
        if (!before.isFile() || before.size !== operation.size)
          throw new Error('本机 PDF 已变化，请重新生成待审核版本')
        const header = Buffer.alloc(5)
        await source.read(header, 0, header.length, 0)
        if (header.toString('ascii') !== '%PDF-') throw new Error('原件不是有效的 PDF')
        const hash = createHash('sha256')
        for await (const chunk of source.createReadStream({ start: 0, autoClose: false, signal })) {
          hash.update(chunk)
        }
        const after = await stat(path)
        if (
          hash.digest('hex') !== operation.sha256 ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs
        )
          throw new Error('本机 PDF 已变化，请重新生成待审核版本')
        signal.throwIfAborted()
        await promisify(execFile)(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:TM_REVIEW_PATH",
          ],
          { env: { ...process.env, TM_REVIEW_PATH: path }, windowsHide: true, signal },
        )
        return { type: operation.type, value: { opened: true } }
      } finally {
        await source.close()
      }
    }
    case 'run_command':
      return { type: operation.type, value: await command(environment, spec, signal) }
    case 'read_file':
      return {
        type: operation.type,
        value: await readToolFile(
          await toolPath(environment, operation.path),
          operation.offset,
          operation.length,
          signal,
        ),
      }
    case 'list_files': {
      const path = await toolPath(environment, operation.path)
      // opendir避免把大目录一次全部读入内存；按目录顺序分页，不隐瞒后续条目。
      const { opendir } = await import('node:fs/promises')
      const entries = []
      let index = 0
      let more = false
      for await (const entry of await opendir(path)) {
        signal.throwIfAborted()
        if (index++ < operation.offset) continue
        if (entries.length >= 100) {
          more = true
          break
        }
        entries.push({
          name: entry.name,
          directory: entry.isDirectory(),
          symbolicLink: entry.isSymbolicLink(),
        })
      }
      signal.throwIfAborted()
      return {
        type: operation.type,
        value: { path, entries, nextOffset: more ? operation.offset + entries.length : null },
      }
    }
    case 'write_file': {
      const path = await toolPath(environment, operation.path, true)
      let exists = false
      try {
        const info = await stat(path)
        exists = true
        if (!info.isFile() || info.nlink !== 1)
          throw new LocalToolError('不能写入非普通文件或硬链接文件', 'permission')
        if (!operation.expectedSha256 || (await sha256(path, signal)) !== operation.expectedSha256)
          throw new Error('文件已存在或内容已变化；先读取真实指纹再修改')
      } catch (cause) {
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause
        if (operation.expectedSha256 !== null) throw new Error('原文件已不存在，不能按旧指纹覆盖')
      }
      signal.throwIfAborted()
      await mkdir(dirname(path), { recursive: true })
      signal.throwIfAborted()
      const file = await open(path, exists ? 'r+' : 'wx+')
      let modified = !exists
      try {
        // 打开后再次核验真实文件，避免读取到写入之间的替换。
        const info = await file.stat()
        if (info.nlink !== 1) throw new LocalToolError('写入目标变成硬链接，已拒绝', 'permission')
        const hash = createHash('sha256')
        for await (const chunk of file.createReadStream({ autoClose: false, start: 0 })) {
          signal.throwIfAborted()
          hash.update(chunk)
        }
        if (exists && hash.digest('hex') !== operation.expectedSha256)
          throw new Error('写入前文件已变化')
        const bytes = Buffer.from(operation.content, 'utf8')
        let written = 0
        while (written < bytes.length) {
          signal.throwIfAborted()
          const part = await file.write(
            bytes,
            written,
            bytes.length - written,
            (operation.append ? info.size : 0) + written,
          )
          if (!part.bytesWritten) throw new Error('写入没有进展')
          written += part.bytesWritten
          modified = true
        }
        signal.throwIfAborted()
        if (!operation.append) await file.truncate(Buffer.byteLength(operation.content))
        modified = true
        await file.sync()
        return {
          type: operation.type,
          value: { path, size: (await stat(path)).size, sha256: await sha256(path, signal) },
        }
      } catch (cause) {
        if (modified)
          throw new LocalToolError(
            `文件写入未完整确认，可能已有部分内容变化：${errorText(cause)}`,
            'uncertain',
          )
        throw cause
      } finally {
        try {
          await file.close()
        } catch (cause) {
          throw new LocalToolError(`文件关闭失败，实际变化须核对：${errorText(cause)}`, 'uncertain')
        }
      }
    }
    case 'list_skills': {
      const found = await skills(environment, signal)
      return {
        type: operation.type,
        value: {
          skills: found
            .slice(operation.offset, operation.offset + 40)
            .map(({ path: _path, ...skill }) => skill),
          nextOffset: found.length > operation.offset + 40 ? operation.offset + 40 : null,
        },
      }
    }
    case 'read_skill': {
      const found = (await skills(environment, signal)).filter(
        (skill) => skill.name === operation.name,
      )
      if (found.length !== 1) throw new Error(`技能名称不存在或有多个来源：${operation.name}`)
      return {
        type: operation.type,
        value: {
          ...(await readToolFile(found[0]!.path, operation.offset, 12_000, signal)),
          source: found[0]!.source,
        },
      }
    }
    case 'import_artifact': {
      let path: string
      if (operation.temporary) {
        if (environment.policy.fileAccess !== 'workspace-write' || !environment.commandSandbox)
          throw new Error('当前设备没有支持暂存原件的工作区权限，请重新核对执行环境')
        if (operation.expectedSha256 !== null || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(operation.path))
          throw new Error('临时原件须使用单独文件名且 expectedSha256 为 null')
        const sandbox = await environment.commandSandbox()
        const root = await sandbox.temporaryDirectory()
        const directory = await mkdtemp(join(root, 'input-'))
        path = await toolPath(environment, join(directory, operation.path))
        if (!within(directory, path)) throw new Error('临时原件路径超出暂存目录')
      } else path = await toolPath(environment, operation.path, true)
      let inspectPdfCommand: string | undefined
      if (
        operation.temporary &&
        extname(path).toLowerCase() === '.pdf' &&
        environment.bundledSkillRoot &&
        !environment.skillRoots.some((root) =>
          existsSync(join(root, 'markdown-to-pdf', 'SKILL.md')),
        )
      ) {
        const inspector = join(environment.bundledSkillRoot, 'markdown-to-pdf', 'inspect.ps1')
        // PowerShell 把弯引号也识别为字符串边界。
        const quote = (value: string) => `'${value.replace(/['‘’]/g, '$&$&')}'`
        if (existsSync(inspector))
          inspectPdfCommand = `$ErrorActionPreference = 'Stop'; & ${quote(inspector)} -Pdf ${quote(path)}; exit $LASTEXITCODE`
      }
      const checkDestination = async () => {
        try {
          const info = await stat(path)
          if (!info.isFile() || info.nlink !== 1)
            throw new LocalToolError('原件目标不是独立普通文件', 'permission')
          if (
            operation.expectedSha256 === null ||
            (await sha256(path, signal)) !== operation.expectedSha256
          )
            throw new Error('原件目标已存在或变化，先读取真实指纹再覆盖')
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
          if (operation.expectedSha256 !== null)
            throw new Error('原件目标已不存在，不能按旧指纹覆盖')
        }
      }
      await checkDestination()
      if (!environment.receiveArtifact) throw new Error('本步骤缺少受鉴权的原件传输能力')
      await mkdir(dirname(path), { recursive: true })
      const temporary = `${path}.${randomUUID()}.partial`
      const source = await environment.receiveArtifact(signal)
      const reader = source.stream.getReader()
      let file
      let owned = false
      let published = false
      try {
        file = await open(temporary, 'wx', 0o600)
        owned = true
        const hash = createHash('sha256')
        let size = 0
        while (true) {
          signal.throwIfAborted()
          const part = await reader.read()
          if (part.done) break
          size += part.value.length
          if (size > source.size) throw new Error('原件传输超过声明大小')
          hash.update(part.value)
          await file.writeFile(part.value)
        }
        const digest = hash.digest('hex')
        if (size !== source.size || digest !== source.sha256)
          throw new LocalToolError('原件大小或SHA核验失败，未写入目标文件', 'uncertain')
        await file.sync()
        await file.close()
        file = undefined
        signal.throwIfAborted()
        await checkDestination()
        signal.throwIfAborted()
        if (operation.expectedSha256 === null) await link(temporary, path)
        else await rename(temporary, path)
        published = true
        return {
          type: operation.type,
          value: {
            artifactId: operation.artifactId,
            path,
            size,
            sha256: digest,
            ...(operation.temporary ? { temporaryDirectoryScope: 'run' } : {}),
            ...(inspectPdfCommand ? { inspectPdfCommand } : {}),
          },
        }
      } finally {
        try {
          try {
            await reader.cancel()
          } finally {
            try {
              await file?.close()
            } finally {
              if (owned) await rm(temporary, { force: true })
            }
          }
        } catch (cause) {
          if (published)
            throw new LocalToolError(
              `原件已保存但传输清理失败，须核对实际文件：${errorText(cause)}`,
              'uncertain',
            )
          throw cause
        }
      }
    }
    case 'read_image':
    case 'publish_file': {
      const path = await toolPath(environment, operation.path)
      const source = await open(path, 'r')
      const temporary = join(environment.stateDirectory, 'artifact.partial')
      try {
        const before = await source.stat()
        if (!before.isFile()) throw new Error('交付路径不是普通文件')
        await mkdir(environment.stateDirectory, { recursive: true })
        const target = await open(temporary, 'wx', 0o600)
        let size = 0
        const hash = createHash('sha256')
        try {
          const buffer = Buffer.alloc(65_536)
          while (true) {
            signal.throwIfAborted()
            const { bytesRead } = await source.read(buffer, 0, buffer.length, size)
            if (!bytesRead) break
            hash.update(buffer.subarray(0, bytesRead))
            await target.writeFile(buffer.subarray(0, bytesRead))
            size += bytesRead
          }
          await target.sync()
        } finally {
          await target.close()
        }
        const after = await source.stat()
        if (
          size !== before.size ||
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs
        )
          throw new Error('文件在交付核验期间变化，请核对内容后重新交付')
        signal.throwIfAborted()
        let image: { width: number; height: number; contentType: string } | undefined
        if (operation.type === 'read_image') {
          const { inspectImage } = await import('../lib/images.js')
          // 按字节解码快照，避免 Sharp 持有 Windows 文件句柄阻止原子重命名。
          image = await inspectImage(await readFile(temporary, { signal }))
          signal.throwIfAborted()
        }
        await rename(temporary, join(environment.stateDirectory, 'artifact'))
        return {
          type: operation.type,
          value: {
            name:
              operation.type === 'publish_file'
                ? (operation.name ?? basename(path))
                : basename(path),
            size,
            sha256: hash.digest('hex'),
            contentType:
              operation.type === 'publish_file' ? operation.contentType : image!.contentType,
            ...(image ? { path, width: image.width, height: image.height } : {}),
          },
        }
      } finally {
        await source.close()
        await rm(temporary, { force: true })
      }
    }
  }
}

export { errorText as describeToolError }
