import { z } from 'zod'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { promisify } from 'node:util'
import { Agent, ProxyAgent, type Dispatcher } from 'undici'
import type { agentDeliveryInputSchema } from '@tm/shared/contracts'

/** 仅连接中断和明确的临时 HTTP 错误可等待重连；不在请求内部重发。 */
export class RunnerRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'RunnerRequestError'
  }
}

const isLoopback = (hostname: string) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname)

/** 不跟随重定向，不把设备凭据发给另一个源。 */
export function runnerServiceUrl(value: string) {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('共享服务地址须为不带凭据、路径或参数的源地址')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname)))
    throw new Error('远程共享服务必须使用 HTTPS；只有回环开发地址允许 HTTP')
  return url.origin
}

async function windowsServiceDispatcher(origin: string): Promise<Dispatcher> {
  const encoded = Buffer.from(origin).toString('base64')
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$target = [uri][Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
    '$proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy($target)',
    'if ($proxy -eq $target) { [Console]::Write("DIRECT") } else { [Console]::Write($proxy.AbsoluteUri) }',
  ].join('; ')
  let selection: string
  try {
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 5_000 },
    )
    selection = stdout.trim()
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException & { killed?: boolean }
    const detail = error.killed ? '查询超时' : `退出状态 ${error.code ?? '未知'}`
    throw new RunnerRequestError(`读取 Windows 系统代理失败：${detail}`, true)
  }
  if (selection === 'DIRECT') return new Agent()
  const proxy = URL.parse(selection)
  if (
    !proxy ||
    !['http:', 'https:'].includes(proxy.protocol) ||
    proxy.username ||
    proxy.password ||
    proxy.pathname !== '/' ||
    proxy.search ||
    proxy.hash
  )
    throw new RunnerRequestError('Windows 返回了执行器不支持的系统代理地址', false)
  return new ProxyAgent({ uri: proxy.origin })
}

export class RunnerClient {
  private readonly origin: string
  private dispatcher: Promise<Dispatcher> | undefined

  constructor(
    origin: string,
    private readonly token: string,
  ) {
    this.origin = runnerServiceUrl(origin)
  }

  async close() {
    const dispatcher = await this.dispatcher?.catch(() => undefined)
    await dispatcher?.destroy()
  }

  private connection() {
    if (this.dispatcher) return this.dispatcher
    if (isLoopback(new URL(this.origin).hostname))
      return (this.dispatcher = Promise.resolve(new Agent()))
    if (process.platform === 'win32')
      return (this.dispatcher = windowsServiceDispatcher(this.origin).catch((cause: unknown) => {
        this.dispatcher = undefined
        throw cause
      }))
    return undefined
  }

  private async fetch(path: string, init: RequestInit) {
    const dispatcher = await this.connection()
    return fetch(`${this.origin}/api/v1${path}`, {
      ...init,
      // Node 内置 Fetch 接受外部 Undici 调度器，两套声明的 compose 签名不同。
      ...(dispatcher
        ? { dispatcher: dispatcher as unknown as NonNullable<RequestInit['dispatcher']> }
        : {}),
      redirect: 'manual',
      headers: { ...init.headers, Authorization: `Bearer ${this.token}` },
    })
  }

