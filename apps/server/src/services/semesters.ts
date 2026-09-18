import { eq } from 'drizzle-orm'
import type { CurrentSemester } from '@tm/shared/contracts'
import type { Database } from '../db/client.js'
import { semesters } from '../db/schema.js'
import type { AppDeps } from '../types.js'

/**
 * 当前学期 —— **写**只有同步会调（`FudanSyncService`），**读**只有一个只读接口。
 *
 * ## 为什么不「先查后插」
 *
 * `user_id` 上有唯一索引（`uq_semesters_user`），写入一律走
 * `onConflictDoUpdate`：并发同步（手动点两次、或定时与手动撞上）下
 * 「先查后插」会双双查不到、双双插入，其中一条撞唯一索引报 500。
 * 与 `credentials` 同一套取舍。
 *
 * ## 为什么**不**在应用层写 `updated_at`
 *
 * 那是数据库触发器（`set_updated_at()`，见迁移 0001 与 0009）的活。
 * 应用层写必然有地方漏写，而漏写不报错，只会让「数据新鲜度」永远停在第一次。
 */
export interface SemesterInput {
  /** 教务侧的学期 id（如 `527`） */
  externalId: string
  name: string
  /** 第 1 周的**周日**（`YYYY-MM-DD`，业务日期原文） */
  startDate: string
  endDate: string
  weekCount: number | null
}

export class SemestersService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  /**
   * 记下这次同步认定的当前学期（覆盖上一次）。
   *
   * ⚠️ **只在教务抓取成功、学期判定得出结果之后调用** ——
   * 拿不到学期却写一份进去，等于给界面一个编出来的起始日。
   */
  async save(userId: string, semester: SemesterInput): Promise<void> {
    await this.db
      .insert(semesters)
      .values({
        userId,
        externalId: semester.externalId,
        name: semester.name,
        startDate: semester.startDate,
        endDate: semester.endDate,
        weekCount: semester.weekCount,
      })
      .onConflictDoUpdate({
        target: [semesters.userId],
        set: {
          externalId: semester.externalId,
          name: semester.name,
          startDate: semester.startDate,
          endDate: semester.endDate,
          weekCount: semester.weekCount,
          // 刻意不写 updatedAt：那是触发器的活（见类注释）
        },
      })
  }

  /** 读当前学期；**从没成功同步过就是 `null`**（界面据此显示「未设置学期起始日」） */
  async get(userId: string): Promise<CurrentSemester | null> {
    const rows = await this.db
      .select()
      .from(semesters)
      .where(eq(semesters.userId, userId))
      .limit(1)

    const row = rows[0]
    if (row === undefined) return null

    return {
      externalId: row.externalId,
      name: row.name,
      startDate: row.startDate,
      endDate: row.endDate,
      weekCount: row.weekCount,
      updatedAt: row.updatedAt.toISOString(),
    }
  }
}
