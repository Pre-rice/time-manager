import { tool } from 'ai'
import { z } from 'zod'
import { formatBusinessDate, shiftBusinessDate, type BusinessDate } from '@tm/shared'
import { EventsService } from '../events.js'
import { TasksService } from '../tasks.js'
import { GoalsService } from '../goals.js'
import { SemestersService } from '../semesters.js'
import { ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { createAutomationReadTools } from './automationQueries.js'

const dateWindow = z.strictObject({
  startDate: z.iso.date().describe('业务日期起点，包含，YYYY-MM-DD'),
  endDate: z.iso.date().describe('业务日期终点，不包含，YYYY-MM-DD'),
})
const pageInput = {
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('续查时使用上一页的nextOffset，首次省略'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('每页最多条数，默认50；还受字符预算限制'),
}

/** 不裁字段；页大小同时受条数与字符预算限制，未返回的记录明确交给下一页。 */
function takePage<T>(
  items: T[],
  input: { offset?: number | undefined; limit?: number | undefined },
) {
  const offset = input.offset ?? 0
  if (offset > items.length)
    throw new ValidationError('分页起点超过结果总数，请从第一页重新查询', {
      offset,
      total: items.length,
    })
  const page = items.slice(offset, offset + (input.limit ?? 50))
  while (JSON.stringify(page).length > 22_000) {
    if (page.length === 1)
      throw new ValidationError('单条查询结果超过字符预算，请缩小条件或按id读取必要详情', {
        offset,
      })
    page.pop()
  }
  const next = offset + page.length
  return { items: page, offset, total: items.length, nextOffset: next < items.length ? next : null }
}

function parseDate(value: string): BusinessDate {
  const date = new Date(`${value}T00:00:00Z`)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

export function agentDateContext(deps: AppDeps, now: Date) {
  const today = deps.tz.businessDate(now)
  const weekday = new Date(`${formatBusinessDate(today)}T00:00:00Z`).getUTCDay()
  const monday = shiftBusinessDate(today, -((weekday + 6) % 7))
  const range = (start: BusinessDate, days: number) => ({
    startDate: formatBusinessDate(start),
    endDate: formatBusinessDate(shiftBusinessDate(start, days)),
  })
  return {
    receivedAt: now.toISOString(),
    timezone: deps.tz.tzid,
    businessDate: formatBusinessDate(today),
    weekday,
    ranges: {
      today: range(today, 1),
      tomorrow: range(shiftBusinessDate(today, 1), 1),
      thisWeek: range(monday, 7),
      nextWeek: range(shiftBusinessDate(monday, 7), 7),
    },
  }
}

/** 日期转UTC只经共享时区模块；窗口过大时明确拒绝，不截断冒充完整查询。 */
function resolveWindow(deps: AppDeps, dates: z.infer<typeof dateWindow>, maxDays = 366) {
  const from = deps.tz.businessDayRange(parseDate(dates.startDate)).start
  const to = deps.tz.businessDayRange(parseDate(dates.endDate)).start
  const days =
    (Date.parse(`${dates.endDate}T00:00:00Z`) - Date.parse(`${dates.startDate}T00:00:00Z`)) /
    86_400_000
  if (days <= 0 || days > maxDays)
    throw new ValidationError(`查询区间须为1至${maxDays}天，请缩小范围`, dates)
  return { from, to, days }
}

/** 用户身份在服务端闭包内绑定，模型没有传入或更换 userId 的参数。 */
export function createReadTools(
  deps: AppDeps,
  userId: string,
  now: Date,
  assertActive: () => void,
) {
  const events = new EventsService(deps)
  const tasks = new TasksService(deps)
  let executed = 0
  const read = async <T>(work: () => Promise<T>): Promise<T> => {
    assertActive()
    if (++executed > 16) throw new ValidationError('达到本次16次工具调用限制，请缩小查询范围', null)
    const result = await work()
    assertActive()
    if (JSON.stringify(result).length > 24_000) {
      throw new ValidationError('工具结果超过24000字符，请缩小查询范围；本次未返回截断结果', null)
    }
    return result
  }
  return {
    ...createAutomationReadTools(deps, userId, read),
    get_context: tool({
      description:
        '获取接收消息时的真实业务日期、时区、今天/明天/本周/下周范围及真实学期。普通日期范围已在本轮上下文提供，仅需真实学期或教学周时调用。普通周从周一开始，教学周从学期数据中的周日开始。',
      inputSchema: z.strictObject({}),
      execute: () =>
        read(async () => ({
          ...agentDateContext(deps, now),
          semester: await new SemestersService(deps).get(userId),
        })),
    }),
    list_events: tool({
      description:
        '按业务日期区间分页查询日程实际发生，含重复、单次调整、取消和准备。最多366天，startDate包含、endDate不包含。返回精简字段，修改用sourceEventId和recurrenceAt；说明及重复规则用get_event读取。nextOffset非空须继续翻页，未读完不能声称完整。',
      inputSchema: dateWindow.extend({
        titleContains: z.string().min(1).max(500).optional(),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          const result = await events.listInstancesDetailed(userId, resolveWindow(deps, input))
          if (result.staleExceptionIds.length > 0) {
            throw new ValidationError('查询发现失配的重复日程例外，须先核对这些记录', {
              ids: result.staleExceptionIds,
            })
          }
          const { items: instances, ...page } = takePage(
            result.instances
              .filter(
                (i) => input.titleContains === undefined || i.title.includes(input.titleContains),
              )
              .map((i) => ({
                sourceEventId: i.sourceEventId,
                recurrenceAt: i.recurrenceAt,
                title: i.title,
                startAt: i.startAt,
                durationMin: i.durationMin,
                type: i.type,
                isAllDay: i.isAllDay,
                isImportant: i.isImportant,
                cancelled: i.cancelled,
                isRecurring: i.rrule !== null,
                ...(i.exceptionId ? { exceptionId: i.exceptionId } : {}),
                ...(i.location ? { location: i.location } : {}),
                ...(i.parentEventId ? { parentEventId: i.parentEventId } : {}),
                ...(i.parentTaskId ? { parentTaskId: i.parentTaskId } : {}),
                ...(i.forOccurrenceAt ? { forOccurrenceAt: i.forOccurrenceAt } : {}),
              })),
            input,
          )
          return { ...input, ...page, instances }
        }),
    }),
    get_event: tool({
      description:
        '使用查询得到的真实id读取源日程、系列或例外记录，包括重复规则与准备父关联。无权或不存在即报错。',
      inputSchema: z.strictObject({ id: z.uuid() }),
      execute: ({ id }) => read(() => events.getRow(userId, id)),
    }),
    list_tasks: tool({
      description:
        '分页查询真实待办、状态及截止时间。查询学校作业用source=elearning，仅返回学校仍可见的作业；用户排除过期项时用excludeOverdue=true。返回真实id；需旧值或说明时再用get_task。nextOffset非空须继续翻页。',
      inputSchema: z.strictObject({
        titleContains: z.string().min(1).max(500).optional(),
        status: z.enum(['open', 'all']),
        source: z.literal('elearning').optional(),
        excludeOverdue: z.boolean().optional(),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          const matches = (await tasks.list(userId, input.status))
            .filter(
              (t) =>
                (input.titleContains === undefined || t.title.includes(input.titleContains)) &&
                (!input.source || (t.source === input.source && !t.missingFromSource)) &&
                (!input.excludeOverdue || t.deadline === null || Date.parse(t.deadline) >= +now),
            )
            .map(({ id, title, deadline, status, isImportant, source, externalId }) => ({
              id,
              title,
              deadline,
              status,
              isImportant,
              source,
              externalId,
            }))
          const { items: tasksPage, ...page } = takePage(matches, input)
          return { ...input, ...page, tasks: tasksPage }
        }),
    }),
    get_task: tool({
      description: '读取真实待办完整字段和版本，修改、完成、恢复或删除前使用。',
      inputSchema: z.strictObject({ id: z.uuid() }),
      execute: ({ id }) => read(() => tasks.getRow(userId, id)),
    }),
    list_goals: tool({
      description:
        '分页查询长期目标及实际计量值，无目标值时不计算百分比。修改前用get_goal取得完整值。',
      inputSchema: z.strictObject({
        titleContains: z.string().min(1).max(500).optional(),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          const matches = (await new GoalsService(deps).list(userId)).filter(
            (row) => input.titleContains === undefined || row.title.includes(input.titleContains),
          )
          const { items, ...page } = takePage(
            matches.map(({ description: _, ...row }) => row),
            input,
          )
          return { goals: items, ...page }
        }),
    }),
    get_goal: tool({
      description: '读取真实目标完整字段与当前进度，修改或增加进度前使用。',
      inputSchema: z.strictObject({ id: z.uuid() }),
      execute: ({ id }) => read(() => new GoalsService(deps).getRow(userId, id)),
    }),
    find_free_time: tool({
      description:
        '按最多366天的真实日程计算空档，取消项不占用。每天仅检查用户指定的起止分钟（0为00:00，1440为次日00:00）。分页返回可容纳所需时长的空闲区间，代码不自行选偏好；nextOffset非空须继续翻页。',
      inputSchema: dateWindow.extend({
        earliestMinute: z.number().int().min(0).max(1439),
        latestMinute: z.number().int().min(1).max(1440),
        durationMin: z.number().int().positive().max(1440),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          if (input.latestMinute <= input.earliestMinute)
            throw new ValidationError('每天可用时段的终点必须晚于起点', input)
          const window = resolveWindow(deps, input)
          const busy = (await events.listBusyWindows(userId, window))
            .map((i) => ({
              start: i.startAt.getTime(),
              end: i.startAt.getTime() + i.durationMin * 60_000,
            }))
            .sort((a, b) => a.start - b.start)
          const gaps: { startAt: string; endAt: string }[] = []
          const addGap = (start: number, end: number) => {
            if (end - start >= input.durationMin * 60_000)
              gaps.push({
                startAt: new Date(start).toISOString(),
                endAt: new Date(end).toISOString(),
              })
          }
          for (let day = 0; day < window.days; day++) {
            const { start, end } = deps.tz.businessDayRange(
              shiftBusinessDate(parseDate(input.startDate), day),
            )
            if (!deps.tz.isFixedOffsetZone(start, end))
              throw new ValidationError('查询日存在夏令时切换，请明确该日的实际可用时刻', input)
            let cursor = start.getTime() + input.earliestMinute * 60_000
            const limit = start.getTime() + input.latestMinute * 60_000
            for (const block of busy) {
              if (block.end <= cursor) continue
              if (block.start >= limit) break
              addGap(cursor, Math.min(block.start, limit))
              cursor = Math.max(cursor, block.end)
              if (cursor >= limit) break
            }
            addGap(cursor, limit)
          }
          const { items, ...page } = takePage(gaps, input)
          return { ...input, timezone: deps.tz.tzid, ...page, gaps: items }
        }),
    }),
  }
}
