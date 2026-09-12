import { useEffect, useState } from 'react'
import { healthResponseSchema, type HealthResponse } from '@tm/shared/contracts'
import { api } from './api.js'

/**
 * P0 的 Web 端最小页面：**证明契约可从服务端流到客户端**。
 *
 * 它做三件事：
 *   1. 用 Hono RPC 客户端调 `/api/v1/health` —— 路径与类型都由服务端推导
 *   2. 用共享的 Zod schema 做**运行时校验**（响应格式不符即显式报错，
 *      不硬读、不兜底 —— 见 ARCHITECTURE.md 客户端节「兼容性校验」）
 *   3. 把结果或错误如实显示出来
 *
 * 这里刻意不做任何样式与业务功能 —— 那些在 P1-C 做。
 */

type State =
  | { kind: 'loading' }
  | { kind: 'ok'; data: HealthResponse }
  | { kind: 'error'; message: string }

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false

    async function load() {
      try {
        // 路径 '/api/v1/health' 由 AppRoutes 推导，写错即编译报错
        const res = await api.api.v1.health.$get()

        if (!res.ok) {
          // 不把非 2xx 当成「没数据」——如实报出状态码
          if (!cancelled) {
            setState({ kind: 'error', message: `服务端返回 ${res.status}` })
          }
          return
        }

        const json: unknown = await res.json()
        const parsed = healthResponseSchema.safeParse(json)
        if (!parsed.success) {
          // 格式与契约不符 → 明确报错，不硬读
          if (!cancelled) {
            setState({
              kind: 'error',
              message: `响应不符合契约：${parsed.error.issues
                .map((i) => `${i.path.join('.')} ${i.message}`)
                .join('；')}`,
            })
          }
          return
        }

        if (!cancelled) setState({ kind: 'ok', data: parsed.data })
      } catch (cause) {
        if (!cancelled) {
          setState({
            kind: 'error',
            message: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <main>
      <h1>Time Manager</h1>
      <p>P0 骨架页 —— 用于验证前后端契约连通。</p>

      {state.kind === 'loading' && <p>正在连接后端…</p>}

      {state.kind === 'ok' && (
        <dl>
          <dt>状态</dt>
          <dd>{state.data.status}</dd>
          <dt>服务端时间（UTC）</dt>
          <dd>{state.data.now}</dd>
          <dt>业务时区</dt>
          <dd>{state.data.timezone}</dd>
        </dl>
      )}

      {state.kind === 'error' && (
        <div role="alert">
          <strong>连接后端失败</strong>
          <p>{state.message}</p>
          <p>请确认后端已启动：pnpm --filter server dev</p>
        </div>
      )}
    </main>
  )
}
