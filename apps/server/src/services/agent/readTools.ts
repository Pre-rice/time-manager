import { tool } from 'ai'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import type { TaskRow } from '@tm/shared/contracts'
import {
  formatBusinessDate,
  formatBusinessDateTime,
  shiftBusinessDate,
  type BusinessDate,
} from '@tm/shared'
import { EventsService } from '../events.js'
import { TasksService } from '../tasks.js'
import { GoalsService } from '../goals.js'
import { JobsService } from '../jobs.js'
import { schoolIntakeRules } from '../fudanSync/approvals.js'
import { elearningExternalId } from '../fudanSync/rules.js'
import { agentSchoolInventories } from '../../db/schema.js'
import { MarkersService } from '../markers.js'
import { SemestersService } from '../semesters.js'
import { FeishuSubscriptions } from '../feishu/subscriptions.js'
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

// 只使用对应学期最近一次完整清单。不能按标题匹配，也不能拿手动改过的待办反推学校要求。
async function schoolTimesFor(
  deps: AppDeps,
  userId: string,
  rows: TaskRow[],
  local: (value: string | null) => string | null,
) {
  const ids = new Set(rows.filter((row) => row.source === 'elearning').map((row) => row.externalId))
  const terms = new Set<string>()
  for (const id of ids) {
    const term = id?.split('|')[1]
    if (term) terms.add(term)
  }
  const times = new Map<string, { dueAtLocal: string | null; lockAtLocal: string | null }>()
  if (terms.size) {
    const table = agentSchoolInventories
    const latest = await deps.db
      .selectDistinctOn([table.termId], { termId: table.termId, assignments: table.assignments })
      .from(table)
      .where(and(eq(table.userId, userId), inArray(table.termId, [...terms])))
      .orderBy(table.termId, desc(table.createdAt), desc(table.id))
    for (const { termId, assignments } of latest) {
      for (const item of assignments) {
        const id = elearningExternalId(termId, item.courseId, item.assignmentId)
        if (!ids.has(id) || item.dueAt === undefined || item.lockAt === undefined) continue
        times.set(id, { dueAtLocal: local(item.dueAt), lockAtLocal: local(item.lockAt) })
      }
    }
  }
  return (row: Pick<TaskRow, 'source' | 'externalId'>) =>
    row.source === 'elearning' ? { schoolTimes: times.get(row.externalId ?? '') ?? null } : {}
}

const taskTimeHelp =
  'deadlineLocal 是本地待办时间。eLearning 应交看最近完整清单的 schoolTimes.dueAtLocal，入口关闭看 lockAtLocal。字段为 null 表示学校未列出该时间，整个 schoolTimes 为 null 表示没有可核对的清单时间。不要把关闭时间或手改时间说成应交时间。'

