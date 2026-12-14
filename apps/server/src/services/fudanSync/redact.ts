/**
 * 同步这条链的**凭据脱敏**与**失败条目**。
 *
 * 为什么单独一个文件（2026-09-18 整理）：`fudanSync.ts` 那个类已经同时装下
 * 「教务落库 + eLearning 落库 + 学期判定 + 统计」四件事，而这两样**与落库无关** ——
 * 它们是所有失败路径共用的：把异常翻成条目、把凭据从任何要写进库的文本里抠掉。
 */
import type { FailureSource, FailureStage } from '@tm/shared/contracts'
import { FudanError, FudanFetchError } from '@tm/shared/fudan'

/** 隐去凭据后的占位文本。用中文全角方括号，避免与正常内容混淆 */
const REDACTED = '［已隐去］'
// ─────────────────────────────────────────────────────────────────────────────
// 脱敏
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 造一个「把凭据从字符串里抠掉」的函数。
 *
 * ## 为什么必须有它，而不是「写日志的时候注意一点」
 *
 * 1. `FudanAuthError` 失败时会把 `itemRef` 设成**学号**（`auth.ts` 里就是这么写的），
 *    而这个字段会被原样写进 `ingest_failures.item_ref`；
 * 2. CAS 登录被拒时，服务端返回的是**把刚提交的表单原样回显的登录页**，
 *    那里面有 `<input name="username" value="…">`，`FudanAuthError.actual`
 *    存的正是这段原文；
 * 3. 而 `ingest_failures` 会被 `/sync/status` **原样返回给客户端**。
 *
 * 三条连起来 = 「密码只进不出」这条纪律会被一次登录失败直接越过。
 * 所以脱敏放在**写库之前**这一处，而不是指望每个报错点自己记得。
 *
 * ⚠️ 代价如实说明：口令很短时（极端如 1 个字符），消息里同名的字符会被一并隐去，
 * 让报错变得难读。这是刻意的取舍 —— **宁可难看，不可泄露**。
 *
 * @param secrets 明文凭据。空串会被忽略（`replace` 空串会把每个字符之间都插入占位符）
 */
export function createRedactor(secrets: readonly string[]): (text: string | null) => string | null {
  const real = secrets.filter((secret) => secret.length > 0)
  return (text: string | null): string | null => {
    if (text === null) return null
    let out = text
    for (const secret of real) out = out.split(secret).join(REDACTED)
    return out
  }
}

/** 脱敏器的形状（写成别名是为了在方法签名里读起来清楚） */
export type Redactor = (text: string | null) => string | null

/** 一条待写入的失败条目（还没脱敏、还没截断） */
export interface PendingFailure {
  source: FailureSource
  stage: FailureStage
  message: string
  itemRef: string | null
  expected: string | null
  actual: string | null
}

// Fetch 只返回「fetch failed」时，保留已知的网络错误码。底层异常原文可能含认证地址或下载签名。
const NETWORK_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
])

function schoolNetworkErrorCode(error: FudanFetchError): string | undefined {
  let current: unknown = error.cause
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      NETWORK_ERROR_CODES.has(current.code)
    )
      return current.code
    current = current.cause
  }
  return undefined
}

/**
 * 把一个抛出来的异常翻译成失败条目。
 *
 * - `FudanError` 自带 `stage` / `source` / `actual` / `expected`（`errors.ts` 里
 *   那张表定死了「哪种错误对应哪个 stage」）。公共认证将错误默认归为教务；
 *   调用方明确在取 eLearning 数据时，用实际来源归类。
 * - 其余错误（写库失败、代码 bug）落到 `stage: 'validate'`。
 *   ⚠️ 这是**将就**：`FAILURE_STAGES` 是一个已冻结的枚举
 *   （`fetch | auth | parse | validate | ai_generate`），里面没有「落库」这一档，
 *   而加一档要同时改契约、数据库 CHECK 与三端 —— 不在服务端这一层的权限内。
 *   所以**真实性质写在 `message` 里**（「写库失败：…」），stage 只当粗分类用。
 */
export function failureOf(
  cause: unknown,
  fallback: { source: FailureSource; itemRef: string | null },
): PendingFailure {
  if (cause instanceof FudanError) {
    const networkCode = cause instanceof FudanFetchError ? schoolNetworkErrorCode(cause) : undefined
    return {
      source: fallback.source === 'fudan_elearning' ? fallback.source : cause.source,
      stage: cause.stage,
      message: networkCode ? `${cause.message} [${networkCode}]` : cause.message,
      // ⚠️ `itemRef` 可能是学号（`FudanAuthError` 就是这么填的）—— 由调用方脱敏
      itemRef: cause.itemRef ?? fallback.itemRef,
      expected: cause.expected,
      actual: cause.actual,
    }
  }

  const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
  return {
    source: fallback.source,
    stage: 'validate',
    message: `处理这条数据时出错（不是解析器报的错，见 actual）：${detail}`,
    itemRef: fallback.itemRef,
    expected: null,
    actual: detail,
  }
}
