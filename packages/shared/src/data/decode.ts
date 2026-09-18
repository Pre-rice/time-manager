import { apiErrorSchema, type ApiErrorCode } from '../contracts/index.js'

/**
 * 响应解码 —— **运行时校验的落点**，三端共用这一份。
 *
 * 依据 `docs/drafts/客户端主干与鉴权设计.md` §10.2 第 2 层：
 * **客户端响应体校验失败 → 明确报错并写明「客户端可能版本过旧」，不硬读。**
 *
 * 旧项目的反面：后端 `ai_service.py` 读已被删掉的 `tasks.priority` 列，
 * 前后端版本不一致时没有任何检查，一调即崩。这里把它变成有名字的错误。
 *
 * ## 合并前这里有两份几乎逐行相同的实现
 *
 * | | web（`data/http/errors.ts`） | mobile（`data/api-client.ts`） |
 * |---|---|---|
 * | 错误类 | `ApiRequestError`（有 `isUnauthorized`） | `ApiCallError`（有 `retriable`） |
 * | 契约不符 | `ContractViolationError`（**单独一类**） | 也抛 `ApiCallError`（`code: null`） |
 * | 网络层失败 | 归进 `ApiRequestError` | `status: null` |
 *
 * 两边各自造了一个名字不同的错误类，**界面因此无法共用「失败了怎么办」的
 * 判断逻辑**（401 要跳登录、契约不符要提示升级、网络失败可重试 —— 三种处置
 * 完全不同）。这里收敛成**一个类 + 三个判别属性**，两端都改用同一个。
 *
 * ## 本文件里没有平台 API
 *
 * 只有 `fetch` 响应对象的最小结构类型与 zod。`packages/shared` 会被 web 与
 * mobile 同时打进 bundle。
 */

/**
 * 校验器的最小接口 —— 只要「能安全解析」这一个能力。
 *
 * 为什么不直接标 `ZodType<T>`：那会把 zod 的完整类型带进所有数据层签名，
 * 而这些函数同时要服务假数据源（它不经过 HTTP、也不经过 zod）。
 * 结构类型让两者都能传进来，且**不影响校验强度**（下面用的就是 zod 自己的 `safeParse`）。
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

/**
 * 一次 HTTP 响应里我们**真正用到**的那几个成员。
 *
 * 为什么不写 `Response`：
 *   - Hono RPC 的 `$get()` 返回 `ClientResponse`；
 *   - **React Native 的 `Response` 与 lib.dom 的 `Response` 不是同一个类型**
 *     （RN 的 `FormData` 没有 `getParts`，而 lib.dom 的 `Response` 要求它）。
 *     这是「三端共用一份类型」必然遇到的环境差异，不是我们代码的问题。
 *
 * 用最小结构类型，Hono 的 `ClientResponse`、浏览器 `Response`、RN 的 `Response`
 * 都能满足，而少一个字段的实现会被类型检查挡住。
 */
export interface MinimalResponse {
  readonly status: number
  readonly ok: boolean
  json(): Promise<unknown>
}

/**
 * 调用失败。带着足以让界面说清「为什么失败」的信息，以及**该怎么处理**。
 *
 * 三种处置完全不同，所以三个判别属性必须都在：
 *
 * | 情形 | `status` | `code` | `retriable` | 界面该做什么 |
 * |---|---|---|---|---|
 * | 请求没发出去（断网/地址错） | `null` | `null` | `true` | 提示网络问题 + 重试 |
 * | 401 会话无效 | `401` | `unauthorized` | `false` | **清本地会话并跳登录页** |
 * | 409 并发冲突 | `409` | `conflict` | `false` | 弹冲突对话框，**由用户选** |
 * | 响应形状不符 | 原状态码 | `null` | `false` | 提示「客户端可能版本过旧」 |
 * | 5xx | 5xx | 依服务端 | `true` | 可重试 |
 */
export class ApiCallError extends Error {
  /** HTTP 状态码；网络层失败（请求根本没发出去）时为 `null` */
  readonly status: number | null
  /** 契约里的机器可读错误码；无法归类时为 `null` */
  readonly code: ApiErrorCode | null
  /**
   * 原始 `details`。
   * 校验失败时是逐条 issue；冲突（409）时是两版数据 ——
   * **必须原样带给界面**，界面要展示差异让用户选。
   */
  readonly details: unknown
  /** 是否值得重试（网络层失败、5xx）。4xx 重试没有意义 */
  readonly retriable: boolean
  /**
   * 响应体与契约不符 —— 意味着「我的代码和服务端版本对不上」。
   *
   * 单独一个标记而不是靠 `code === null` 判断：`code` 为 `null` 还有别的成因
   * （服务端返回了非约定的错误形状）。这两种要提示的话术不同。
   */
  readonly contractViolation: boolean

