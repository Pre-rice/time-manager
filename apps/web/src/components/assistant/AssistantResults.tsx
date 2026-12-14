import { useEffect, useRef, useState } from 'react'
import type { AgentTask, EventCommand, EventRow, ItemCommand } from '@tm/shared/contracts'
import { useRuntime } from '../../app/runtime.js'
import {
  editedCommand,
  occurrenceOf,
  previewOf,
  itemPreviewOf,
  reviseCommand,
  reviseCommands,
} from '../../domain/assistant.js'
import { repeatSummary, parseRepeat, endSummary } from '../../domain/eventRecurrence.js'
import { DayItemList } from '../DayItemList.js'
import { EventForm, type EventFormValues } from '../EventForm.js'
import { Dialog, Field, FormError, emptyToNull } from '../Dialog.js'
import { DockedDetailContext } from '../SplitView.js'
import styles from '../../pages/AssistantPage.module.css'
import { AssistantItemResults } from './AssistantItemResults.js'

interface Props {
  task: AgentTask
  latest: boolean
  busy: boolean
  running: boolean
  selected: string | null
  onSelect: (key: string | null) => void
  onRevise: (task: AgentTask, plan: ItemCommand[]) => Promise<boolean>
  onApply: (task: AgentTask) => Promise<boolean>
  onDismiss: (task: AgentTask) => Promise<boolean>
  onEdit: (
    task: AgentTask,
    plan: ItemCommand[],
    message: string,
    requestId: string,
  ) => Promise<boolean>
  onAction: (id: string, action: 'undo' | 'get') => Promise<boolean>
  requestError: string | null
}

