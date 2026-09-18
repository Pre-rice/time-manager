import { Hono } from 'hono'
import {
  currentSemesterResponseSchema,
  CONTRACT_SCHEMA_VERSION,
  type CurrentSemesterResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { SemestersService } from '../services/semesters.js'
import { currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 当前学期（只读）。
 *
 * 为什么要有这个端点：今天页要显示「第 N 教学周」，而教学周需要**学期起始日**；
 * 那个数据只有服务端在同步时拿得到（教务课表页内嵌的 `semesters`）。
 * 在此之前界面只能显示「未设置学期起始日」——**不是缺数据，是数据没地方给客户端**。
 *
 * ⚠️ 没有同步过就是 `semester: null`，**不返回一个估算出来的日期**：
 * 编一个起始日会让整份周次安静地错位（旧项目正是这么错的）。
 */
export const semesterRoutes = new Hono<{ Variables: AppVariables }>().get(
  '/semester/current',
  requireAuth,
  async (c) => {
    try {
      const service = new SemestersService(c.get('deps'))
      const semester = await service.get(currentUserId(c))

      const body: CurrentSemesterResponse = currentSemesterResponseSchema.parse({
        semester,
        cachedAt: new Date().toISOString(),
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      })
      return ok(c, body)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  },
)
