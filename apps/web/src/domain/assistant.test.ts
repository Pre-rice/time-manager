import { describe, expect, it } from 'vitest'
import {
  agentTaskSchema,
  type AgentActivity,
  type EventCommand,
  type EventRow,
  type ItemCommand,
} from '@tm/shared/contracts'
import {
  editedCommand,
  liveReplyOf,
  occurrenceOf,
  previewOf,
  processOf,
  reviseCommands,
  reviseItemCommand,
  supersedeWorkRevisions,
} from './assistant.js'
import type { EventFormValues } from '../components/EventForm.js'

const id = '00000000-0000-4000-8000-000000000001'
const exceptionId = '00000000-0000-4000-8000-000000000002'
const at = '2026-11-09T02:00:00.000Z'
const source: EventRow = {
  id,
  title: '复习',
  type: 'event',
  description: null,
  location: null,
  isAllDay: false,
  isImportant: false,
  startAt: at,
  durationMin: 60,
  rrule: 'RRULE:FREQ=WEEKLY;COUNT=4',
  tzid: 'Asia/Shanghai',
  source: 'manual',
  externalId: null,
  userModified: false,
  missingFromSource: false,
  parentEventId: null,
  parentTaskId: null,
  seriesId: null,
  recurrenceId: null,
  forOccurrenceAt: null,
  createdAt: at,
  updatedAt: at,
}
const values: EventFormValues = {
  scope: 'series',
  title: '复习',
  type: 'event',
  isAllDay: false,
  isImportant: false,
  startAt: '2026-11-09T03:00:00.000Z',
  durationMin: 60,
  rrule: source.rrule,
  description: null,
  location: null,
  parentEventId: null,
  forOccurrenceAt: null,
  recurrenceAt: null,
}
const task = (activity: AgentActivity[] = []) =>
  agentTaskSchema.parse({
    id,
    status: 'verified',
    mode: 'execute',
    messages: [],
    activity,
    plan: null,
    changes: [],
    changedEventIds: [],
    committedAt: null,
    error: null,
    result: null,
    createdAt: at,
    updatedAt: at,
  })
const entry = (key: number, fields: Partial<AgentActivity>): AgentActivity => ({
  id: `00000000-0000-4000-8000-${String(key).padStart(12, '0')}`,
  at,
  kind: 'tool_started',
  label: 'list_events',
  ...fields,
})