export function AssistantResults({
  task,
  latest,
  busy,
  running,
  selected,
  onSelect,
  onRevise,
  onApply,
  onDismiss,
  onEdit,
  onAction,
  requestError,
}: Props) {
  const { client, clock } = useRuntime()
  const [editor, setEditor] = useState<{ row: EventRow; source: EventRow } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const request = useRef(0)
  const pendingEdit = useRef<{ signature: string; id: string } | null>(null)
  useEffect(
    () => () => {
      request.current++
    },
    [],
  )
  if (task.source === 'feishu' && task.status === 'stopped')
    return (
      <div className={styles.resultActions}>
        <span role="status">已忽略</span>
      </div>
    )
  let entries: { event: EventRow; deleted: boolean; cancelled: boolean; before?: EventRow | null }[]
  try {
    entries = task.committedAt
      ? task.changes
          .filter(
            (
              change,
            ): change is Extract<AgentTask['changes'][number], { after: { event: unknown } }> =>
              'event' in change.after,
          )
          .map((change) => ({ ...change.after, before: change.before?.event ?? null }))
      : previewOf(task)
  } catch (cause) {
    return (
      <FormError
        message={'读取日程方案失败：' + (cause instanceof Error ? cause.message : String(cause))}
      />
    )
  }
  if (
    entries.length === 0 &&
    (task.committedAt ? task.changes.length === 0 : itemPreviewOf(task).length === 0)
  )
    return null
  entries = [...entries].sort((a, b) =>
    (a.event.startAt ?? '').localeCompare(b.event.startAt ?? ''),
  )
  const ownSelection = selected?.startsWith(task.id + ':') === true
  const canRevise = task.status === 'preview' && latest && !running
  const canEdit = canRevise || (task.committedAt !== null && task.status !== 'undone' && !running)
  const close = () => {
    request.current++
    setEditor(null)
    setError(null)
    setLoading(false)
    onSelect(null)
  }

  async function open(entry: (typeof entries)[number]) {
    const row = entry.event
    const key = task.id + ':' + row.id
    if (selected === key) {
      close()
      return
    }
    const token = ++request.current
    onSelect(key)
    setEditor(null)
    setError(null)
    // 历史快照直接展示，不拿当前值冒充历史；仅编辑时读取真实记录。
    if (!canEdit || entry.deleted || entry.cancelled) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const current = task.committedAt ? await client.loadSourceEvent(row.id) : row
      if (!current) throw new Error('这条日程已删除，无法编辑。')
      const source = current.seriesId
        ? ((!task.committedAt
            ? entries.find((item) => item.event.id === current.seriesId)?.event
            : null) ?? (await client.loadSourceEvent(current.seriesId)))
        : current
      if (!source) throw new Error('所属系列已删除，无法编辑。')
      if (token === request.current) setEditor({ row: current, source })
    } catch (cause) {
      if (token === request.current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (token === request.current) setLoading(false)
    }
  }

  async function savePlan(plan: ItemCommand[], title = editor?.row.title ?? '') {
    let ok: boolean
    if (canRevise) ok = await onRevise(task, plan)
    else {
      const signature = JSON.stringify(plan)
      const id =
        pendingEdit.current?.signature === signature ? pendingEdit.current.id : crypto.randomUUID()
      pendingEdit.current = { signature, id }
      ok = await onEdit(task, plan, '修改「' + title + '」', id)
      if (ok) pendingEdit.current = null
    }
    if (ok) close()
    return ok
  }

  async function save(values: EventFormValues) {
    if (!editor) return false
    const ok = await savePlan(
      canRevise && task.plan
        ? reviseCommands(task.plan, editor.row, editor.source, values)
        : [editedCommand(editor.row, editor.source, values)],
    )
    if (!ok) throw new Error('这次修改没有保存，具体原因见上方提示。')
    return true
  }

  const actionLabel = task.plan?.every((command) => command.kind === 'create')
    ? '添加'
    : task.plan?.every(
          (command) => command.kind === 'update' || command.kind === 'patch_occurrence',
        )
      ? '保存修改'
      : '应用更改'

  return (
    <section className={styles.results} aria-label="本轮事项" data-agent-results>
      {entries.length > 0 && <h3 className={styles.groupHeading}>日程</h3>}
      {entries.map((entry, index) => {
        const row = entry.event
        const date = row.startAt ? clock.businessDate(new Date(row.startAt)) : null
        const previous = entries[index - 1]?.event.startAt
        const heading =
          index === 0 || date !== (previous ? clock.businessDate(new Date(previous)) : null)
        const occurrence =
          row.startAt !== null && row.durationMin !== null ? occurrenceOf(row) : null
        const active = selected === task.id + ':' + row.id
        const readOnly = !canEdit || entry.deleted || entry.cancelled
        const repeat = row.rrule ? parseRepeat(row.rrule, date ?? '', clock) : null
        return (
          <div
            key={row.id}
            className={styles.resultItem}
            data-removed={entry.deleted || entry.cancelled || task.status === 'undone'}
          >
            {heading && (
              <h3 className={styles.dateHeading}>
                {row.startAt ? clock.formatDateWithWeekday(new Date(row.startAt)) : '未定时间'}
              </h3>
            )}
            {occurrence ? (
              <DayItemList
                clock={clock}
                today={date!}
                allDay={row.isAllDay ? [occurrence] : []}
                timed={row.isAllDay ? [] : [occurrence]}
                tasks={[]}
                selectedId={active ? occurrence.id : null}
                selectedTaskId={null}
                parentTitleOf={(id) =>
                  entries.find((item) => item.event.id === id)?.event.title ?? null
                }
                onToggleEvent={() => void open(entry)}
                onToggleTask={() => {}}
                onToggleDone={() => {}}
                finishedNow={{}}
                busyIds={[]}
              />
            ) : (
              <button type="button" className={styles.untimed} onClick={() => void open(entry)}>
                {row.title}
              </button>
            )}
            {(repeat || entry.deleted || entry.cancelled) && (
              <p className={styles.resultMeta}>
                {entry.deleted
                  ? '已删除'
                  : entry.cancelled
                    ? '已取消这次'
                    : repeat
                      ? repeatSummary(repeat) + ' · ' + endSummary(repeat)
                      : ''}
              </p>
            )}
            {active && (
              <div className={styles.inlineDetail}>
                {loading && <p role="status">正在读取日程…</p>}
                <FormError message={error} />
                {entry.before && (
                  <p className={styles.previousValue}>
                    原安排：{entry.before.title}
                    {entry.before.startAt
                      ? ' · ' +
                        clock.formatDateWithWeekday(new Date(entry.before.startAt)) +
                        ' ' +
                        clock.formatTime(new Date(entry.before.startAt))
                      : ''}
                  </p>
                )}
                {readOnly ? (
                  <div className={styles.readOnlyDetail}>
                    <p>
                      {entry.deleted
                        ? '已删除'
                        : entry.cancelled
                          ? '已取消'
                          : task.status === 'undone'
                            ? '本次改动已撤销'
                            : running
                              ? '正在处理'
                              : '这份方案已由后续对话替代'}
                    </p>
                    {row.location && <p>{row.location}</p>}
                    {row.description && <p>{row.description}</p>}
                    <button type="button" className="btn-plain" onClick={close}>
                      收起
                    </button>
                  </div>
                ) : (
                  editor &&
                  editor.row.id === row.id && (
                    <DockedDetailContext.Provider value={true}>
                      {editor.row.startAt !== null && editor.row.durationMin !== null ? (
                        <EventForm
                          key={task.id + ':' + row.id}
                          presentation="panel"
                          clock={clock}
                          mode="edit"
                          editing={occurrenceOf(editor.row, editor.source)}
                          defaultDate={clock.businessDate(new Date(editor.row.startAt))}
                          loadSource={async () => editor.source}
                          fixedScope={
                            canRevise ? (editor.row.seriesId ? 'occurrence' : 'series') : undefined
                          }
                          showPreparations={false}
                          submitLabel={canRevise ? '完成' : '保存修改'}
                          parentTitle={
                            entries.find((item) => item.event.id === editor.row.parentEventId)
                              ?.event.title ?? null
                          }
                          onClose={close}
                          onSubmit={save}
                        />
                      ) : (
                        <UntimedEditor
                          row={editor.row}
                          busy={busy}
                          label={canRevise ? '完成' : '保存修改'}
                          onClose={close}
                          onSave={(command) =>
                            savePlan(
                              canRevise && task.plan
                                ? reviseCommand(task.plan, editor.row, command)
                                : [command],
                            )
                          }
                        />
                      )}
                    </DockedDetailContext.Provider>
                  )
                )}
              </div>
            )}
          </div>
        )
      })}
      <AssistantItemResults
        task={task}
        canEdit={canEdit}
        canRevise={canRevise}
        busy={busy}
        selected={selected}
        onSelect={onSelect}
        onSave={savePlan}
      />
      <FormError message={requestError} />
      <div className={styles.resultActions}>
        {!task.committedAt &&
          task.status === 'preview' &&
          (latest ? (
            <>
              <button
                type="button"
                className="btn-primary"
                disabled={busy || running || ownSelection}
                onClick={() => void onApply(task)}
              >
                {actionLabel}
              </button>
              {task.source === 'feishu' && (
                <button
                  type="button"
                  className="btn-plain"
                  disabled={busy || running || ownSelection}
                  onClick={() => void onDismiss(task)}
                >
                  忽略
                </button>
              )}
            </>
          ) : (
            <span>已由后续对话替代</span>
          ))}
        {task.committedAt && (
          <span role="status">
            {task.status === 'undone'
              ? '已撤销'
              : task.status === 'verification_pending'
                ? '已保存，待核验'
                : '已保存'}
          </span>
        )}
        {task.committedAt && task.status !== 'undone' && (
          <button
            type="button"
            className="btn-plain"
            disabled={busy || running || ownSelection}
            onClick={() => void onAction(task.id, 'undo')}
          >
            撤销
          </button>
        )}
        {task.status === 'verification_pending' && (
          <button
            type="button"
            className="btn-plain"
            disabled={busy}
            onClick={() => void onAction(task.id, 'get')}
          >
            重新核验
          </button>
        )}
      </div>
    </section>
  )
}

