import { z } from 'zod'
import { createReadStream } from 'node:fs'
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

/** 不跟随重定向，不把设备凭据发给另一个源。 */
export function runnerServiceUrl(value: string) {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('共享服务地址须为不带凭据、路径或参数的源地址')
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw new Error('远程共享服务必须使用 HTTPS；只有回环开发地址允许 HTTP')
  return url.origin
}

export class RunnerClient {
  private readonly origin: string
  constructor(
    origin: string,
    private readonly token: string,
  ) {
    this.origin = runnerServiceUrl(origin)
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
    const body = createReadStream(path)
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
          ...(signal ? { signal } : {}),
          duplex: 'half',
        } as RequestInit,
      )
    } finally {
      body.destroy()
    }
  }

  async downloadArtifact(id: string, attemptId: string, signal: AbortSignal) {
    if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(attemptId).success)
      throw new Error('原件步骤标识无效')
    let response: Response
    try {
      response = await fetch(
        `${this.origin}/api/v1/agent/runner/executions/${id}/input?attemptId=${attemptId}`,
        {
          redirect: 'manual',
          headers: { Authorization: `Bearer ${this.token}` },
          signal,
        },
      )
    } catch (cause) {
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
      !/^\/agent\/(?:devices|runner\/(?:identity|heartbeat|claim|active|executions\/[0-9a-f-]{36}\/(?:renew|checkpoint|output|result|artifact)))$/.test(
        path,
      )
    )
      throw new Error('runner 客户端拒绝非协议路径')
    const diagnostic = (value: string) =>
      this.token ? value.split(this.token).join('[凭据已隐藏]') : value
    let response: Response
    let text: string
    try {
      response = await fetch(`${this.origin}/api/v1${path}`, {
        ...init,
        method,
        redirect: 'manual',
        headers: {
          ...init.headers,
          Authorization: `Bearer ${this.token}`,
        },
      })
      text = await response.text()
    } catch (cause) {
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
