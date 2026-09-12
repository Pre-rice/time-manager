import { and, sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'

/**
 * 乐观更新的版本比对 —— **全项目唯一**的比对实现。
 *
 * ## 必须解决的那个精度陷阱
 *
 * 客户端提交的 `clientUpdatedAt` 来自 JSON，只有**毫秒**精度；
 * 而 Postgres 的 `timestamptz` 是**微秒**精度。若直接写 `updated_at = $1`：
 *
 *     库里：2026-03-05 09:00:00.123456Z
 *     基线：2026-03-05 09:00:00.123Z     ← JSON 只能给到毫秒
 *
 * 两者永远不相等 → **每一次正常的修改都会被判成 409 冲突**。
 * 已实测踩到：CRUD 集成测试的第一步就 409。
 *
 * ## 解法
 *
 * 不改表结构、不改契约，把等值比对换成**同一毫秒内的区间比对**：
 *
 *     updated_at >= 基线  AND  updated_at < 基线 + 1ms
 *
 * 语义是「服务端的版本是否就是客户端看到的那个毫秒」——
 * 这正是客户端能表达的最小精度，也是冲突检测真正需要的精度。
 *
 * 为什么不用 `date_trunc('milliseconds', updated_at) = 基线`：
 * 那会让 `updated_at` 上的索引用不上（表达式不是列）。区间写法两个边界都能用。
 *
 * ## 代价（如实说明）
 *
 * 同一毫秒内的两次写入会被视为「同版本」。实践中不可能发生 ——
 * 两次修改同一行至少隔着一次网络往返（几十毫秒）。
 * 若将来确实需要更高精度，正确做法是加一个整数 `version` 列，
 * 而不是继续压缩时间精度。
 *
 * ## 为什么三个服务共用这一个函数
 *
 * 日程、待办、目标用的是同一套冲突语义。各写一份的结果必然是
 * 某一处先被修好、另外两处继续 409 —— 那种 bug 极难定位，
 * 因为「只有一个模块偶发冲突」看起来像是数据问题而不是代码问题。
 */
export function versionMatches(column: PgColumn, clientUpdatedAt: string): SQL {
  const baseline = new Date(clientUpdatedAt)
  if (Number.isNaN(baseline.getTime())) {
    // 不兜底成「不过滤」—— 那等于关掉冲突检测。调用方应先用契约 schema 校验过。
    throw new Error(`versionMatches 收到非法时间：${clientUpdatedAt}`)
  }
  const upperBound = new Date(baseline.getTime() + 1)
  return and(sql`${column} >= ${baseline}`, sql`${column} < ${upperBound}`)!
}
