import { randomUUID } from 'node:crypto'
import { tool, zodSchema } from 'ai'
import { z } from 'zod'
import {
  createEventRequestSchema,
  updateEventRequestSchema,
  occurrencePatchRequestSchema,
  createTaskRequestSchema,
  updateTaskRequestSchema,
  createGoalRequestSchema,
  updateGoalRequestSchema,
  type ItemCommand,
} from '@tm/shared/contracts'
import { createBusinessTimeZone } from '@tm/shared'
import type { AppDeps } from '../../types.js'
import { ValidationError } from '../../lib/errors.js'
import { loadItemPlan } from '../items/store.js'
import { describePlan } from './preview.js'

const itemIdSchema = z.uuid()
const recurrenceSchema = z.strictObject({
  frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']),
  interval: z.number().int().min(1).max(366).optional(),
  weekdays: z
    .array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']))
    .min(1)
    .max(7)
    .optional(),
  count: z.number().int().min(1).max(1000).optional(),
  untilDate: z.iso.date().optional(),
  excludeDates: z.array(z.iso.date()).max(366).optional(),
  additionalStarts: z.array(z.iso.datetime()).max(100).optional(),
})
const reference = z
  .string()
  .min(1)
  .max(100)
  .describe('已有对象用真实 UUID；本清单新建的对象用其 key')
const createInput = createEventRequestSchema
  .omit({ rrule: true, parentEventId: true, parentTaskId: true })
  .extend({
    recurrence: recurrenceSchema.nullish(),
    parentEventId: reference.nullish(),
    parentTaskId: reference.nullish(),
  })
  .strict()
const updateInput = updateEventRequestSchema
  .omit({ rrule: true, clientUpdatedAt: true })
  .extend({ recurrence: recurrenceSchema.nullable().optional() })
  .strict()
const intentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('create'),
    key: z.string().min(1).max(100),
    input: createInput,
  }),
  z.strictObject({ kind: z.literal('update'), id: itemIdSchema, input: updateInput }),
  z.strictObject({ kind: z.literal('delete'), id: itemIdSchema }),
  z.strictObject({
    kind: z.literal('patch_occurrence'),
    id: itemIdSchema,
    input: occurrencePatchRequestSchema.omit({ clientUpdatedAt: true }).strict(),
  }),
  z.strictObject({
    kind: z.literal('reset_occurrence'),
    id: itemIdSchema,
    recurrenceAt: z.iso.datetime(),
  }),
])
const itemIntentSchema = z.union([
  ...intentSchema.options.map((schema) => schema.extend({ entity: z.literal('event').optional() })),
  z.strictObject({
    entity: z.literal('task'),
    kind: z.literal('create'),
    key: z.string().min(1).max(100),
    input: createTaskRequestSchema.strict(),
  }),
  z.strictObject({
    entity: z.literal('task'),
    kind: z.literal('update'),
    id: itemIdSchema,
    input: updateTaskRequestSchema.omit({ clientUpdatedAt: true }).strict(),
  }),
  z.strictObject({ entity: z.literal('task'), kind: z.literal('delete'), id: itemIdSchema }),
  z.strictObject({
    entity: z.literal('goal'),
    kind: z.literal('create'),
    key: z.string().min(1).max(100),
    input: createGoalRequestSchema.strict(),
  }),
  z.strictObject({
    entity: z.literal('goal'),
    kind: z.literal('update'),
    id: itemIdSchema,
    input: updateGoalRequestSchema
      .omit({ clientUpdatedAt: true })
      .extend({
        progressDelta: z
          .number()
          .int()
          .optional()
          .describe('按真实当前值增加的进度，与currentValue二选一'),
      })
      .strict(),
  }),
  z.strictObject({ entity: z.literal('goal'), kind: z.literal('delete'), id: itemIdSchema }),
])

function calendarDate(value: string) {
  const [year, month, day] = value.split('-').map(Number)
  return { year: year!, month: month!, day: day! }
}
const ical = (value: Date) =>
  value
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')

/** 模型只给结构化意图，时区、截止日及 EXDATE 由代码构造。 */
export function buildAgentRecurrence(
  input: z.infer<typeof recurrenceSchema>,
  startAt: string | null,
  tzid: string,
): string {
  if (!startAt) throw new ValidationError('重复日程必须有开始时间', {})
  if (input.count !== undefined && input.untilDate !== undefined)
    throw new ValidationError('次数和结束日期请只给一种', {})
  const tz = createBusinessTimeZone(tzid)
  const start = new Date(startAt)
  const parts = [`FREQ=${input.frequency}`, `INTERVAL=${input.interval ?? 1}`]
  if (input.weekdays) parts.push(`BYDAY=${[...new Set(input.weekdays)].join(',')}`)
  if (input.count !== undefined) parts.push(`COUNT=${input.count}`)
  if (input.untilDate !== undefined) {
    const end = tz.businessDayRange(calendarDate(input.untilDate)).end
    if (+end <= +start) throw new ValidationError('重复结束日期早于开始日期', {})
    parts.push(`UNTIL=${ical(new Date(+end - 1000))}`)
  }
  const lines = [`RRULE:${parts.join(';')}`]
  if (input.additionalStarts?.length)
    lines.push(`RDATE:${input.additionalStarts.map((value) => ical(new Date(value))).join(',')}`)
  if (input.excludeDates?.length) {
    const clock = tz.toBusinessDateTime(start)
    const wallMs = (clock.hour * 3600 + clock.minute * 60 + clock.second) * 1000
    lines.push(
      `EXDATE:${input.excludeDates
        .map((value) => {
          const range = tz.businessDayRange(calendarDate(value))
          if (+range.end - +range.start !== 86_400_000)
            throw new ValidationError('排除日期存在夏令时切换，不能按固定偏移生成', { date: value })
          return ical(new Date(+range.start + wallMs))
        })
        .join(',')}`,
    )
  }
  return lines.join('\n')
}

