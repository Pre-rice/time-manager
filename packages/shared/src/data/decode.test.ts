import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ApiCallError,
  callApi,
  decodeResponse,
  describeApiError,
  expectNoContent,
} from './decode.js'
import type { MinimalResponse } from './decode.js'

/**
 * 响应解码单测 —— **合并前 web 与 mobile 各有一份几乎相同的实现，只有一份有测试**。
 *
 * 这一层的每一条都对应一个真实的失败模式：
 *
 * | 情形 | 不这么做的后果 |
 * |---|---|
 * | 响应形状不符 | 旧项目 65 处 `Map<String, dynamic>` 硬读，格式不符时报一个看不懂的错 |
 * | 401 与网络失败不区分 | 会话过期时用户停在原地，没有任何提示 |
 * | 冲突（409）的 `details` 被丢掉 | 界面无法展示两版差异，只能静默覆盖 |
 */

const schema = z.object({ title: z.string(), count: z.number() })

function res(status: number, body: unknown): MinimalResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
  }
}

function resBadJson(status: number): MinimalResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.reject(new Error('不是 JSON')),
  }
}

describe('decodeResponse：2xx + 形状符合 → 返回校验后的数据', () => {
  it('返回 zod 解析后的对象（不是原始 payload）', async () => {
    // 多一个字段：zod 默认会剥掉未声明的键
    const result = await decodeResponse(res(200, { title: 'a', count: 1, extra: 'x' }), schema)
    expect(result).toEqual({ title: 'a', count: 1 })
    expect('extra' in result).toBe(false)
  })
})

describe('decodeResponse：形状不符 → 明确报错，不硬读', () => {
  it('抛 ApiCallError，且 contractViolation 为 true', async () => {
    const error = await decodeResponse(res(200, { title: 123 }), schema).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiCallError)
    const e = error as ApiCallError
    expect(e.contractViolation).toBe(true)
    expect(e.retriable).toBe(false)
    expect(e.status).toBe(200)
  })

  it('details 里带逐条 issue（路径 + 消息），不是一句概括', async () => {
    const error = (await decodeResponse(res(200, { title: 123, count: 'x' }), schema).catch(
      (e: unknown) => e,
    )) as ApiCallError
    const details = error.details as { path: string; message: string }[]
    expect(Array.isArray(details)).toBe(true)
    expect(details.length).toBeGreaterThanOrEqual(2)
    expect(details.map((d) => d.path)).toContain('title')
    expect(details.map((d) => d.path)).toContain('count')
    for (const d of details) expect(d.message.length).toBeGreaterThan(0)
  })

  it('2xx 但响应体不是合法 JSON → 也是 contractViolation，不是「没数据」', async () => {
    const error = (await decodeResponse(resBadJson(200), schema).catch(
      (e: unknown) => e,
    )) as ApiCallError
    expect(error).toBeInstanceOf(ApiCallError)
    expect(error.contractViolation).toBe(true)
    expect(error.message).toContain('不是合法 JSON')
  })
})

describe('decodeResponse：非 2xx → 带上服务端的错误码与 details', () => {
  it('统一错误形状被读出来（code / message / details 都在）', async () => {
    const error = (await decodeResponse(
      res(409, {
        error: {
          code: 'conflict',
          message: '此条已在别处被修改',
          details: { server: { id: 's' }, client: '2026-01-01T00:00:00.000Z' },
        },
      }),
      schema,
    ).catch((e: unknown) => e)) as ApiCallError

    expect(error.code).toBe('conflict')
    expect(error.status).toBe(409)
    expect(error.message).toBe('此条已在别处被修改')
    // 冲突的两版数据**必须原样带给界面**
    expect(error.details).toEqual({
      server: { id: 's' },
      client: '2026-01-01T00:00:00.000Z',
    })
    // 4xx 重试没有意义
    expect(error.retriable).toBe(false)
  })

  it('401 → isUnauthorized 为 true（界面据此清会话并跳登录页）', async () => {
    const error = (await decodeResponse(
      res(401, { error: { code: 'unauthorized', message: '会话无效或已过期' } }),
      schema,
    ).catch((e: unknown) => e)) as ApiCallError
    expect(error.isUnauthorized).toBe(true)
    expect(error.retriable).toBe(false)
  })

  it('5xx → retriable 为 true', async () => {
    const error = (await decodeResponse(
      res(500, { error: { code: 'internal_error', message: '服务端内部错误' } }),
      schema,
    ).catch((e: unknown) => e)) as ApiCallError
    expect(error.retriable).toBe(true)
    expect(error.isUnauthorized).toBe(false)
  })

  it('非 JSON 错误页（网关的 HTML）→ 如实报状态码，不假装知道原因', async () => {
    const error = (await decodeResponse(resBadJson(502), schema).catch(
      (e: unknown) => e,
    )) as ApiCallError
    expect(error.status).toBe(502)
    expect(error.code).toBeNull()
    expect(error.message).toContain('502')
    expect(error.retriable).toBe(true)
  })

  it('响应体不符合统一错误形状 → 也如实说，并把原始内容放进 details', async () => {
    const error = (await decodeResponse(res(400, { oops: true }), schema).catch(
      (e: unknown) => e,
    )) as ApiCallError
    expect(error.status).toBe(400)
    expect(error.code).toBeNull()
    expect(error.message).toContain('统一错误形状')
    expect(error.details).toEqual({ oops: true })
  })
})

describe('callApi：网络层失败与 HTTP 失败要能区分', () => {
  it('请求根本没发出去 → status 为 null、retriable 为 true', async () => {
    const error = (await callApi(schema, () => Promise.reject(new Error('断网了'))).catch(
      (e: unknown) => e,
    )) as ApiCallError
    expect(error.status).toBeNull()
    expect(error.code).toBeNull()
    expect(error.retriable).toBe(true)
    expect(error.isUnauthorized).toBe(false)
    // 原始信息不能被吞掉
    expect(error.message).toContain('断网了')
  })

  it('成功路径与 decodeResponse 一致', async () => {
    const result = await callApi(schema, () => Promise.resolve(res(200, { title: 'a', count: 2 })))
    expect(result).toEqual({ title: 'a', count: 2 })
  })
})

describe('expectNoContent', () => {
  it('2xx → 通过', async () => {
    await expect(expectNoContent(res(200, null))).resolves.toBeUndefined()
  })

  it('非 2xx → 抛（「没有响应体」不等于「成功」）', async () => {
    const error = (await expectNoContent(
      res(404, { error: { code: 'not_found', message: '接口不存在' } }),
    ).catch((e: unknown) => e)) as ApiCallError
    expect(error).toBeInstanceOf(ApiCallError)
    expect(error.status).toBe(404)
    expect(error.code).toBe('not_found')
  })
})

describe('describeApiError：给人看的一句话，但不吞原始信息', () => {
  it('网络层失败的措辞与 HTTP 失败不同（用户能据此判断该不该查网络）', () => {
    const net = new ApiCallError('断网了', { status: null, code: null, retriable: true })
    expect(describeApiError(net)).toBe('网络请求失败：断网了')

    const http = new ApiCallError('标题不能为空', {
      status: 400,
      code: 'validation_failed',
      retriable: false,
    })
    expect(describeApiError(http)).toBe('标题不能为空（HTTP 400）')
  })

  it('普通 Error 与任意值都有可读输出', () => {
    expect(describeApiError(new Error('随便什么'))).toBe('随便什么')
    expect(describeApiError('字符串错误')).toBe('字符串错误')
    expect(describeApiError(null)).toBe('null')
  })
})