  constructor(
    message: string,
    options: {
      status: number | null
      code: ApiErrorCode | null
      details?: unknown
      retriable: boolean
      contractViolation?: boolean
    },
  ) {
    super(message)
    this.name = 'ApiCallError'
    this.status = options.status
    this.code = options.code
    this.details = options.details
    this.retriable = options.retriable
    this.contractViolation = options.contractViolation ?? false
  }

  /** 需要用户重新登录（会话无效或过期） */
  get isUnauthorized(): boolean {
    return this.status === 401
  }
}

/** 把失败信息整理成一句人话（界面直接显示，**不吞掉原始信息**） */
export function describeApiError(error: unknown): string {
  if (error instanceof ApiCallError) {
    if (error.status === null) return `网络请求失败：${error.message}`
    return `${error.message}（HTTP ${error.status}）`
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * 从响应里取结构化错误。
 *
 * 非 JSON 响应（网关的 HTML 错误页）与形状不符的响应都**不假装知道原因**，
 * 如实报状态码，并把原始内容放进 `details` 供排查。
 */
async function readErrorResponse(response: MinimalResponse): Promise<ApiCallError> {
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    return new ApiCallError(`服务端返回 ${response.status}，且响应体不是 JSON`, {
      status: response.status,
      code: null,
      retriable: response.status >= 500,
    })
  }

  const parsed = apiErrorSchema.safeParse(raw)
  if (!parsed.success) {
    return new ApiCallError(`服务端返回 ${response.status}，响应体不符合统一错误形状`, {
      status: response.status,
      code: null,
      details: raw,
      retriable: response.status >= 500,
    })
  }
  return new ApiCallError(parsed.data.error.message, {
    status: response.status,
    code: parsed.data.error.code,
    details: parsed.data.error.details,
    retriable: response.status >= 500,
  })
}

/**
 * 发起一次请求并把响应校验成 `schema` 的形状。
 *
 * @param schema 响应的 zod schema（来自 `@tm/shared/contracts`）
 * @param request 一个 `() => Promise<…>`，通常是 `api.api.v1.xxx.$get(...)`
 * @throws {ApiCallError} 网络失败 / 非 2xx / 响应形状不符 —— **三种都抛，没有静默路径**
 */
export async function callApi<T>(
  schema: ResponseSchema<T>,
  request: () => Promise<MinimalResponse>,
): Promise<T> {
  let response: MinimalResponse
  try {
    response = await request()
  } catch (cause) {
    throw new ApiCallError(cause instanceof Error ? cause.message : String(cause), {
      status: null,
      code: null,
      retriable: true,
    })
  }

  if (!response.ok) throw await readErrorResponse(response)

  let raw: unknown
  try {
    raw = await response.json()
  } catch (cause) {
    throw new ApiCallError(
      `服务端返回 ${response.status}，但响应体不是合法 JSON：${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { status: response.status, code: null, retriable: false, contractViolation: true },
    )
  }

  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    // 这就是「格式与预期不符」—— 立即显式失败，带上逐条 issue
    throw new ApiCallError(
      '响应内容与客户端约定的结构不一致，客户端可能版本过旧。请刷新；若刷新后仍如此，说明前后端版本不匹配。',
      {
        status: response.status,
        code: null,
        details: parsed.error.issues.map((i) => ({
          path: i.path.join('.') || '(根)',
          message: i.message,
        })),
        retriable: false,
        contractViolation: true,
      },
    )
  }

  return parsed.data
}

/**
 * 解码一个已经拿到的响应。
 *
 * 与 `callApi` 的区别：`callApi` 负责**发起**请求，本函数只负责**解码**。
 * 桌面端与移动端有些调用点已经把响应拿到手了（例如需要先读 `$url()`），
 * 那时用这个。
 *
 * @throws {ApiCallError} 非 2xx，或 2xx 但形状不符
 */
export async function decodeResponse<T>(
  response: MinimalResponse,
  schema: ResponseSchema<T>,
): Promise<T> {
  if (!response.ok) throw await readErrorResponse(response)

  let raw: unknown
  try {
    raw = await response.json()
  } catch (cause) {
    throw new ApiCallError(
      `服务端返回 ${response.status}，但响应体不是合法 JSON：${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { status: response.status, code: null, retriable: false, contractViolation: true },
    )
  }

  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new ApiCallError(
      '响应内容与客户端约定的结构不一致，客户端可能版本过旧。请刷新；若刷新后仍如此，说明前后端版本不匹配。',
      {
        status: response.status,
        code: null,
        details: parsed.error.issues.map((i) => ({
          path: i.path.join('.') || '(根)',
          message: i.message,
        })),
        retriable: false,
        contractViolation: true,
      },
    )
  }
  return parsed.data
}

/**
 * 2xx 且**无响应体**（如 DELETE 返回空体）时的处理。
 * 仍然要先判非 2xx —— 「没有响应体」不等于「成功」。
 *
 * @throws {ApiCallError} 非 2xx
 */
export async function expectNoContent(response: MinimalResponse): Promise<void> {
  if (!response.ok) throw await readErrorResponse(response)
}
