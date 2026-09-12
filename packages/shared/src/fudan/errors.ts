/**
 * 复旦教务抓取的**显式错误类型**。
 *
 * ⚠️ 为什么每个失败都要有专门的类型，而不是笼统抛 `Error`：
 *
 * 铁律要求「绝不降级顶替数据、失败必须显性」。旧项目正是在这里破的产 ——
 * 抓不到就把 `start_time` 降级成 `NULL`、解析失败就 `return []`。
 * 一旦失败能被当成「没有数据」，这些做法就会一再出现。
 *
 * 所以每个错误类型都对应一个**调用方必须显式处理**的分支：
 *
 * | 错误 | 调用方该怎么处理 | 落到 `ingest_failures` 的 `stage` |
 * |---|---|---|
 * | `FudanAuthError` | 提示用户密码失效或需重新登录，**不要**静默重试 | `auth` |
 * | `FudanFetchError` | 可重试；网络或服务端问题 | `fetch` |
 * | `FudanParseError` | 把 `actual` 原文交给人 —— 教务页面改版了 | `parse` |
 * | `FudanValidationError` | 数据格式对但内容不合理（如周次为 0） | `validate` |
 */

/** 失败发生的环节 —— 与 `ingest_failures.stage` 的取值逐字一致 */
export type FudanFailureStage = 'fetch' | 'auth' | 'parse' | 'validate'

/** 数据源 —— 与 `ingest_failures.source` 的取值逐字一致 */
export type FudanSource = 'fudan_course' | 'fudan_exam' | 'fudan_elearning'

export interface FudanErrorOptions {
  /**
   * **实际内容片段** —— 铁律要求「把原始出错内容交给人」，一句话摘要做不到。
   *
   * 注意这里是**未截断的原始内容**。4 KB 截断由入库那一层做
   * （`ingest_failures.actual` ≤ 4 KB + `actual_full_length` 标注原始长度）。
   * 截断规则不放在解析器里，因为解析器不知道库的列宽。
   */
  actual?: string | null
  /** 期望的格式说明（落到 `ingest_failures.expected`） */
  expected?: string | null
  /** 该条数据的可识别标识（课程名等）；解析失败时可为 `null` */
  itemRef?: string | null
  /** 原始异常 */
  cause?: unknown
}

/**
 * 所有抓取错误的基类。
 *
 * `stage` / `source` 由**构造参数**给出而不是子类字段覆盖 ——
 * 根 tsconfig 开了 `useDefineForClassFields`，子类字段声明会在 `super()`
 * 之后重新定义属性，覆盖掉基类构造函数里的赋值。用构造参数就没有这个陷阱。
 */
export abstract class FudanError extends Error {
  /** 落到 `ingest_failures.stage` 的环节 */
  readonly stage: FudanFailureStage
  /** 落到 `ingest_failures.source` 的数据源 */
  readonly source: FudanSource
  readonly actual: string | null
  readonly expected: string | null
  readonly itemRef: string | null

  protected constructor(
    message: string,
    stage: FudanFailureStage,
    source: FudanSource,
    options: FudanErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.stage = stage
    this.source = source
    this.actual = options.actual ?? null
    this.expected = options.expected ?? null
    this.itemRef = options.itemRef ?? null
  }
}

/**
 * 认证失效。
 *
 * 触发条件：CAS 登录被拒、拿到的是 SSO logon 跳转页、票据交换失败。
 *
 * ⚠️ **拿到 logon 页必须走这个错误，不能当成「空数据」**。
 * 旧项目仓库里那两个 `test_*.html` 就是 logon 跳转页 ——
 * 当年的代码把它当普通页面解析，于是「解析出 0 门课」被当成「这学期没课」。
 */
export class FudanAuthError extends FudanError {
  constructor(message: string, options: FudanErrorOptions = {}) {
    super(message, 'auth', 'fudan_course', options)
    this.name = 'FudanAuthError'
  }
}

/** 网络或服务端层面的失败（超时、非 2xx、连接被拒）。可重试 */
export class FudanFetchError extends FudanError {
  /** HTTP 状态码；网络层失败时为 `null` */
  readonly status: number | null

  constructor(
    message: string,
    options: FudanErrorOptions & { status?: number | null; source?: FudanSource } = {},
  ) {
    const { status, source, ...rest } = options
    super(message, 'fetch', source ?? 'fudan_course', rest)
    this.name = 'FudanFetchError'
    this.status = status ?? null
  }
}

/**
 * 解析失败。
 *
 * 触发条件：JSON 不是合法 JSON、HTML 结构与预期不符、必需字段缺失。
 * `actual` 必须带上出错位置的原文 —— 这是「交给人看」的依据。
 */
export class FudanParseError extends FudanError {
  constructor(message: string, options: FudanErrorOptions & { source?: FudanSource } = {}) {
    const { source, ...rest } = options
    super(message, 'parse', source ?? 'fudan_course', rest)
    this.name = 'FudanParseError'
  }
}

/**
 * 校验失败：格式解析得出来，但内容不合理。
 *
 * 例如 `weekIndexes` 写成 `0-16`（第 0 周不存在）、`startUnit > endUnit`、
 * 学分是负数。这类「看起来能解析、其实没意义」的数据**不能放行** ——
 * 放行的结果是日历上出现一个荒谬的日程，而没人知道它是错的。
 */
export class FudanValidationError extends FudanError {
  constructor(message: string, options: FudanErrorOptions & { source?: FudanSource } = {}) {
    const { source, ...rest } = options
    super(message, 'validate', source ?? 'fudan_course', rest)
    this.name = 'FudanValidationError'
  }
}
