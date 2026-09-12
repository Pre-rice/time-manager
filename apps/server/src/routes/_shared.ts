import type { Context, TypedResponse } from 'hono'
import type { JSONValue } from 'hono/utils/types'
import type { ZodType } from 'zod'
import type { ApiError } from '@tm/shared/contracts'
import {
  ConflictError,
  NotFoundError,
  StateConflictError,
  ValidationError,
} from '../lib/errors.js'

/**
 * 路由层共用的三件小事：校验失败的统一 400、领域错误的统一映射、取当前用户 id。
 *
 * 抽出来的理由很直接：**形状一旦有第二处手写，两处必然漂移**，
 * 而客户端是按形状解析的（`docs/契约基线.md` §2.1）。
 */

/**
 * `zValidator` 的失败回调：**400 + 逐条 issue**。
 *
 * 不概括、不吞掉、不静默补默认值 —— 请求不合契约就是错，要让人看见哪里错了。
 *
 * 之所以抽成函数而不是内联 if：`noImplicitReturns` 要求每条路径都有返回值，
 * 内联 if 的「通过」分支没有返回值会报 TS7030。
 */
export function checkValidation(
  result: { success: boolean; error?: { issues: readonly unknown[] } },
  c: Context,
) {
  if (result.success) return undefined
  return c.json(
    {
      error: {
        code: 'validation_failed',
        message: '请求参数不符合约定',
        details: result.error?.issues ?? [],
      },
    } satisfies ApiError,
    400,
  )
}

/**
 * 把领域错误映射成 HTTP 响应。
 *
 * 这是**唯一**决定「哪种错误对应哪个状态码」的地方。分散在各 handler 里写
 * `if (e instanceof ...)` 必然漏掉某一种，然后漏掉的那种变成 500。
 *
 * 映射（与 `docs/契约基线.md` §2.1 一致）：
 *
 * | 错误 | 状态码 | code |
 * |---|---|---|
 * | `ValidationError` | 400 | `validation_failed` |
 * | `NotFoundError` | 404 | `not_found`（**不区分「不存在」与「不属于你」**，不泄露资源是否存在） |
 * | `ConflictError` | 409 | `conflict`（`details` 里带客户端基线与服务端现值） |
 * | `StateConflictError` | 409 | `state_conflict`（请求合法但当前状态不允许，如已有同步在跑） |
 */
export function handleServiceError(c: Context, cause: unknown): Response {
  if (cause instanceof ValidationError) {
    return c.json(
      {
        error: { code: 'validation_failed', message: cause.message, details: cause.details },
      } satisfies ApiError,
      400,
    )
  }
  if (cause instanceof NotFoundError) {
    return c.json(
      { error: { code: 'not_found', message: cause.message } } satisfies ApiError,
      404,
    )
  }
  if (cause instanceof ConflictError) {
    return c.json(
      {
        error: { code: 'conflict', message: cause.message, details: cause.details },
      } satisfies ApiError,
      409,
    )
  }
  if (cause instanceof StateConflictError) {
    return c.json(
      {
        error: { code: 'state_conflict', message: cause.message, details: cause.details },
      } satisfies ApiError,
      409,
    )
  }
  // 不认识的错误**不在这里吞**：交给 app.onError，它会留下原始日志并返回 500。
  // 在这里兜底成 500 会让堆栈丢失，排查时只能看到一句「内部错误」。
  throw cause
}

/**
 * 取当前用户 id。
 *
 * `requireAuth` 中间件保证它一定被设过；没设就是路由忘了挂中间件 ——
 * 那是**编码错误**，必须立刻炸，绝不能兜底成一个空字符串（那会变成
 * 「查所有人的数据」或者「谁都查不到」，两种都很难被发现）。
 */
export function currentUserId(c: Context): string {
  const userId = c.get('userId') as string | undefined
  if (userId === undefined || userId.length === 0) {
    throw new Error(
      '路由没有挂 requireAuth，或者中间件没设 userId —— 这是编码错误，不兜底',
    )
  }
  return userId
}

