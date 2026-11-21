import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

/** 仅调用系统安全存储转换凭据；秘密经 stdin 传递，不进入命令行。 */
export async function protectRunnerCredential(value: string, operation: 'protect' | 'unprotect') {
  if (process.platform !== 'win32')
    throw new Error('此系统的 runner 安全凭据存储适配尚不可用；拒绝明文保存')
  const command =
    operation === 'protect'
      ? '$value = [Console]::In.ReadToEnd(); $secure = ConvertTo-SecureString -String $value -AsPlainText -Force; ConvertFrom-SecureString -SecureString $secure'
      : '$value = [Console]::In.ReadToEnd(); $secure = ConvertTo-SecureString -String $value; $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }'
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      [
        'systemroot',
        'windir',
        'path',
        'appdata',
        'localappdata',
        'temp',
        'tmp',
        'userprofile',
      ].includes(key.toLowerCase()),
    ),
  )
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; ${command}`,
      ],
      {
        windowsHide: true,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    let output = ''
    let error = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      error += chunk
    })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`Windows 凭据保护失败，退出码${code}：${error.trim()}`))
      else if (!output.trim()) reject(new Error('Windows 凭据保护返回空内容'))
      else resolve(output.trim())
    })
    child.stdin.end(value)
  })
}

/** 原子替换本应用拥有的配置／检查点，不能用它写用户工作区。 */
export async function saveRunnerState(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  })
  await rename(temporary, path)
}

export async function readRunnerState(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw cause
  }
}

/** 同一设备绑定只允许一个本机进程；配置副本或不同路径不能绕过锁。 */
export async function acquireRunnerLock(binding: string): Promise<{
  processId: number
  lost: AbortSignal
  release: () => Promise<void>
}> {
  if (process.platform !== 'win32') throw new Error('此系统的 runner 进程锁适配尚不可用')
  const name = `Local\\TimeManagerRunner-${createHash('sha256').update(binding).digest('hex')}`
  // 内核互斥量随进程结束释放，避免遗留 PID 文件及清理锁文件的竞态。
  const command = `$mutex = [Threading.Mutex]::new($false, '${name}'); $owned = $false; try { try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }; if (!$owned) { exit 3 }; [Console]::WriteLine('acquired'); [Console]::Out.Flush(); [Console]::In.ReadToEnd() | Out-Null } finally { if ($owned) { $mutex.ReleaseMutex() }; $mutex.Dispose() }`
  const child = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          ['systemroot', 'windir', 'path', 'temp', 'tmp'].includes(key.toLowerCase()),
        ),
      ),
    },
  )
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })
  const closed = new Promise<number | null>((done, fail) => {
    child.once('error', fail)
    child.once('close', done)
  })
  const lost = new AbortController()
  child.stdin.on('error', (cause) => lost.abort(cause))
  let releasing = false
  const failure = (code: number | null) =>
    new Error(
      code === 3
        ? '此绑定已有 runner 进程，拒绝重复启动'
        : `runner 互斥量失效，退出码${code}：${stderr.trim()}`,
    )
  void closed.then(
    (code) => {
      if (!releasing) lost.abort(failure(code))
    },
    (cause: unknown) => lost.abort(cause),
  )
  await new Promise<void>((done, fail) => {
    let output = ''
    const received = (chunk: string) => {
      output += chunk
      if (!output.includes('\n')) return
      child.stdout.off('data', received)
      if (output.trim() === 'acquired') done()
      else {
        child.kill()
        fail(new Error('runner 互斥量握手异常'))
      }
    }
    child.stdout.setEncoding('utf8').on('data', received)
    void closed.then((code) => fail(failure(code)), fail)
  })
  return {
    processId: child.pid!,
    lost: lost.signal,
    async release() {
      releasing = true
      child.stdin.end()
      const code = await closed
      if (code !== 0) throw failure(code)
    },
  }
}
