/**
 * 待办服务。
 *
 * 与日程服务的三处**刻意不同**：
 *
 * | 项 | 日程 | 待办 |
 * |---|---|---|
 * | 时间 | 必填成对（有 start 就有 duration） | `deadline` **可空**，没有 DDL 的只出现在列表里 |
 * | 默认查询 | 按区间 | 默认只取**未结束**的（`todo` + `in_progress`） |
 * | 排序 | 按开始时刻 | 按 DDL 升序，**无 DDL 的排最后** |
 *
 * 「无 DDL 的排最后」是刻意排序而不是过滤：旧项目用 `catch (_) => []`
 * 把「网络失败」和「没有数据」变成同一件事（见 `docs/架构复核.md`）；
 * 这里同构的错误是把「没有 DDL」和「不重要」变成同一件事 ——
 * 它们在界面上有各自的位置（待办页第四段），所以必须能被区分。
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { tasks } from '../db/schema.js'
import {
  type CreateTaskRequest,
  type TaskRow,
  type UpdateTaskRequest,
} from '@tm/shared/contracts'
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js'
import { versionMatches } from '../lib/version.js'
import { toTaskRow } from './mappers.js'
import type { AppDeps } from '../types.js'
import type { Database } from '../db/client.js'

/** `GET /tasks?status=` 的取值。`open` = 未结束的（`todo` + `in_progress`） */
export type TaskListFilter =
  | 'todo'
  | 'in_progress'
  | 'done'
  | 'cancelled'
  | 'missed'
  | 'all'
  | 'open'

/** 未结束的状态 —— `open` 与契约里的默认值用它 */
const OPEN_STATUSES = ['todo', 'in_progress'] as const

export class TasksService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  /**
   * 列表。
   *
   * 排序规则：`deadline` 升序、**`NULL` 排最后**，同 DDL 时按 `created_at` 升序
   * （保证同一份数据每次返回的顺序一致，否则客户端缓存会反复失效）。
   */
  async list(userId: string, filter: TaskListFilter): Promise<TaskRow[]> {
    const statusCondition =
      filter === 'all'
        ? undefined
        : filter === 'open'
          ? inArray(tasks.status, [...OPEN_STATUSES])
          : eq(tasks.status, filter)

    const rows = await this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.userId, userId), isNull(tasks.deletedAt), statusCondition))
      // 无 DDL 的（deadline is null）排最后 —— **显式**写 NULLS LAST，不依赖数据库默认值：
      // Postgres 默认 ASC 就是 NULLS LAST，但那是设置，
      // 一旦被改成 `default_null_ordering`，界面上「先做什么」的顺序就悄悄变了。
      .orderBy(sql`${tasks.deadline} asc nulls last`, asc(tasks.createdAt))

    return rows.map(toTaskRow)
  }

  async getRow(userId: string, id: string): Promise<TaskRow> {
    const rows = await this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId), isNull(tasks.deletedAt)))
      .limit(1)

    const row = rows[0]
    if (row === undefined) throw new NotFoundError('待办', id)
    return toTaskRow(row)
  }

  /**
   * 新建。**只敲标题就能存**是默认路径（见 `docs/视图与交互设计.md` §4.2），
   * 所以除标题外全部可选；`deadline` 缺省即「没有 DDL」，
   * **不补一个今天的日期** —— 那是最典型的「造值」。
   */
  async create(userId: string, input: CreateTaskRequest): Promise<TaskRow> {
    const inserted = await this.db
      .insert(tasks)
      .values({
        userId,
        title: input.title,
        description: input.description ?? null,
        location: input.location ?? null,
        deadline: parseNullableDate(input.deadline ?? null),
        isImportant: input.isImportant ?? false,
        status: input.status ?? 'todo',
        source: 'manual',
      })
      .returning()

    const row = inserted[0]
    if (row === undefined) throw new Error('新建待办：returning() 没有返回行（这不该发生）')
    return toTaskRow(row)
  }

  /**
   * 修改。冲突检测与日程同源：基线与写入在**同一条 UPDATE** 里，
   * 影响 0 行时再查一次区分 404 / 409。
   *
   * `source` / `externalId` / `userModified` 不可通过接口修改（抓取模块的内部状态）。
   */
  async update(userId: string, id: string, input: UpdateTaskRequest): Promise<TaskRow> {
    const patch: Record<string, unknown> = {}
    if (input.title !== undefined) patch['title'] = input.title
    if (input.description !== undefined) patch['description'] = input.description
    if (input.location !== undefined) patch['location'] = input.location
    if (input.deadline !== undefined) patch['deadline'] = parseNullableDate(input.deadline)
    if (input.isImportant !== undefined) patch['isImportant'] = input.isImportant
    if (input.status !== undefined) patch['status'] = input.status

    if (Object.keys(patch).length === 0) {
      throw new ValidationError('修改请求里没有任何可改字段', {
        allowed: ['title', 'description', 'location', 'deadline', 'isImportant', 'status'],
        notAllowed: ['source', 'externalId', 'userModified'],
      })
    }

    const current = await this.getRow(userId, id)
    if (current.source !== 'manual') patch['userModified'] = true

    const updated = await this.db
      .update(tasks)
      .set(patch)
      .where(
        and(
          eq(tasks.id, id),
          eq(tasks.userId, userId),
          isNull(tasks.deletedAt),
          // 用 versionMatches 而不是等值：Postgres 微秒 vs JSON 毫秒的精度陷阱，
          // 见 src/lib/version.ts。三个服务共用同一份实现，避免只有一处被修好。
          versionMatches(tasks.updatedAt, input.clientUpdatedAt),
        ),
      )
      .returning()

    const row = updated[0]
    if (row !== undefined) return toTaskRow(row)
    return this.raiseConflictOrNotFound(userId, id, input.clientUpdatedAt)
  }

  /**
   * 软删除。
   *
   * **重复删除 / 删除不存在 / 不属于自己 → 一律 404**（已定案，见 `docs/契约基线.md` §2.1）。
   * 三者用同一个响应，是为了不泄露「这条记录曾经存在过」；
   * 而只有 `updated_at` 不匹配（记录确实还在）才是 409 并发冲突。
   */
  async softDelete(userId: string, id: string, clientUpdatedAt: string): Promise<TaskRow> {
    const updated = await this.db
      .update(tasks)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(tasks.id, id),
          eq(tasks.userId, userId),
          isNull(tasks.deletedAt),
          versionMatches(tasks.updatedAt, clientUpdatedAt),
        ),
      )
      .returning()

    const row = updated[0]
    if (row !== undefined) return toTaskRow(row)
    return this.raiseConflictOrNotFound(userId, id, clientUpdatedAt)
  }

  private async raiseConflictOrNotFound(
    userId: string,
    id: string,
    clientUpdatedAt: string,
  ): Promise<never> {
    // 不带 alive()：要能区分「记录在但版本变了」与「记录不存在 / 已删除」
    const rows = await this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.userId, userId)))
      .limit(1)

    const row = rows[0]
    if (row === undefined || row.deletedAt !== null) throw new NotFoundError('待办', id)

    throw new ConflictError(
      '这条待办已在别处被修改，你的改动没有保存',
      clientUpdatedAt,
      row.updatedAt.toISOString(),
      toTaskRow(row),
    )
  }
}

/** 契约里时间是 ISO 字符串，库里是 `Date`。这是两者之间唯一的转换点 */
function parseNullableDate(value: string | null): Date | null {
  return value === null ? null : new Date(value)
}
