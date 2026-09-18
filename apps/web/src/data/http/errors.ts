import { apiErrorSchema, type ApiErrorCode } from '@tm/shared/contracts'
import type { MinimalResponse } from '../types.js'

/**
 * 响应处理 —— 运行时校验的落点。
 *
 * 依据 `docs/drafts/客户端主干与鉴权设计.md` §10.2 第 2 层：
 * **客户端响应体校验失败 → 明确报错并写明「客户端可能版本过旧」，不硬读。**
 *
 * 旧项目的反面：`ai_service.py` 读已删除的 `tasks.priority` 列，
 * 前后端版本不一致时没有任何检查，一调即崩。这里把它变成有名字的错误。
 */

/**
 * 校验器的最小接口 —— 只要「能安全解析」这一个能力。
 *
 * 为什么不用 `ZodType<T>`：那要求把 zod 的完整类型带进所有数据层签名，
 * 而这些函数同时服务假数据源。用最小结构类型，两个实现都能满足，
 * 且**不影响校验强度**（下面用的就是 zod 自己的 `safeParse`）。
 */
export interface ResponseSchema<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: { issues: ResponseIssue[] } }
}

interface ResponseIssue {
  path: readonly (string | number | symbol)[]
  message: string
}

/** 服务端给出的结构化错误 */
export class ApiRequestError extends Error {
  readonly status: number
  readonly code: ApiErrorCode | 'transport_error'
  readonly details: unknown

  constructor(
    message: string,
    options: { status: number; code: ApiErrorCode | 'transport_error'; details?: unknown },
  ) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = options.status
    this.code = options.code
    this.details = options.details
  }

  /** 需要用户重新登录（会话无效或过期） */
  get isUnauthorized(): boolean {
    return this.status === 401
  }
}

/**
 * 响应体与契约不符。
 *
 * **单独一个类型**而不是普通的 `ApiRequestError`：它意味着「我的代码和服务的版本
 * 对不上」，处理方式完全不同（应提示升级/刷新，而不是重试）。
 */
export class ContractViolationError extends Error {
  readonly issues: string[]

  constructor(message: string, issues: string[]) {
    super(message)
    this.name = 'ContractViolationError'
    this.issues = issues
  }
}

/**
 * 只声明我们真正用到的那几个成员。
 *
 * 为什么不直接 `import type { ClientResponse } from 'hono/client'`：
 * 那会把 hono 的完整客户端类型拉进签名，而这些函数同时要服务 mock 实现。
 * 用最小结构类型，两边都能满足，也不影响 web bundle。
 */
export type { MinimalResponse }

/** 从响应里尽力取出错误信息（可能是统一错误形状，也可能是 HTML 或空） */
async function readError(response: MinimalResponse): Promise<ApiRequestError> {
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    // 非 JSON 响应（网关的 HTML 错误页等）。**不假装知道原因**，如实报状态码。
    return new ApiRequestError(`服务端返回 ${response.status}，且响应体不是 JSON`, {
      status: response.status,
      code: 'transport_error',
    })
  }

  const parsed = apiErrorSchema.safeParse(raw)
  if (!parsed.success) {
    return new ApiRequestError(`服务端返回 ${response.status}，响应体不符合统一错误形状`, {
      status: response.status,
      code: 'transport_error',
      details: raw,
    })
  }
  return new ApiRequestError(parsed.data.error.message, {
    status: response.status,
    code: parsed.data.error.code,
    details: parsed.data.error.details,
  })
}

/**
 * 解一个响应：
 *   - 非 2xx → 抛 `ApiRequestError`（带服务端的 code）
 *   - 2xx 但形状不符 → 抛 `ContractViolationError`（不硬读）
 */
export async function decodeResponse<T>(
  response: MinimalResponse,
  schema: ResponseSchema<T>,
): Promise<T> {
  if (!response.ok) throw await readError(response)

  let raw: unknown
  try {
    raw = await response.json()
  } catch (cause) {
    throw new ContractViolationError(
      `服务端返回 ${response.status}，但响应体不是合法 JSON：${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      [],
    )
  }

  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(根)'}: ${issue.message}`,
    )
    throw new ContractViolationError(
      '响应内容与客户端约定的结构不一致，客户端可能版本过旧。请刷新页面；若刷新后仍如此，说明前后端版本不匹配。',
      issues,
    )
  }
  return parsed.data
}

/** 2xx 且无响应体（如 DELETE）时的处理 */
export async function expectNoContent(response: MinimalResponse): Promise<void> {
  if (!response.ok) throw await readError(response)
}
