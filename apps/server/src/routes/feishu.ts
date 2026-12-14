import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { feishuSubscribeSchema } from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { FeishuApiError } from '../services/feishu/api.js'
import { FeishuOAuth } from '../services/feishu/oauth.js'
import { FeishuSubscriptions } from '../services/feishu/subscriptions.js'
import type { AppVariables } from '../types.js'
import { checkValidation, currentUserId as getUserId, handleServiceError, ok } from './_shared.js'

const callback = z.object({
  state: z.string().min(1),
  code: z.string().optional(),
  error: z.string().optional(),
})
const group = feishuSubscribeSchema.pick({ groupId: true })
const pagination = z.object({ pageToken: z.string().min(1).optional() })

export const feishuRoutes = new Hono<{ Variables: AppVariables }>()
  .onError((cause, c) => {
    // Hono 的错误处理器需要原生 Response，路由成功返回仍保留 RPC 类型。
    return handleServiceError(c, cause) as unknown as Response
  })
  .use('/feishu/*', requireAuth, async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    await next()
  })
  .get('/feishu/settings', async (c) =>
    ok(c, await new FeishuSubscriptions(c.get('deps')).settings(getUserId(c))),
  )
  .post('/feishu/authorize', async (c) =>
    ok(c, await new FeishuOAuth(c.get('deps')).begin(getUserId(c), c.get('sessionId'))),
  )
  .get('/feishu/callback', zValidator('query', callback, checkValidation), async (c) => {
    const deps = c.get('deps')
    const redirect = new URL(deps.env.WEB_BASE_URL)
    redirect.hash = 'settings'
    try {
      const result = await new FeishuOAuth(deps).complete(
        getUserId(c),
        c.get('sessionId'),
        c.req.valid('query'),
      )
      if (result !== 'connected') redirect.searchParams.set('feishu', result)
    } catch (cause) {
      if (!(cause instanceof FeishuApiError)) throw cause
      redirect.searchParams.set('feishu', 'failed')
      if (cause.code !== null) redirect.searchParams.set('feishuCode', String(cause.code))
    }
    return c.redirect(redirect.href, 303)
  })
  .get('/feishu/groups', zValidator('query', pagination, checkValidation), async (c) =>
    ok(
      c,
      await new FeishuSubscriptions(c.get('deps')).groups(
        getUserId(c),
        c.req.valid('query').pageToken,
      ),
    ),
  )
  .put(
    '/feishu/subscriptions',
    zValidator('json', feishuSubscribeSchema, checkValidation),
    async (c) => {
      const { groupId, mode } = c.req.valid('json')
      return ok(
        c,
        await new FeishuSubscriptions(c.get('deps')).subscribe(getUserId(c), groupId, mode),
      )
    },
  )
  .delete(
    '/feishu/subscriptions/:groupId',
    zValidator('param', group, checkValidation),
    async (c) => {
      await new FeishuSubscriptions(c.get('deps')).unsubscribe(
        getUserId(c),
        c.req.valid('param').groupId,
      )
      return ok(c, { removed: true as const })
    },
  )
  .delete('/feishu/authorization', async (c) => {
    await new FeishuSubscriptions(c.get('deps')).disconnect(getUserId(c))
    return ok(c, { disconnected: true as const })
  })