export function createWriteTools(
  deps: AppDeps,
  userId: string,
  setPlan: (commands: ItemCommand[], intent: 'preview' | 'execute') => void,
  assertActive: () => void,
) {
  return {
    set_event_plan: tool({
      description:
        '统一提供本轮全部日程(event)、待办(task)、目标(goal)变更，先校验预览，不写库。entity标明类型，历史省略表示event。修正时提供完整清单替代旧方案。父待办或日程先创建，准备用parentTaskId或parentEventId引用其key。旧对象先读取真实id。待办完成用status=done，恢复用todo。目标增量用progressDelta，由代码按真实基线算总数，不与currentValue同时给。单次取消用patch_occurrence cancelled=true，恢复false，撤销调整用reset_occurrence。仅改钟点不要给recurrence。',
      inputSchema: zodSchema(
        z.strictObject({
          intent: z
            .enum(['preview', 'execute'])
            .describe('用户只要方案或建议时必须为preview；明确要求保存才用execute'),
          actions: z.array(itemIntentSchema).min(1).max(30),
        }),
        { useReferences: true },
      ),
      execute: async ({ actions, intent }) => {
        assertActive()
        const { plan } = await loadItemPlan(deps, userId)
        const refs = new Map<string, string>()
        const commands: ItemCommand[] = []
        for (const action of actions) {
          let command: ItemCommand
          if (action.entity === 'task' || action.entity === 'goal') {
            if (action.kind === 'create') {
              if (refs.has(action.key))
                throw new ValidationError('新建 key 重复', { key: action.key })
              const id = randomUUID()
              refs.set(action.key, id)
              command =
                action.entity === 'task'
                  ? { entity: 'task', kind: 'create', id, input: action.input }
                  : { entity: 'goal', kind: 'create', id, input: action.input }
            } else {
              const current = plan.getItem(action.entity, action.id)
              const clientUpdatedAt = current.updatedAt.toISOString()
              if (action.kind === 'delete') command = { ...action, clientUpdatedAt }
              else if (action.entity === 'task')
                command = { ...action, input: { ...action.input, clientUpdatedAt } }
              else {
                const { progressDelta, ...fields } = action.input
                if (progressDelta !== undefined && fields.currentValue !== undefined)
                  throw new ValidationError('增量和当前总值只能给一种', {})
                if (!('currentValue' in current)) throw new ValidationError('目标类型不匹配', {})
                command = {
                  ...action,
                  input: {
                    ...fields,
                    ...(progressDelta === undefined
                      ? {}
                      : { currentValue: current.currentValue + progressDelta }),
                    clientUpdatedAt,
                  },
                }
              }
            }
            plan.apply(command)
            commands.push(command)
            continue
          }
          if (action.kind === 'create') {
            if (refs.has(action.key))
              throw new ValidationError('新建 key 重复', { key: action.key })
            const id = randomUUID()
            refs.set(action.key, id)
            const { recurrence, ...input } = action.input
            command = {
              kind: 'create',
              id,
              input: {
                ...input,
                parentEventId: input.parentEventId
                  ? (refs.get(input.parentEventId) ?? input.parentEventId)
                  : null,
                parentTaskId: input.parentTaskId
                  ? (refs.get(input.parentTaskId) ?? input.parentTaskId)
                  : null,
                rrule: recurrence
                  ? buildAgentRecurrence(
                      recurrence,
                      input.startAt ?? null,
                      input.tzid ?? deps.tz.tzid,
                    )
                  : null,
              },
            }
          } else {
            const row = plan.get(action.id)
            const baseline = row.updatedAt.toISOString()
            if (action.kind === 'update') {
              const { recurrence, ...input } = action.input
              command = {
                kind: 'update',
                id: action.id,
                input: {
                  ...input,
                  clientUpdatedAt: baseline,
                  ...(recurrence === undefined
                    ? {}
                    : {
                        rrule:
                          recurrence === null
                            ? null
                            : buildAgentRecurrence(
                                recurrence,
                                input.startAt ?? row.startAt?.toISOString() ?? null,
                                input.tzid ?? row.tzid,
                              ),
                      }),
                },
              }
            } else if (action.kind === 'delete')
              command = { kind: 'delete', id: action.id, clientUpdatedAt: baseline }
            else if (action.kind === 'reset_occurrence')
              command = {
                kind: action.kind,
                id: action.id,
                input: { recurrenceAt: action.recurrenceAt, clientUpdatedAt: baseline },
              }
            else
              command = {
                kind: 'patch_occurrence',
                id: action.id,
                input: { ...action.input, clientUpdatedAt: baseline },
              }
          }
          plan.apply(command)
          commands.push(command)
        }
        plan.assertRelatedOccurrences()
        const preview = describePlan(plan)
        assertActive()
        setPlan(commands, intent)
        return { saved: false, preview }
      },
    }),
  }
}
