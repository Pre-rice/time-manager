import {
  createTaskRequestSchema,
  createGoalRequestSchema,
  updateTaskRequestSchema,
  updateGoalRequestSchema,
  type CreateTaskRequest,
  type CreateGoalRequest,
  type UpdateTaskRequest,
  type UpdateGoalRequest,
} from '@tm/shared/contracts'
import { ValidationError } from '../../lib/errors.js'

export function taskValues(input: CreateTaskRequest) {
  const value = createTaskRequestSchema.parse(input)
  return {
    title: value.title,
    description: value.description ?? null,
    location: value.location ?? null,
    deadline: value.deadline ? new Date(value.deadline) : null,
    isImportant: value.isImportant ?? false,
    status: value.status ?? 'todo',
  }
}
export function taskPatch(input: UpdateTaskRequest) {
  const { clientUpdatedAt: _, deadline, ...fields } = updateTaskRequestSchema.parse(input)
  const patch: Record<string, unknown> = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  )
  if (deadline !== undefined) patch['deadline'] = deadline === null ? null : new Date(deadline)
  if (!Object.keys(patch).length) throw new ValidationError('修改请求里没有任何可改字段', {})
  return patch
}
export function assertProgress(
  targetValue: number | null,
  currentValue: number,
  unit: string | null,
) {
  if (targetValue === null && unit !== null)
    throw new ValidationError('没有目标值时不能填单位', { targetValue, unit })
  if (targetValue !== null && targetValue <= 0)
    throw new ValidationError('目标值必须大于 0（要「不衡量」就不要给目标值）', { targetValue })
  if (currentValue < 0) throw new ValidationError('当前进度不能为负数', { currentValue })
}
export function goalValues(input: CreateGoalRequest) {
  const value = createGoalRequestSchema.parse(input)
  const row = {
    title: value.title,
    description: value.description ?? null,
    targetValue: value.targetValue ?? null,
    currentValue: value.currentValue ?? 0,
    unit: value.unit ?? null,
  }
  assertProgress(row.targetValue, row.currentValue, row.unit)
  return row
}
export function goalPatch(input: UpdateGoalRequest) {
  const { clientUpdatedAt: _, ...fields } = updateGoalRequestSchema.parse(input)
  const patch = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  )
  if (!Object.keys(patch).length) throw new ValidationError('修改请求里没有任何可改字段', {})
  return patch
}
