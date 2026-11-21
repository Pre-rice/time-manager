import type { AppDeps } from '../types.js'

/** 平台入口注入 waitUntil；常驻 Node 直接持有任务，并明确记录意外异常。 */
export function runInBackground(deps: AppDeps, task: Promise<unknown>): void {
  const guarded = task.catch((cause: unknown) => {
    const pending: unknown[] = [cause]
    const seen = new Set<unknown>()
    const errors: { name: string; message: string; code?: string }[] = []
    while (pending.length > 0 && errors.length < 8) {
      const current = pending.shift()
      if (seen.has(current)) continue
      seen.add(current)
      errors.push({
        name: current instanceof Error ? current.name : 'Error',
        message: (current instanceof Error ? current.message : String(current)).replace(
          /\nparams:[\s\S]*$/,
          '\nparams: [已隐藏]',
        ),
        ...(current instanceof Error && 'code' in current && typeof current.code === 'string'
          ? { code: current.code }
          : {}),
      })
      if (current instanceof Error && current.cause !== undefined) pending.push(current.cause)
      if (
        current instanceof Error &&
        'sourceError' in current &&
        current.sourceError !== undefined
      ) {
        pending.push(current.sourceError)
      }
      if (current instanceof AggregateError) pending.push(...current.errors)
    }
    let detail = errors
      .map(({ name, code, message }) => `${name}${code ? ` (${code})` : ''}: ${message}`)
      .join('\n原因：')
    for (const secret of [
      deps.env.DATABASE_URL,
      deps.env.SESSION_SECRET,
      deps.env.CREDENTIAL_MASTER_KEY,
      deps.env.CRON_SECRET,
    ]) {
      if (secret) detail = detail.replaceAll(secret, '[已隐藏凭据]')
    }
    detail = detail.replace(/(?:postgres(?:ql)?|https?):\/\/[^\s"'<>]+/g, '[已隐藏地址]')
    console.error('[background] 后台任务异常，需检查运行记录：', detail)
    throw cause
  })
  if (deps.background !== undefined) {
    deps.background(guarded)
  } else {
    // 上面已经记录异常；这里仅防止常驻入口出现未处理的 Promise 拒绝。
    void guarded.catch(() => {})
  }
}
