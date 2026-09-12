import { z } from 'zod'
import { apiErrorSchema, type ApiErrorCode } from '@tm/shared/contracts'
import { getApi } from '../api.js'

/**
 * API 调用的统一出口 —— **所有**请求都从这里过。
 *
 * 它负责三件在旧项目里被漏掉的事：
 *
 * 1. **响应必须过一遍 zod**。形状不符就是错，**不硬读、不兜底**
 *    （旧项目 65 处 `Map<String, dynamic>` + 17 处 `as` 强转，格式不符时
 *     报的是一个看不懂的类型错误，或者更糟——静默读到一个 `null`）。
 * 2. **非 2xx 不当成「没数据」**。返回明确的状态码、错误码、原始 details。
 * 3. **错误必须能被界面显示**，所以错误类型带着可读信息，而不是一个裸 `Error`。
 */

/**
 * `callApi` 需要的响应形状。
 *
 * ⚠️ **刻意不写 `Response`**。理由：Hono 客户端的 `$get()` 返回的是
 * `ClientResponse`，它在 **DOM/Node 的 `Response`** 与 **React Native 的 `Response`**
 * 之间不是同一个类型（RN 的 `FormData` 没有 `getParts`，而 lib.dom 的 `Response`
 * 要求它）。用 `source.ts` 里的 `lib` 组合导致两边不兼容 ——
 * 这不是我们代码的问题，是「三端共用一份类型」必然遇到的一处环境差异。
 *
 * 所以这里只声明**本函数真正用到**的东西：`ok` / `status` / `json()`。
 * 结构类型让 Hono 的 `ClientResponse` 与浏览器 `Response` 都能传进来，
 * 而少一个字段也传不进来的情况会被类型检查挡住。
 */
export interface ApiResponseLike {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
}

/** 调用失败。带着足以让界面说清「为什么失败」的信息 */
export class ApiCallError extends Error {
  /** HTTP 状态码；网络层失败（请求根本没发出去）时为 `null` */
  readonly status: number | null
  /** 契约里的机器可读错误码；无法归类时为 `null` */
  readonly code: ApiErrorCode | null
  /**
   * 原始 details。
   * 校验失败时是逐条 issue；冲突（409）时是 `{ client, server }` 两版数据 ——
   * **必须原样带给界面**，界面要展示差异让用户选。
   */
  readonly details: unknown
  /** 是否值得重试（网络层失败、5xx）。4xx 重试没有意义 */
  readonly retriable: boolean

  constructor(
    message: string,
    options: {
      status: number | null
      code: ApiErrorCode | null
      details?: unknown
      retriable: boolean
    },
  ) {
    super(message)
    this.name = 'ApiCallError'
    this.status = options.status
    this.code = options.code
    this.details = options.details
    this.retriable = options.retriable
  }
}

/** 把失败信息整理成一句人话（界面直接显示，不吞掉原始信息） */
export function describeApiError(error: unknown): string {
  if (error instanceof ApiCallError) {
    if (error.status === null) return `网络请求失败：${error.message}`
    return `${error.message}（HTTP ${error.status}）`
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * 发起一次请求并把响应校验成 `schema` 的形状。
 *
 * @param schema 响应的 zod schema（来自 `@tm/shared/contracts`）
 * @param request 一个 `() => Promise<…>`，通常是 `api.api.v1.xxx.$get(...)`
 * @throws {ApiCallError} 网络失败 / 非 2xx / 响应形状不符 —— 三种都抛，**没有静默路径**
 */
export async function callApi<T>(
  schema: z.ZodType<T>,
  request: () => Promise<ApiResponseLike>,
): Promise<T> {
  let response: ApiResponseLike
  try {
    response = await request()
  } catch (cause) {
    // 请求根本没发出去（没有网络、地址配错、被系统拦截）
    throw new ApiCallError(cause instanceof Error ? cause.message : String(cause), {
      status: null,
      code: null,
      retriable: true,
    })
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch (cause) {
    // 有状态码但响应体不是 JSON —— 通常是被网关/代理挡了
    throw new ApiCallError(
      `响应不是合法 JSON（${cause instanceof Error ? cause.message : String(cause)}）`,
      { status: response.status, code: null, retriable: response.status >= 500 },
    )
  }

  if (!response.ok) {
    // 服务端约定：错误响应是统一的 apiError 形状。形状不符时如实说明，不假装读懂了
    const parsed = apiErrorSchema.safeParse(payload)
    if (parsed.success) {
      throw new ApiCallError(parsed.data.error.message, {
        status: response.status,
        code: parsed.data.error.code,
        details: parsed.data.error.details,
        retriable: response.status >= 500,
      })
    }
    throw new ApiCallError('服务端返回了非约定的错误形状', {
      status: response.status,
      code: null,
      details: payload,
      retriable: response.status >= 500,
    })
  }

  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    // 这就是「格式与预期不符」—— 立即显式失败，带上逐条 issue
    throw new ApiCallError(
      `响应不符合契约：${parsed.error.issues
        .map((i) => `${i.path.join('.') || '(根)'} ${i.message}`)
        .join('；')}`,
      { status: response.status, code: null, details: parsed.error.issues, retriable: false },
    )
  }

  return parsed.data
}

/** 供数据层使用的客户端引用（延迟创建，配置缺失时在调用点报错而不是导入时） */
export function client() {
  return getApi()
}