describe('助手对话投影与草稿编辑', () => {
  it('学校上传及核验回执保留在过程，普通整轮完成标记不重复展示', () => {
    const record = task([
      entry(1, { kind: 'saving', label: '正在上传学校作业文件', details: { submissionId: id } }),
      entry(2, {
        kind: 'verified',
        label: '学校提交回执与回读核验一致',
        details: { submissionId: id },
      }),
      entry(3, { kind: 'completed', label: '整轮完成' }),
    ])
    expect(processOf(record).map((row) => row.start.label)).toEqual([
      '正在上传学校作业文件',
      '学校提交回执与回读核验一致',
    ])
  })
  it('只有同一事项的新修订替代旧草稿，迟到旧状态不能复活，无关事项继续有效', () => {
    const original = { ...task(), status: 'preview' as const, workItemId: id, workRevision: 1 }
    const independent = { ...task(), id: exceptionId, workItemId: exceptionId, workRevision: 1 }
    expect(supersedeWorkRevisions([original, independent])[0]?.superseded).toBeUndefined()
    const latest = { ...task(), id: 'latest', workItemId: id, workRevision: 2 }
    const merged = supersedeWorkRevisions([original, independent, latest])
    expect(merged[0]?.superseded).toBe(true)
    expect(merged[1]?.superseded).toBeUndefined()
    expect(merged[2]?.superseded).toBeUndefined()
    expect(supersedeWorkRevisions([original, ...merged.slice(1)])[0]?.superseded).toBe(true)
    expect(original.superseded).toBeUndefined()
  })

  it('同名工具按调用标识匹配；中间文字归过程，最后回复只出现一次', () => {
    const record = task([
      entry(1, { kind: 'reply', step: 0, label: '回复', details: '先查安排' }),
      entry(2, { toolCallId: 'first', step: 0 }),
      entry(3, { toolCallId: 'second', step: 0 }),
      entry(4, { kind: 'tool_completed', toolCallId: 'second', step: 0, details: '第二个结果' }),
      entry(5, { kind: 'tool_completed', toolCallId: 'first', step: 0, details: '第一个结果' }),
      entry(6, { kind: 'reply', step: 1, label: '回复', details: '最终回答' }),
    ])
    const rows = processOf(record)
    expect(rows).toHaveLength(3)
    expect(rows[1]?.end?.details).toBe('第一个结果')
    expect(rows[2]?.end?.details).toBe('第二个结果')
    expect(liveReplyOf(record)).toBe('最终回答')
    expect(processOf(task([entry(7, {}), entry(8, { kind: 'tool_completed' })]))).toHaveLength(2)
  })

  it('单次挪动保持原始发生标识；从例外切到整条编辑时更新真实系列', () => {
    const exception: EventRow = {
      ...source,
      id: exceptionId,
      seriesId: id,
      recurrenceId: at,
      rrule: null,
      startAt: '2026-11-09T05:00:00.000Z',
    }
    expect(occurrenceOf(exception, source)).toMatchObject({
      id: `${id}@${at}`,
      recurrenceAt: at,
      startAt: exception.startAt,
    })
    expect(editedCommand(exception, source, values)).toMatchObject({
      kind: 'update',
      id,
      input: { clientUpdatedAt: source.updatedAt },
    })
    expect(editedCommand(exception, source, { ...values, scope: 'occurrence' })).toMatchObject({
      kind: 'patch_occurrence',
      id,
      input: { recurrenceAt: at },
    })
    expect(() => occurrenceOf({ ...source, startAt: null, durationMin: null })).toThrow(
      '没有具体时间',
    )
  })

  it('编辑系列草稿不丢独立单次调整；新建准备的父引用和服务端id保留', () => {
    const patch: EventCommand = {
      kind: 'patch_occurrence',
      id,
      input: { recurrenceAt: at, startAt: '2026-11-09T04:00:00.000Z', clientUpdatedAt: at },
    }
    const revised = reviseCommands(
      [{ kind: 'update', id, input: { title: '复习', clientUpdatedAt: at } }, patch],
      source,
      source,
      values,
    )
    expect(revised[0]).toMatchObject({ kind: 'update', id, input: { startAt: values.startAt } })
    expect(revised[1]).toEqual(patch)
    const created = reviseCommands(
      [{ kind: 'create', id, input: { title: '复习', parentEventId: exceptionId } }],
      source,
      source,
      values,
    )
    expect(created[0]).toMatchObject({
      kind: 'create',
      id,
      input: { parentEventId: exceptionId, startAt: values.startAt },
    })
  })

  it('待办草稿原位修改保留整轮关联及默认值，已修改目标保持原基线', () => {
    const commands: ItemCommand[] = [
      { entity: 'task', kind: 'create', id, input: { title: '待办', isImportant: true } },
      {
        kind: 'create',
        id: exceptionId,
        input: {
          title: '准备',
          type: 'preparation',
          parentTaskId: id,
          startAt: at,
          durationMin: 30,
        },
      },
      {
        entity: 'goal',
        kind: 'update',
        id: exceptionId,
        input: { currentValue: 5, clientUpdatedAt: at },
      },
    ]
    const revised = reviseItemCommand(commands, {
      entity: 'task',
      kind: 'update',
      id,
      input: { title: '新标题', deadline: null, clientUpdatedAt: at },
    })
    expect(revised[0]).toEqual({
      entity: 'task',
      kind: 'create',
      id,
      input: { title: '新标题', deadline: null, isImportant: true },
    })
    expect(revised.slice(1)).toEqual(commands.slice(1))
    const goal = reviseItemCommand(revised, {
      entity: 'goal',
      kind: 'update',
      id: exceptionId,
      input: { title: '阅读', currentValue: 8, clientUpdatedAt: '2026-11-10T00:00:00Z' },
    })
    expect(goal[2]).toEqual({
      entity: 'goal',
      kind: 'update',
      id: exceptionId,
      input: { title: '阅读', currentValue: 8, clientUpdatedAt: at },
    })
    expect(commands[0]).toEqual({
      entity: 'task',
      kind: 'create',
      id,
      input: { title: '待办', isImportant: true },
    })
  })

  it('当前草稿优先于旧工具预览；旧记录格式不符明确报错', () => {
    const record = task()
    record.preview = [
      {
        event: source,
        deleted: false,
        cancelled: false,
        checkedFrom: null,
        checkedTo: null,
        occurrenceCount: 0,
        firstStarts: [],
      },
    ]
    record.result = {
      status: 'completed',
      model: 'fixture',
      text: '完成',
      tools: [{ name: 'set_event_plan', input: {}, output: '格式错误' }],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
    expect(previewOf(record)[0]?.event).toEqual(source)
    expect(() => previewOf({ ...record, preview: null })).toThrow()
  })
})