/** 无时间的历史数据仍能修改基本字段，不编造日期来套用有时间的表单。 */
function UntimedEditor({
  row,
  busy,
  label,
  onSave,
  onClose,
}: {
  row: EventRow
  busy: boolean
  label: string
  onSave: (command: EventCommand) => Promise<boolean>
  onClose: () => void
}) {
  const [title, setTitle] = useState(row.title)
  const [location, setLocation] = useState(row.location ?? '')
  const [description, setDescription] = useState(row.description ?? '')
  const [important, setImportant] = useState(row.isImportant)
  const [error, setError] = useState<string | null>(null)
  return (
    <Dialog
      title="编辑日程"
      presentation="panel"
      heading="label"
      showClose={false}
      onClose={onClose}
      footer={
        <>
          <button className="btn-quiet" type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className="btn-primary"
            type="button"
            disabled={busy}
            onClick={() => {
              if (!title.trim()) {
                setError('标题不能为空。')
                return
              }
              setError(null)
              void onSave({
                kind: 'update',
                id: row.id,
                input: {
                  title: title.trim(),
                  location: emptyToNull(location),
                  description: emptyToNull(description),
                  isImportant: important,
                  clientUpdatedAt: row.updatedAt,
                },
              }).catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : String(cause)),
              )
            }}
          >
            {label}
          </button>
        </>
      }
    >
      <FormError message={error} />
      <Field label="标题">
        <input className="field" value={title} onChange={(event) => setTitle(event.target.value)} />
      </Field>
      <Field label="地点">
        <input
          className="field"
          value={location}
          onChange={(event) => setLocation(event.target.value)}
        />
      </Field>
      <Field label="说明">
        <textarea
          className="field"
          rows={3}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </Field>
      <label>
        <input
          type="checkbox"
          checked={important}
          onChange={(event) => setImportant(event.target.checked)}
        />{' '}
        重要
      </label>
    </Dialog>
  )
}