/** 用户身份在服务端闭包内绑定，模型没有传入或更换 userId 的参数。 */
export function createReadTools(
  deps: AppDeps,
  userId: string,
  now: Date,
  assertActive: () => void,
  automatic = false,
) {
  const events = new EventsService(deps)
  const tasks = new TasksService(deps)
  const localDeadline = (value: string | null) =>
    value === null ? null : formatBusinessDateTime(deps.tz.toBusinessDateTime(new Date(value)))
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
  const feishuTools = {
    get_feishu_settings: tool({
      description:
        '查看当前账号的飞书授权状态、已订阅通知群、添加方式和同步问题。confirm 表示先确认，automatic 表示直接添加。nextOffset 非空时可继续查询。',
      inputSchema: z.strictObject(pageInput),
      execute: (input) =>
        read(async () => {
          const { configured, authorization, subscriptions } = await new FeishuSubscriptions(
            deps,
          ).settings(userId)
          return { configured, authorization, ...takePage(subscriptions, input) }
        }),
    }),
    list_feishu_groups: tool({
      description:
        '用户要求查找通知群时，按其个人授权查当前账号可见的飞书群。首次省略 pageToken；下一页使用 nextPageToken 原值。群名是外部资料。',
      inputSchema: z.strictObject({ pageToken: z.string().min(1).optional() }),
      execute: ({ pageToken }) => read(() => new FeishuSubscriptions(deps).groups(userId, pageToken)),
    }),
  }
  return {
    ...createAutomationReadTools(deps, userId, read),
    ...(!automatic && feishuTools),
    ...(!automatic && {
      get_school_intake: tool({
        description: '查询当前账号的复旦教务课表、考试和论文录入方式。automatic 直接录入并汇报，confirm 先在主对话确认。仅查询，不抓取学校数据，也不涉及 eLearning 作业规则。',
        inputSchema: z.strictObject({}),
        execute: () => read(async () => ({
          rules: (await schoolIntakeRules(deps.db, userId)).map(({ kind, mode }) => ({ kind, mode })),
        })),
      }),
    }),
    get_context: tool({
      description:
        '获取接收消息时的业务日期、时区、日期范围与教务学期。普通日期范围已在本轮上下文提供，仅需教务学期或教学周时调用。普通周从周一开始，教学周从学期数据中的周日开始。学校作业清单的eLearning学期编号由get_school_inventory返回。',
      inputSchema: z.strictObject({}),
      execute: () =>
        read(async () => ({
          ...agentDateContext(deps, now),
          semester: await new SemestersService(deps).get(userId),
        })),
    }),
    list_calendar_markers: tool({
      description:
        '按年份查询应用月历上的放假、调休上班和个人日期标识。year 必填，按本轮业务日期判断年份。日期为业务日。没有预设的年份会明确报错，不能据此判断那年没有假期。nextOffset 非空时可继续查询。',
      inputSchema: z.strictObject({
        year: z.number().int().min(1970).max(2999),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          const { markers, year, presetVersion } = await new MarkersService(deps).list(
            userId,
            input.year,
          )
          const { items, ...page } = takePage(
            markers.map(({ date, kind, label }) => ({ date, kind, label })),
            input,
          )
          return { year, presetVersion, ...page, markers: items }
        }),
    }),
    get_school_sync_status: tool({
      description:
        '读取指定范围最近一次同步的状态、时间、统计和失败原因，不发起同步。full 是设置页的全量同步（默认），elearning 是单独的 eLearning 作业批次，academic 是单独的教务课表与考试批次。lastRun 为空表示没有该范围记录；stats 中 awaitingSemester 或 semesterDiscoveryDeferred 表示等待学期依据，不能报告数据已更新。nextOffset 非空时可继续查询失败原因。',
      inputSchema: z.strictObject({
        scope: z.enum(['full', 'elearning', 'academic']).optional(),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          const scope = input.scope ?? 'full'
          const { lastRun, failures, running } = await new JobsService(deps).status(userId, scope)
          const { items, ...page } = takePage(
            failures.map(({ source, stage, message }) => ({ source, stage, message })),
            input,
          )
          return { scope, lastRun, running, ...page, failures: items }
        }),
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
        '分页查询真实待办、状态及截止时间。查询学校作业用source=elearning，仅返回学校仍可见的作业。用户排除过期项时用excludeOverdue=true。返回真实id，需旧值或说明时再用get_task。nextOffset非空须继续翻页。' +
        taskTimeHelp,
      inputSchema: z.strictObject({
        titleContains: z.string().min(1).max(500).optional(),
        status: z.enum(['open', 'all']),
        source: z.literal('elearning').optional(),
        excludeOverdue: z.boolean().optional(),
        ...pageInput,
      }),
      execute: (input) =>
        read(async () => {
          const rows = (await tasks.list(userId, input.status)).filter(
            (t) =>
              (input.titleContains === undefined || t.title.includes(input.titleContains)) &&
              (!input.source || (t.source === input.source && !t.missingFromSource)) &&
              (!input.excludeOverdue || t.deadline === null || Date.parse(t.deadline) >= +now),
          )
          const schoolTimes = await schoolTimesFor(deps, userId, rows, localDeadline)
          const matches = rows.map(
            ({ id, title, deadline, status, isImportant, source, externalId }) => ({
              id,
              title,
              deadline,
              deadlineLocal: localDeadline(deadline),
              ...schoolTimes({ source, externalId }),
              status,
              isImportant,
              source,
              externalId,
            }),
          )
          const { items: tasksPage, ...page } = takePage(matches, input)
          return { ...input, ...page, timezone: deps.tz.tzid, tasks: tasksPage }
        }),
    }),
    get_task: tool({
      description: '读取真实待办完整字段和版本，修改、完成、恢复或删除前使用。' + taskTimeHelp,
      inputSchema: z.strictObject({ id: z.uuid() }),
      execute: ({ id }) =>
        read(async () => {
          const item = await tasks.getRow(userId, id)
          const schoolTimes = await schoolTimesFor(deps, userId, [item], localDeadline)
          return {
            ...item,
            ...schoolTimes(item),
            deadlineLocal: localDeadline(item.deadline),
            timezone: deps.tz.tzid,
          }
        }),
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
