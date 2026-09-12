/**
 * 长期目标服务。
 *
 * 这一块最简，但有两条必须说清楚的语义：
 *
 * 1. **`targetValue` 可以为 `null`** —— 表示「不按数值衡量」（只想记一件事做没做）。
 *    此时界面**不得**画进度条，也不得把 `currentValue` 当百分比：
 *    用 `currentValue / 0` 算出 `Infinity` 再显示成 100% 是典型的造数据。
 * 2. **`currentValue` 可以超过 `targetValue`** —— 超量完成是真实情况，
 *    这里**不夹取到 100%**（夹取会掩盖「其实做了 120%」这个事实）。
 *    界面自己决定怎么表达，服务端不替它撒谎。
 */
import { and, asc, eq, isNull } from 'drizzle-orm'
import { goals } from '../db/schema.js'
import {
  type CreateGoalRequest,
  type GoalRow,
  type UpdateGoalRequest,
} from '@tm/shared/contracts'
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js'
import { versionMatches } from '../lib/version.js'
import { toGoalRow } from './mappers.js'
import type { AppDeps } from '../types.js'
import type { Database } from '../db/client.js'

export class GoalsService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  /** 列表。按创建时间升序 —— 先定的目标排在上面（目标数量天然很少，不分页） */
  async list(userId: string): Promise<GoalRow[]> {
    const rows = await this.db
      .select()
      .from(goals)
      .where(and(eq(goals.userId, userId), isNull(goals.deletedAt)))
      .orderBy(asc(goals.createdAt))

    return rows.map(toGoalRow)
  }

  async getRow(userId: string, id: string): Promise<GoalRow> {
    const rows = await this.db
      .select()
      .from(goals)
      .where(and(eq(goals.id, id), eq(goals.userId, userId), isNull(goals.deletedAt)))
      .limit(1)

    const row = rows[0]
    if (row === undefined) throw new NotFoundError('目标', id)
    return toGoalRow(row)
  }

  async create(userId: string, input: CreateGoalRequest): Promise<GoalRow> {
    const targetValue = input.targetValue ?? null
    const currentValue = input.currentValue ?? 0
    const unit = input.unit ?? null
    assertProgress(targetValue, currentValue, unit)

    const inserted = await this.db
      .insert(goals)
      .values({
        userId,
        title: input.title,
        description: input.description ?? null,
        targetValue,
        currentValue,
        unit,
      })
      .returning()

    const row = inserted[0]
    if (row === undefined) throw new Error('新建目标：returning() 没有返回行（这不该发生）')
    return toGoalRow(row)
  }

  async update(userId: string, id: string, input: UpdateGoalRequest): Promise<GoalRow> {
    const current = await this.getRow(userId, id)

    const patch: Record<string, unknown> = {}
    if (input.title !== undefined) patch['title'] = input.title
    if (input.description !== undefined) patch['description'] = input.description
    if (input.targetValue !== undefined) patch['targetValue'] = input.targetValue
    if (input.currentValue !== undefined) patch['currentValue'] = input.currentValue
    if (input.unit !== undefined) patch['unit'] = input.unit

    if (Object.keys(patch).length === 0) {
      throw new ValidationError('修改请求里没有任何可改字段', {
        allowed: ['title', 'description', 'targetValue', 'currentValue', 'unit'],
      })
    }

    // 合并后的**结果状态**要重新校验：只把 targetValue 清空而 unit 还留着，
    // 会出现「有单位却没有目标值」的组合 —— 与新建时是同一套规则。
    assertProgress(
      input.targetValue !== undefined ? input.targetValue : current.targetValue,
      input.currentValue !== undefined ? input.currentValue : current.currentValue,
      input.unit !== undefined ? input.unit : current.unit,
    )

    const updated = await this.db
      .update(goals)
      .set(patch)
      .where(
        and(
          eq(goals.id, id),
          eq(goals.userId, userId),
          isNull(goals.deletedAt),
          // 精度陷阱见 src/lib/version.ts；三个服务共用同一份实现
          versionMatches(goals.updatedAt, input.clientUpdatedAt),
        ),
      )
      .returning()

    const row = updated[0]
    if (row !== undefined) return toGoalRow(row)
    return this.raiseConflictOrNotFound(userId, id, input.clientUpdatedAt)
  }

  /** 软删除。重复删除 / 不存在 → 一律 404（与日程、待办同一口径） */
  async softDelete(userId: string, id: string, clientUpdatedAt: string): Promise<GoalRow> {
    const updated = await this.db
      .update(goals)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(goals.id, id),
          eq(goals.userId, userId),
          isNull(goals.deletedAt),
          versionMatches(goals.updatedAt, clientUpdatedAt),
        ),
      )
      .returning()

    const row = updated[0]
    if (row !== undefined) return toGoalRow(row)
    return this.raiseConflictOrNotFound(userId, id, clientUpdatedAt)
  }

  private async raiseConflictOrNotFound(
    userId: string,
    id: string,
    clientUpdatedAt: string,
  ): Promise<never> {
    const rows = await this.db
      .select()
      .from(goals)
      .where(and(eq(goals.id, id), eq(goals.userId, userId)))
      .limit(1)

    const row = rows[0]
    if (row === undefined || row.deletedAt !== null) throw new NotFoundError('目标', id)

    throw new ConflictError(
      '这个目标已在别处被修改，你的改动没有保存',
      clientUpdatedAt,
      row.updatedAt.toISOString(),
      toGoalRow(row),
    )
  }
}

/**
 * 进度的内部一致性校验。
 *
 * 唯一一条硬规则：**有 `unit` 却没 `targetValue` 是矛盾配置** ——
 * 单位是给目标值用的（「跑 20 次」的「次」），没有目标值时它无处可挂。
 * 允许它存下来会让界面拿到一个无法解释的字段。
 */
function assertProgress(
  targetValue: number | null,
  currentValue: number,
  unit: string | null,
): void {
  if (targetValue === null && unit !== null) {
    throw new ValidationError('没有目标值时不能填单位', { targetValue, unit })
  }
  if (targetValue !== null && targetValue <= 0) {
    throw new ValidationError('目标值必须大于 0（要「不衡量」就不要给目标值）', { targetValue })
  }
  if (currentValue < 0) {
    throw new ValidationError('当前进度不能为负数', { currentValue })
  }
}