  async request<T>(
    method: 'GET' | 'POST',
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.send(method, path, schema, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
  }

  async uploadArtifact(
    id: string,
    input: z.infer<typeof agentDeliveryInputSchema>,
    path: string,
    signal?: AbortSignal,
  ) {
    await this.connection()
    signal?.throwIfAborted()
    const body = createReadStream(path)
    const acknowledgement = new AbortController()
    let waitForAcknowledgement: ReturnType<typeof setTimeout> | undefined
    body.once('end', () => {
      // 大文件传输不受总时限约束，仅在本机送完数据后给确认响应设置重连时间。
      waitForAcknowledgement = setTimeout(() => acknowledgement.abort(), 15_000)
      waitForAcknowledgement.unref()
    })
    try {
      return await this.send(
        'POST',
        `/agent/runner/executions/${id}/artifact`,
        z.object({ received: z.literal(true) }),
        {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(input.size),
            'X-TM-Artifact': Buffer.from(JSON.stringify(input)).toString('base64'),
          },
          body: body as unknown as NonNullable<RequestInit['body']>,
          signal: signal
            ? AbortSignal.any([signal, acknowledgement.signal])
            : acknowledgement.signal,
          duplex: 'half',
        } as RequestInit,
      )
    } catch (cause) {
      if (acknowledgement.signal.aborted && !signal?.aborted)
        throw new RunnerRequestError('已发送文件数据，等待服务端确认超时，可重送同一快照', true)
      throw cause
    } finally {
      clearTimeout(waitForAcknowledgement)
      body.destroy()
    }
  }

  async downloadArtifact(id: string, attemptId: string, signal: AbortSignal) {
    if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(attemptId).success)
      throw new Error('原件步骤标识无效')
    let response: Response
    try {
      response = await this.fetch(`/agent/runner/executions/${id}/input?attemptId=${attemptId}`, {
        signal,
      })
    } catch (cause) {
      if (cause instanceof RunnerRequestError) throw cause
      throw new RunnerRequestError(
        `原件传输未完成：${this.diagnostic(cause instanceof Error ? cause.message : String(cause))}`,
        true,
      )
    }
    if (!response.ok)
      throw new RunnerRequestError(
        `原件读取HTTP${response.status}：${this.diagnostic(await response.text())}`,
        response.status === 408 || response.status === 429 || response.status >= 500,
      )
    try {
      const metadata = z
        .object({
          size: z.number().int().nonnegative().safe(),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .parse(
          JSON.parse(
            Buffer.from(response.headers.get('X-TM-Input') ?? '', 'base64').toString('utf8'),
          ),
        )
      if (!response.body) throw new Error('原件响应缺少文件流')
      return { ...metadata, stream: response.body }
    } catch (cause) {
      await response.body?.cancel()
      throw cause
    }
  }

  private diagnostic(value: string) {
    return this.token ? value.split(this.token).join('[凭据已隐藏]') : value
  }

  private async send<T>(
    method: 'GET' | 'POST',
    path: string,
    schema: z.ZodType<T>,
    init: RequestInit,
  ): Promise<T> {
    if (
      !/^\/agent\/(?:devices(?:\/[0-9a-f-]{36}\/revoke)?|runner\/(?:identity|heartbeat|claim|active|executions\/[0-9a-f-]{36}\/(?:renew|checkpoint|output|result|artifact)))$/.test(
        path,
      )
    )
      throw new Error('runner 客户端拒绝非协议路径')
    const diagnostic = (value: string) => this.diagnostic(value)
    let response: Response
    let text: string
    try {
      response = await this.fetch(path, { ...init, method })
      text = await response.text()
    } catch (cause) {
      if (cause instanceof RunnerRequestError) throw cause
      const message =
        cause instanceof Error
          ? [cause.message, cause.cause instanceof Error ? cause.cause.message : null]
              .filter(Boolean)
              .join('；')
          : String(cause)
      throw new RunnerRequestError(`共享服务连接未完成：${diagnostic(message)}`, true)
    }
    if (!response.ok) {
      throw new RunnerRequestError(
        `共享服务 HTTP${response.status}，原始响应：${diagnostic(JSON.stringify(text))}`,
        response.status === 408 || response.status === 429 || response.status >= 500,
      )
    }
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw new RunnerRequestError(
        `共享服务响应不是 JSON，原始响应：${diagnostic(JSON.stringify(text))}`,
        false,
      )
    }
    const parsed = schema.safeParse(value)
    if (!parsed.success)
      throw new RunnerRequestError(
        `共享服务响应不符合协议：${parsed.error.message}；原始响应：${diagnostic(JSON.stringify(text))}`,
        false,
      )
    return parsed.data
  }
}
