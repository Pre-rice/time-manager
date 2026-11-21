import type { AppDeps } from '../../types.js'
import { ValidationError } from '../../lib/errors.js'

/**
 * 时间成对 + 全天边界校验。
 *
 * 三条规则分别对应数据库的 `ck_events_time_pair` 与「全天 = 该业务日 00:00 起
 * 1440 分钟」的已定案约定（见 `apps/server/src/db/schema.ts` 的 CHECK 约束）。
 *
 * ⚠️ 全天日程的边界**必须由服务端认**，不能让客户端随便传：
 * 客户端算错时区就会得到「前一天 16:00 开始的全天日程」，
 * 而那种数据在界面上看起来只是「位置有点怪」，不会报错 —— 最难发现的一类 bug。
 */
export function assertTimePair(
  startAt: Date | null,
  durationMin: number | null,
  isAllDay: boolean,
  deps: AppDeps,
): void {
  const hasStart = startAt !== null
  const hasDuration = durationMin !== null

  if (hasStart !== hasDuration) {
    throw new ValidationError('开始时间与时长必须成对出现（结束时刻由两者算出，缺一就算不出来）', {
      startAt: startAt?.toISOString() ?? null,
      durationMin,
    })
  }
  if (hasDuration && durationMin !== null && durationMin <= 0) {
    throw new ValidationError('时长必须大于 0 分钟', { durationMin })
  }

  if (!isAllDay) return

  if (!hasStart || startAt === null || durationMin !== 1440) {
    throw new ValidationError('全天日程必须是「业务日 00:00 起、时长 1440 分钟」', {
      startAt: startAt?.toISOString() ?? null,
      durationMin,
      isAllDay,
    })
  }

  const day = deps.tz.businessDate(startAt)
  const range = deps.tz.businessDayRange(day)
  if (range.start.getTime() !== startAt.getTime()) {
    throw new ValidationError(
      `全天日程的开始时刻必须落在业务时区（${deps.tz.tzid}）某一天的 00:00，` +
        `收到的是 ${startAt.toISOString()}`,
      { expected: range.start.toISOString(), actual: startAt.toISOString() },
    )
  }
}
