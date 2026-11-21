import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { triggerSyncResponseSchema } from '@tm/shared/contracts'
import { runInBackground } from '../lib/background.js'
import { DailySyncService } from '../services/dailySync.js'
import { FudanSyncService } from '../services/fudanSync.js'
import { JobsService } from '../services/jobs.js'
import { AgentAutomationsService } from '../services/agent/automations.js'
import { AgentTasksService } from '../services/agent/tasks.js'
import { AgentSchoolSubmissions } from '../services/agent/schoolSubmissions.js'
import { checkValidation, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

const userTaskSchema = z.object({ userId: z.uuid() }).strict()

export const cronRoutes = new Hono<{ Variables: AppVariables }>()
  .use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const secret = c.get('deps').env.CRON_SECRET
    if (secret === undefined) {
      return c.json(
        { error: { code: 'cron_not_configured', message: '未配置每日同步调度密钥' } },
        503,
      )
    }
    const received = Buffer.from(c.req.header('authorization') ?? '')
    const expected = Buffer.from(`Bearer ${secret}`)
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return c.json({ error: { code: 'unauthorized', message: '每日同步调度鉴权失败' } }, 401)
    }
    return next()
  })
  .get('/agent', async (c) => {
    try {
      await new AgentTasksService(c.get('deps')).wakeSchoolTools()
      await new AgentSchoolSubmissions(c.get('deps')).recover()
      return ok(c, await new AgentAutomationsService(c.get('deps')).tick())
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .get('/daily', async (c) => {
    try {
      const deps = c.get('deps')
      const lease = await new JobsService(deps).acquire(null, 'daily_sync', 'cron')
      if (!lease.alreadyRunning) {
        runInBackground(deps, new DailySyncService(deps).run(lease.run.id))
      }
      // 全局运行描述派发；各用户的最终抓取结果留在自己的运行记录中。
      return ok(c, {
        jobRunId: lease.run.id,
        status: lease.run.status,
        alreadyRunning: lease.alreadyRunning,
        scope: 'dispatch' as const,
      })
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .post('/fudan', zValidator('json', userTaskSchema, checkValidation), async (c) => {
    try {
      const lease = await new FudanSyncService(c.get('deps')).start(
        c.req.valid('json').userId,
        'cron',
      )
      return ok(
        c,
        triggerSyncResponseSchema.parse({
          jobRunId: lease.run.id,
          status: lease.run.status,
          alreadyRunning: lease.alreadyRunning,
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
