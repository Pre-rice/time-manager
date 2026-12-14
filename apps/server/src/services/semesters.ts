import { and, desc, eq, sql } from 'drizzle-orm'
import { formatBusinessDate, shiftBusinessDate } from '@tm/shared'
import type { CurrentSemester } from '@tm/shared/contracts'
import type { FudanSemester } from '@tm/shared/fudan'
import type { Database } from '../db/client.js'
import { semesters } from '../db/schema.js'
import type { AppDeps } from '../types.js'
import { writeForRunningJob } from './jobs.js'

/**
 * 当前学期 —— **写**只有同步会调（`FudanSyncService`），**读**只有一个只读接口。
 *
 * ## 为什么不「先查后插」
 *
 * 账号和教务学期 ID 有唯一索引，写入一律走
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
  weekCount: number | null | undefined
}

export class SemestersService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  /**
   * 按教务学期 ID 保存，以便提前导入下一学期。
   *
   * ⚠️ **只在教务抓取成功、学期判定得出结果之后调用** ——
   * 拿不到学期却写一份进去，等于给界面一个编出来的起始日。
   */
  async save(userId: string, semester: SemesterInput, runId?: string): Promise<void> {
    const write = this.db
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
        target: [semesters.userId, semesters.externalId],
        set: {
          name: semester.name,
          startDate: semester.startDate,
          endDate: semester.endDate,
          ...(semester.weekCount !== undefined && { weekCount: semester.weekCount }),
          // 刻意不写 updatedAt：那是触发器的活（见类注释）
        },
      })
    if (runId) await writeForRunningJob(this.db, runId, write)
    else await write
  }

  /** 读当前学期；**从没成功同步过就是 `null`**（界面据此显示「未设置学期起始日」） */
  async get(userId: string): Promise<CurrentSemester | null> {
    const today = formatBusinessDate(this.deps.tz.businessDate())
    const rows = await this.db
      .select({
        externalId: semesters.externalId,
        name: semesters.name,
        startDate: semesters.startDate,
        endDate: semesters.endDate,
        weekCount: semesters.weekCount,
        updatedAt: semesters.updatedAt,
      })
      .from(semesters)
      .where(eq(semesters.userId, userId))
      .orderBy(
        sql`case when ${semesters.startDate} <= ${today} and ${semesters.endDate} >= ${today} then 0
          when ${semesters.startDate} <= ${today} then 1 else 2 end`,
        sql`case when ${semesters.startDate} > ${today} then ${semesters.startDate} end`,
        desc(semesters.startDate),
        desc(semesters.updatedAt),
      )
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

  async schoolSnapshot(userId: string, termId: string) {
    const [row] = await this.db
      .select({ snapshot: semesters.schoolSnapshot })
      .from(semesters)
      .where(and(eq(semesters.userId, userId), eq(semesters.externalId, termId)))
    return row?.snapshot ?? {}
  }

  /** 当前学期内，仅在有来源到期时派发凌晨教务同步。 */
  async isAcademicSyncDue(userId: string): Promise<boolean> {
    const semester = await this.get(userId)
    const date = this.deps.tz.businessDate()
    const today = formatBusinessDate(date)
    if (!semester || today < semester.startDate || today > semester.endDate) return true
    const sources = await this.academicSources(userId, semester.externalId, semester.startDate)
    return sources.courses || sources.assessments
  }

  async academicSources(userId: string, semesterId: string, starts: string) {
    const date = this.deps.tz.businessDate()
    const today = formatBusinessDate(date)
    const daily = formatBusinessDate(shiftBusinessDate(date, -13)) <= starts
    const earliest = formatBusinessDate(shiftBusinessDate(date, daily ? 0 : -6))
    const { checkedOn } = await this.schoolSnapshot(userId, semesterId)
    const due = (checked?: string) => !checked || checked < earliest || checked > today
    return { courses: due(checkedOn?.courses), assessments: due(checkedOn?.assessments) }
  }

  /** 只使用学校明确给出的日期；假期不把上一学期当成当前学期。 */
  async selectAcademicSources(userId: string, terms: readonly FudanSemester[]) {
    const date = this.deps.tz.businessDate()
    const today = formatBusinessDate(date)
    const horizon = formatBusinessDate(shiftBusinessDate(date, 7))
    const current = terms
      .filter((term) => term.startDate <= today && today <= term.endDate)
      .sort((a, b) => b.startDate.localeCompare(a.startDate))[0]
    const upcoming = terms
      .filter((term) => today < term.startDate && term.startDate <= horizon)
      .sort((a, b) => a.startDate.localeCompare(b.startDate))[0]
    const selected = current ?? upcoming
    return selected
      ? { semesterId: selected.id, ...(await this.academicSources(userId, selected.id, selected.startDate)) }
      : null
  }
}
