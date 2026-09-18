import { Hono } from 'hono'
import {
  listMarkersQuerySchema,
  listMarkersResponseSchema,
  CONTRACT_SCHEMA_VERSION,
  type ListMarkersResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { MarkersService } from '../services/markers.js'
import { currentUserId, handleServiceError, ok, parseQuery } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 日历标识路由。
 *
 * 这个 GET 有副作用（会把内置预设写进库），这是**刻意的**：
 * 预设是代码内置常量（见 `docs/drafts/P0-契约与骨架设计.md` §5.5.1 已定案选 A），
 * 让它在第一次拉取时自动入库，就不需要单独一条迁移或启动钩子 ——
 * 而启动钩子在 Vercel 上根本没有可靠的执行点。
 * `seedPresets()` 是幂等的：版本号相同就一条 SQL 都不发。
 *
 * 该年份没有任何预设时返回 **400 并说明「预设还没做这一年」**，
 * 不返回空列表 —— 空列表会被界面渲染成「这一年没有任何假期」，
 * 而真实情况完全不同。
 */
export const markersRoutes = new Hono<{ Variables: AppVariables }>().get(
  '/calendar-markers',
  requireAuth,
  async (c) => {
    try {
      const query = parseQuery(listMarkersQuerySchema, c.req.queries())
      const service = new MarkersService(c.get('deps'))
      const result = await service.list(currentUserId(c), query.year)

      const body: ListMarkersResponse = listMarkersResponseSchema.parse({
        markers: result.markers,
        year: result.year,
        presetVersion: result.presetVersion,
        cachedAt: new Date().toISOString(),
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      })
      return ok(c, body)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  },
)
