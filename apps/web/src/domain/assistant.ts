import {
  agentPlanPreviewSchema,
  type AgentTask,
  type EventCommand,
  type EventOccurrence,
  type EventRow,
  type ItemCommand,
} from '@tm/shared/contracts'
import { occurrenceId } from '@tm/shared/contracts'
import type { EventFormValues } from '../components/EventForm.js'

/** 同一事项采用新修订后，旧草稿立即失效；迟到轮询也不能使它恢复。 */
export function supersedeWorkRevisions(tasks: AgentTask[]) {
  const revisions = new Map<string, number>()
  for (const task of tasks)
    if (task.workItemId)
      revisions.set(
        task.workItemId,
        Math.max(revisions.get(task.workItemId) ?? 0, task.workRevision ?? 1),
      )
  return tasks.map((task) =>
    task.workItemId && (task.workRevision ?? 1) < revisions.get(task.workItemId)!
      ? { ...task, superseded: true }
      : task,
  )
}

export function previewOf(task: AgentTask) {
  return itemPreviewOf(task).filter((item) => 'event' in item)
}
export function itemPreviewOf(task: AgentTask) {
  if (task.preview !== null) return task.preview
  const output = task.result?.tools.find((tool) => tool.name === 'set_event_plan')?.output
  return output === undefined ? [] : agentPlanPreviewSchema.parse(output).preview
}

/** 原位编辑替换所属命令，保留整轮其他事项及原有版本基线。 */
export function reviseItemCommand(commands: ItemCommand[], next: ItemCommand): ItemCommand[] {
  if (!('entity' in next) || next.kind !== 'update') throw new Error('事项编辑必须为明确类别的修改')
  const index = commands.findLastIndex(
    (command) => 'entity' in command && command.entity === next.entity && command.id === next.id,
  )
  if (index < 0) return [...commands, next]
  const original = commands[index]!
  if (!('entity' in original) || original.entity !== next.entity || original.kind === 'delete')
    throw new Error('这条事项不能编辑')
  const { clientUpdatedAt: _version, ...fields } = next.input
  // 同类别分支由共享契约再次严格校验；新建命令不携带修改版本字段。
  const input =
    original.kind === 'create'
      ? { ...original.input, ...fields }
      : { ...original.input, ...next.input, clientUpdatedAt: original.input.clientUpdatedAt }
  return commands.map((command, at) =>
    at === index ? ({ ...original, input } as ItemCommand) : command,
  )
}

/** 每次工具按真实调用标识合并，旧记录不按名称猜配对。 */
export function processOf(task: AgentTask) {
  const rows: {
    id: string
    start: AgentTask['activity'][number]
    end?: AgentTask['activity'][number]
  }[] = []
  const calls = new Map<string, (typeof rows)[number]>()
  for (const entry of task.activity) {
    const schoolActivity =
      entry.details !== null && typeof entry.details === 'object' && 'submissionId' in entry.details
    const modelReconnect =
      entry.details !== null &&
      typeof entry.details === 'object' &&
      'modelReconnect' in entry.details &&
      entry.details.modelReconnect === true
    if (
      ['started', 'completed', 'verified'].includes(entry.kind) &&
      !schoolActivity &&
      !modelReconnect
    )
      continue
    if (entry.kind === 'reply') {
      const followedByTool = task.activity.some(
        (other) =>
          other.kind === 'tool_started' &&
          other.step !== undefined &&
          entry.step !== undefined &&
          other.step >= entry.step,
      )
      if (!followedByTool) continue
    }
    const previous = entry.toolCallId ? calls.get(entry.toolCallId) : undefined
    if (previous) previous.end = entry
    else {
      const row = { id: entry.id, start: entry }
      rows.push(row)
      if (entry.toolCallId) calls.set(entry.toolCallId, row)
    }
  }
  return rows
}

export function liveReplyOf(task: AgentTask): string {
  const reply = task.activity.findLast((entry) => entry.kind === 'reply')
  if (!reply || typeof reply.details !== 'string') return ''
  const followedByTool = task.activity.some(
    (entry) =>
      entry.kind === 'tool_started' &&
      entry.step !== undefined &&
      reply.step !== undefined &&
      entry.step >= reply.step,
  )
  return followedByTool ? '' : reply.details
}

export function occurrenceOf(row: EventRow, source: EventRow = row): EventOccurrence {
  if (row.startAt === null || row.durationMin === null)
    throw new Error('这条日程没有具体时间，请在对话中补充时间后编辑。')
  const recurrenceAt = row.recurrenceId ?? row.startAt
  return {
    ...row,
    id: occurrenceId(row.seriesId ?? row.id, recurrenceAt),
    sourceEventId: row.seriesId ?? row.id,
    recurrenceAt,
    exceptionId: row.seriesId ? row.id : null,
    startAt: row.startAt,
    durationMin: row.durationMin,
    rrule: source.rrule,
    cancelled: false,
  }
}

export function editedCommand(
  row: EventRow,
  source: EventRow,
  values: EventFormValues,
): EventCommand {
  const common = {
    title: values.title,
    description: values.description,
    location: values.location,
    isAllDay: values.isAllDay,
    isImportant: values.isImportant,
    startAt: values.startAt,
    durationMin: values.durationMin,
  }
  return values.scope === 'occurrence'
    ? {
        kind: 'patch_occurrence',
        id: source.id,
        input: {
          ...common,
          recurrenceAt: values.recurrenceAt ?? row.recurrenceId ?? row.startAt!,
          clientUpdatedAt: source.updatedAt,
        },
      }
    : {
        kind: 'update',
        id: source.id,
        input: {
          ...common,
          type: values.type,
          rrule: values.rrule,
          ...(values.type === 'preparation'
            ? { parentEventId: values.parentEventId, forOccurrenceAt: values.forOccurrenceAt }
            : {}),
          clientUpdatedAt: source.updatedAt,
        },
      }
}

export function reviseCommands(
  commands: ItemCommand[],
  row: EventRow,
  source: EventRow,
  values: EventFormValues,
): ItemCommand[] {
  return reviseCommand(commands, row, editedCommand(row, source, values))
}

export function reviseCommand(
  commands: ItemCommand[],
  row: EventRow,
  next: EventCommand,
): ItemCommand[] {
  const index = commands.findLastIndex(
    (command) =>
      !('entity' in command) &&
      (row.seriesId
        ? command.kind === 'patch_occurrence' &&
          command.id === row.seriesId &&
          command.input.recurrenceAt === row.recurrenceId
        : command.kind !== 'patch_occurrence' &&
          command.kind !== 'reset_occurrence' &&
          command.id === row.id),
  )
  if (index < 0) return [...commands, next]
  const original = commands[index]!
  if ('entity' in original) throw new Error('事项类别不匹配')
  if (original.kind === 'create' && next.kind === 'update') {
    const { clientUpdatedAt: _version, ...fields } = next.input
    return commands.map((command, at) =>
      at === index
        ? {
            ...original,
            input: { ...original.input, ...fields, title: fields.title ?? original.input.title },
          }
        : command,
    )
  }
  if (original.kind === 'update' && next.kind === 'update')
    next.input = { ...original.input, ...next.input }
  if (original.kind === 'patch_occurrence' && next.kind === 'patch_occurrence')
    next.input = { ...original.input, ...next.input }
  return commands.map((command, at) => (at === index ? next : command))
}
