/**
 * 服务端的**错误类型** —— 每种错误带一个 `code`，由 `routes/_shared.ts` 的
 * `handleServiceError` 统一翻成响应（那才是构造响应体的唯一地方）。
 */

/**
 * 并发冲突 —— 服务端版本比客户端提交的基线新。
 *
 * 对应 §2.1 的 `conflict`（409）。`details` 里**同时**给出两版内容：
 * 只给一句「已被修改」用户无法判断该保留哪个，那就等于让他盲选。
 * 见 `docs/drafts/客户端主干与鉴权设计.md` §三 规则 4：**不静默覆盖**。
 */
export class ConflictError extends Error {
  readonly code = 'conflict' as const

  constructor(
    message: string,
    /** 客户端提交的版本基线（UTC ISO） */
    readonly clientUpdatedAt: string,
    /** 服务端当前版本（UTC ISO） */
    readonly serverUpdatedAt: string,
    /** 服务端当前的整条记录，供界面展示「两版差异」 */
    readonly current: unknown,
  ) {
    super(message)
    this.name = 'ConflictError'
  }

  /** 冲突的原始信息 —— 原样进 `error.details`，不做成一句话摘要 */
  get details(): unknown {
    return {
      clientUpdatedAt: this.clientUpdatedAt,
      serverUpdatedAt: this.serverUpdatedAt,
      current: this.current,
    }
  }
}

/** 资源不存在或无权访问（404）。两者**不区分**，不泄露资源是否存在。 */
export class NotFoundError extends Error {
  readonly code = 'not_found' as const

  constructor(resource: string, id: string) {
    super(`${resource} 不存在或无权访问：${id}`)
    this.name = 'NotFoundError'
  }
}

/**
 * 请求本身合法但当前状态不允许（409 `state_conflict`）。
 * 典型场景：同一任务已有一次运行在跑 —— 要**明确告诉用户**，不静默排队。
 */
export class StateConflictError extends Error {
  readonly code = 'state_conflict' as const

  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message)
    this.name = 'StateConflictError'
  }
}

/** 请求参数不符合契约（400）。与 zod 的校验失败共用同一个 `validation_failed`。 */
export class ValidationError extends Error {
  readonly code = 'validation_failed' as const

  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message)
    this.name = 'ValidationError'
  }
}

/**
 * 未认证（401）。
 *
 * 用于「凭据不对」（登录时用户名或密码错）与「会话无效」两类。
 * **调用方不要在这里区分原因**：区分开等于给攻击者一个用户名枚举接口。
 *
 * ⚠️ 与 `ValidationError` 的关键差别：登录失败是 **401 而不是 400** ——
 * 400 的意思是「你这个请求本身不合契约」，而密码错时请求是合规的，
 * 只是凭据不通过。客户端据此决定「清本地会话并跳登录页」还是「在表单上标红」。
 */
export class UnauthorizedError extends Error {
  readonly code = 'unauthorized' as const

  constructor(message = '用户名或密码不正确') {
    super(message)
    this.name = 'UnauthorizedError'
  }
}

/** 仅接收经过脱敏的详情，避免 SDK 错误对象携带请求头或密钥进入日志。 */
export class AgentExecutionError extends Error {
  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message)
    this.name = 'AgentExecutionError'
  }
}