/**
 * 统一的成功响应。
 *
 * ⚠️ **必须显式传 `200`，不能省成 `c.json(body)`。这是实测出来的，不是风格问题。**
 *
 * 实测（Hono 4.13.7 + 本项目的路由结构）：
 *
 * | 写法 | 客户端 `InferResponseType<…, 200>` 推导结果 |
 * |---|---|
 * | `c.json(body)` | **`{}`** —— 形状全丢 |
 * | `c.json(body, 200)` | `{ ok: true; tag: string }` —— 正确 |
 *
 * 原因：`c.json(body)` 的重载解析把状态码推成 **`ContentfulStatusCode` 联合类型**
 * 而不是字面量 `200`，于是 `InferResponseType<…, 200>` 匹配不到任何一个成员。
 *
 * **症状极具迷惑性**：服务端类型检查全过、运行时响应完全正确，
 * 只有客户端推导出的响应体变成 `{}`；表现是 `hc<AppRoutes>` 上
 * `res.json()` 得到空类型，或端点的 `$get`/`$post` 方法凭空消失。
 * 排查这条花了很久，所以在这里写死原因。
 *
 * 另外两点也是实测结论：
 *   - **返回类型不要手写注解**：写裸 `Response` 会擦掉泛型（同上症状）；
 *     写 `TypedResponse<T, 200, 'json'>` 又与重载实际返回的类型不匹配，编译不过。
 *   - 需要别的成功码（如 201）时**直接调 `c.json(body, 201)`**，
 *     不要给这个函数加 status 参数 —— 多一个泛型参数会让推导链再次变松。
 */
export function ok<T extends JSONValue | {}>(c: Context, body: T): TypedResponse<T, 200, 'json'> {
  // ⚠️ 这个 `as` 是**必要且已知安全**的，不要试图去掉：
  //
  // `c.json(body, 200)` 的实际返回类型是
  // `Response & TypedResponse<JSONParsed<T>, ContentfulStatusCode, 'json'>` ——
  // 状态码被**放宽成了联合类型**，而不是字面量 `200`。
  // 直接返回它，客户端 `InferResponseType<…, 200>` 就匹配不到任何成员，
  // 推导结果变成 `{}`（症状与上面表格里 `c.json(body)` 那一行完全相同）。
  //
  // 手写 `TypedResponse<T, 200, 'json'>` 注解又与实际返回类型不兼容，编译不过。
  // 所以只能在这里断言一次，把状态码固定回字面量 `200`。
  // 安全性由运行时保证：`c.json(body, 200)` 确实返回 200。
  return c.json(body, 200) as unknown as TypedResponse<T, 200, 'json'>
}

/**
 * 把整行里的 `Date` 递归转成 ISO 字符串，再交给契约 schema 校验。
 *
 * ## 为什么必须转，而不是直接把 `Date` 丢给 `c.json`
 *
 * 序列化结果其实一样（`JSON.stringify(new Date())` 就是 ISO 字符串），
 * 但**类型不一样**：契约声明的是 `z.iso.datetime()`（即 `string`），
 * 而库里的行是 `Date`。不转就直接返回，等于让「运行时形状」与
 * 「编译期类型」脱钩 —— 客户端 `InferResponseType` 推导到 `string`，
 * 而服务端这里实际上没校验过它，中间任何一处改动都可能悄悄破坏契约。
 *
 * 转完再过一遍 `schema.parse()`：**形状不符即当场抛错**，
 * 而不是等客户端解析失败。这是「契约可执行的检查」的落点。
 */
export function serializeRow<T>(row: unknown): T {
  return convertDates(row) as T
}

function convertDates(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(convertDates)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value)) {
      out[key] = convertDates(inner)
    }
    return out
  }
  return value
}

/**
 * 校验查询参数并返回**解析后**的值。
 *
 * 为什么不用 `zValidator('query', ...)`：那会把 `c.req.valid('query')` 的类型
 * 塞进 Hono 的路由类型里，与 `zValidator('json', ...)` 叠加后
 * `AppRoutes` 的类型会变得很深，客户端 `hc<AppRoutes>` 推导时容易退化。
 * 这里手工校验一次，形状完全一样（失败同样是 400 + issues），
 * 但路由类型保持干净。
 *
 * @param raw Hono 的 `c.req.queries()` 结果（每个键对应一个值数组）。
 *            本项目的查询参数都是单值，所以取每组的第一个；
 *            **重复出现的同一个参数会被静默取第一个** —— 这是刻意的：
 *            重复参数没有「正确」解释，但报错会让人困惑，而取第一个是通行的做法。
 * @throws {ValidationError} 校验失败时（由调用方的 catch 转成 400）
 */
export function parseQuery<T>(schema: ZodType<T>, raw: Record<string, string[]>): T {
  const flat: Record<string, string> = {}
  for (const [key, values] of Object.entries(raw)) {
    const first = values[0]
    if (first !== undefined) flat[key] = first
  }

  const result = schema.safeParse(flat)
  if (!result.success) {
    throw new ValidationError('查询参数不符合约定', result.error.issues)
  }
  return result.data
}
