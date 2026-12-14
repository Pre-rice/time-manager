import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { createBusinessTimeZone } from '@tm/shared'
import { createDb } from './db/client.js'
import { parseEnv } from './env.js'
import { routes } from './routes/index.js'
import type { AppDeps, AppVariables } from './types.js'

/**
 * 应用组装 —— Vercel 入口（`api/index.ts`）与常驻服务器入口（`serve.ts`）共用。
 *
 * 可移植性约定（见 ARCHITECTURE.md 部署与交付）：
 * 业务代码不直接读 Vercel 专有环境、不直接调 `waitUntil`；
 * 入口层分两个文件，这就是「入口层可替换」的落点。
 *
 * @param deps 依赖容器。不传则从 `process.env` 解析 —— 解析失败**立即抛错**，
 *             不带着错误配置启动。
 */
export function createApp(deps?: AppDeps) {
  const resolved: AppDeps = deps ?? createDepsFromEnv()

  const app = new Hono<{ Variables: AppVariables }>()

  // 把依赖挂到 context，供中间件与路由取用（不用模块级单例，便于测试注入假 db）
  app.use('*', async (c, next) => {
    c.set('deps', resolved)
    await next()
  })

  app.route('/', routes)

  app.notFound((c) => {
    return c.json({ error: { code: 'not_found', message: '接口不存在' } }, 404)
  })

  app.onError((err, c) => {
    // Hono 自身抛的 HTTPException 带着明确的状态码，要原样传递。
    // 典型场景：请求体不是合法 JSON → 400。若一律转 500，
    // 客户端就分不清「我发的请求有问题」还是「服务端挂了」。
    if (err instanceof HTTPException) {
      return c.json(
        {
          error: {
            code: err.status === 400 ? 'bad_request' : 'http_error',
            message: err.message,
          },
        },
        err.status,
      )
    }

    // 不吞错误：日志留原始信息，响应给可读信息（内部细节不外泄）
    console.error('[server] 未捕获错误:', err)
    return c.json({ error: { code: 'internal_error', message: '服务端内部错误' } }, 500)
  })

  return app
}

export function createDepsFromEnv(
  runtime: Pick<AppDeps, 'background' | 'authClientAddress' | 'dailySyncInProcess'> = {},
): AppDeps {
  const env = parseEnv(process.env)
  return {
    db: createDb(env.DATABASE_URL, env.DATABASE_DRIVER),
    env,
    tz: createBusinessTimeZone(env.APP_TIMEZONE),
    ...runtime,
  }
}

export type App = ReturnType<typeof createApp>
