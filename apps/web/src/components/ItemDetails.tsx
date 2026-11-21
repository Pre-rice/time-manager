import { useState } from 'react'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import {
  cancelledOccurrencesOf,
  endAtOf,
  preparationParentCandidates,
  preparationsForOccurrence,
  visibleOccurrences,
} from '../domain/events.js'
import { isFinished } from '../domain/tasks.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import { Dialog, FormError, useSubmitState } from './Dialog.js'
import { EventForm, type EventFormValues } from './EventForm.js'
import { TaskForm } from './TaskForm.js'
import type { FinishKind } from './DayItemList.js'
import styles from './ItemDetails.module.css'

export type ItemSelection = { kind: 'event' | 'task'; id: string }

interface Props {
  selection: ItemSelection
  onClose: () => void
  onBack?: (() => void) | undefined
  onTaskStatus: (task: TaskRow, status: 'todo' | FinishKind) => Promise<boolean>
}

/** 以 id 读取当前数据，避免保存后详情仍停在点击时的旧快照。 */
export function ItemDetails({ selection, onClose, onBack, onTaskStatus }: Props) {
  const { client, clock } = useRuntime()
  const snapshot = useAppSnapshot()
  const [target, setTarget] = useState(() => ({
    ...selection,
    occurrence:
      selection.kind === 'event' && snapshot.events.kind === 'ready'
        ? snapshot.events.data.find((occurrence) => occurrence.id === selection.id)
        : undefined,
  }))
  const [editing, setEditing] = useState(false)
  const [preparing, setPreparing] = useState<EventOccurrence | null>(null)
  const [deleting, setDeleting] = useState(false)
  const submit = useSubmitState()
  const allEvents = snapshot.events.kind === 'ready' ? snapshot.events.data : []
  const events = visibleOccurrences(allEvents)
  // 不重复日程改起点后 occurrence id 会变，但源 id 唯一；重复发生只按原锚点匹配，不猜另一场。
  const event =
    target.kind === 'event'
      ? events.find(
          (e) =>
            e.id === target.id ||
            (target.occurrence?.rrule === null &&
              e.rrule === null &&
              e.sourceEventId === target.occurrence.sourceEventId),
        )
      : undefined
  const task =
    target.kind === 'task' && snapshot.tasks.kind === 'ready'
      ? snapshot.tasks.data.find((t) => t.id === target.id)
      : undefined
  const parentTitleOf = (id: string) => events.find((e) => e.sourceEventId === id)?.title ?? null
  const backToDetail = () => {
    setEditing(false)
    setDeleting(false)
  }

  async function saveEvent(values: EventFormValues): Promise<boolean> {
    if (event === undefined) return false
    const ok =
      values.scope === 'occurrence'
        ? await client.patchOccurrence(event.sourceEventId, {
            recurrenceAt: values.recurrenceAt ?? event.recurrenceAt,
            title: values.title,
            description: values.description,
            location: values.location,
            isAllDay: values.isAllDay,
            isImportant: values.isImportant,
            startAt: values.startAt,
            durationMin: values.durationMin,
          })
        : await client.updateEvent(event.sourceEventId, {
            type: values.type,
            title: values.title,
            description: values.description,
            location: values.location,
            isAllDay: values.isAllDay,
            isImportant: values.isImportant,
            startAt: values.startAt,
            durationMin: values.durationMin,
            rrule: values.rrule,
          })
    if (ok && values.scope === 'series' && event.rrule !== null) {
      const current = client.getSnapshot().events
      // 系列改规则或时刻后，原来的发生可能不复存在；回到当天，不以另一场顶替它。
      if (
        current.kind === 'ready' &&
        !visibleOccurrences(current.data).some((occurrence) => occurrence.id === event.id)
      ) {
        ;(onBack ?? onClose)()
      }
    }
    return ok
  }

  async function removeEvent(series: boolean): Promise<boolean> {
    if (event === undefined) return false
    const action =
      series || event.rrule === null
        ? client.deleteEvent(event.sourceEventId)
        : client.patchOccurrence(event.sourceEventId, {
            cancelled: true,
            recurrenceAt: event.recurrenceAt,
          })
    onClose()
    return action
  }

  if (preparing !== null)
    return (
      <EventForm
        key={`prepare-${preparing.id}`}
        presentation="panel"
        clock={clock}
        mode="create"
        defaultDate={clock.businessDate(new Date(preparing.startAt))}
        createDefaults={{
          type: 'preparation',
          parentEventId: preparing.sourceEventId,
          forOccurrenceAt: preparing.rrule === null ? null : preparing.recurrenceAt,
        }}
        parentTitle={preparing.title}
        parentCandidates={preparationParentCandidates(events, preparing.sourceEventId)}
        onClose={() => {
          setPreparing(null)
          setEditing(false)
        }}
        onSubmit={(values) =>
          client.createEvent({
            title: values.title,
            type: values.type,
            description: values.description,
            isAllDay: values.isAllDay,
            isImportant: values.isImportant,
            startAt: values.startAt,
            durationMin: values.durationMin,
            rrule: values.rrule,
            location: values.location,
            parentEventId: values.parentEventId,
            forOccurrenceAt: values.forOccurrenceAt,
          })
        }
      />
    )

  if (editing && event !== undefined)
    return (
      <EventForm
        key={event.id}
        presentation="panel"
        clock={clock}
        mode="edit"
        editing={event}
        defaultDate={clock.businessDate(new Date(event.startAt))}
        loadSource={(id) => client.loadSourceEvent(id)}
        parentTitle={parentTitleOf(event.parentEventId ?? '')}
        preparations={preparationsForOccurrence(events, event.sourceEventId, event.recurrenceAt)}
        parentCandidates={preparationParentCandidates(events, event.sourceEventId)}
        onOpenPreparation={(preparation) =>
          setTarget({ kind: 'event', id: preparation.id, occurrence: preparation })
        }
        cancelledOccurrences={cancelledOccurrencesOf(allEvents, event.sourceEventId)}
        onRestoreOccurrence={(occurrence) =>
          client.deleteOccurrence(event.sourceEventId, occurrence.recurrenceAt)
        }
        onAddPreparation={setPreparing}
        onDeleteOne={() => removeEvent(false)}
        onDeleteSeries={event.rrule === null ? undefined : () => removeEvent(true)}
        onRevertOccurrence={
          event.exceptionId === null
            ? undefined
            : async () => {
                const action = client.deleteOccurrence(event.sourceEventId, event.recurrenceAt)
                onClose()
                return action
              }
        }
        onClose={backToDetail}
        onSubmit={saveEvent}
      />
    )

  if (editing && task !== undefined)
    return (
      <TaskForm
        presentation="panel"
        clock={clock}
        mode="edit"
        editing={task}
        onClose={backToDetail}
        onSubmit={async (values) => {
          const ok = await client.updateTask(task.id, values)
          if (ok) backToDetail()
          return ok
        }}
      />
    )

  const item = event ?? task
  const busy =
    submit.busy ||
    (item !== undefined &&
      (snapshot.pendingIds.includes(item.id) ||
        snapshot.pendingIds.includes(event?.sourceEventId ?? item.id)))
  const preparations =
    event === undefined
      ? []
      : preparationsForOccurrence(events, event.sourceEventId, event.recurrenceAt)
  const source =
    item?.source === 'manual'
      ? '手动添加'
      : item?.source === 'fudan'
        ? '复旦教务'
        : item?.source === 'elearning'
          ? 'eLearning'
          : item?.source === 'feishu'
            ? '飞书'
            : item?.source

  return (
    <Dialog
      presentation="panel"
      width={416}
      title={target.kind === 'event' ? '日程详情' : '待办详情'}
      heading="label"
      onClose={onClose}
      onBack={onBack}
      backLabel="← 当天安排"
      footer={
        item === undefined ? undefined : (
          <div className={styles.actions}>
            {deleting ? (
              <>
                {event?.rrule != null ? (
                  <>
                    <button
                      className={`btn-quiet ${styles.danger}`}
                      disabled={busy}
                      onClick={() => void submit.run(() => removeEvent(false))}
                    >
                      删除这一次
                    </button>
                    <button
                      className={`btn-quiet ${styles.danger}`}
                      disabled={busy}
                      onClick={() => void submit.run(() => removeEvent(true))}
                    >
                      删除这条系列
                    </button>
                  </>
                ) : (
                  <button
                    className={`btn-quiet ${styles.danger}`}
                    disabled={busy}
                    onClick={() =>
                      void submit.run(async () => {
                        if (event !== undefined) return removeEvent(true)
                        if (task === undefined) return false
                        const ok = await client.deleteTask(task.id)
                        if (ok) onClose()
                        return ok
                      })
                    }
                  >
                    确认删除
                  </button>
                )}
                <button className="btn-plain" onClick={() => setDeleting(false)}>
                  返回
                </button>
              </>
            ) : (
              <>
                <button
                  className={`btn-plain ${styles.danger}`}
                  disabled={busy}
                  onClick={() => setDeleting(true)}
                >
                  删除…
                </button>
                <span className={styles.spacer} />
                {task !== undefined && (
                  <>
                    <button
                      className="btn-quiet"
                      disabled={busy}
                      onClick={() =>
                        void submit.run(() =>
                          onTaskStatus(task, isFinished(task) ? 'todo' : 'missed'),
                        )
                      }
                    >
                      {isFinished(task) ? '恢复待办' : '取消待办'}
                    </button>
                    <button
                      className="btn-quiet"
                      disabled={busy}
                      onClick={() =>
                        void submit.run(() =>
                          onTaskStatus(task, task.status === 'done' ? 'todo' : 'done'),
                        )
                      }
                    >
                      {task.status === 'done' ? '取消完成' : '完成'}
                    </button>
                  </>
                )}
                <button className="btn-primary" disabled={busy} onClick={() => setEditing(true)}>
                  编辑
                </button>
              </>
            )}
          </div>
        )
      }
    >
      {item === undefined ? (
        <p className="muted">这项事务已移除或不在当前加载范围内。</p>
      ) : (
        <>
          <h3 className={styles.title}>{item.title}</h3>
          <div className={styles.meta}>
            {event !== undefined && (
              <span className={styles.dot} style={{ background: TYPE_COLOR_VAR[event.type] }} />
            )}
            <span>{event === undefined ? '待办' : TYPE_LABEL[event.type]}</span>
            {item.isImportant && <span className={styles.star}>★ 重点</span>}
            {task !== undefined && (
              <span className={styles.state}>
                {task.status === 'done' ? '已完成' : isFinished(task) ? '已取消' : '未完成'}
              </span>
            )}
          </div>
          <dl className={styles.facts}>
            <dt>{event === undefined ? '截止' : '时间'}</dt>
            <dd>
              {event !== undefined
                ? `${clock.formatDate(new Date(event.startAt))} ${event.isAllDay ? '全天' : `${clock.formatTime(new Date(event.startAt))}–${clock.formatTime(endAtOf(event))}`}`
                : task?.deadline == null
                  ? '未设置'
                  : `${clock.formatDate(new Date(task.deadline))} ${clock.formatTime(new Date(task.deadline))}`}
            </dd>
            {item.location !== null && (
              <>
                <dt>地点</dt>
                <dd>{item.location}</dd>
              </>
            )}
            {event?.rrule != null && (
              <>
                <dt>重复</dt>
                <dd>
                  重复日程{event.exceptionId === null ? '' : ' · 这一次有单独修改'}
                  ，编辑时可选择本次或系列。
                </dd>
              </>
            )}
            {event?.parentEventId != null && (
              <>
                <dt>准备</dt>
                <dd>为《{parentTitleOf(event.parentEventId) ?? '当前范围外的日程'}》</dd>
              </>
            )}
            <dt>来源</dt>
            <dd>{source}</dd>
          </dl>
          {item.description !== null && (
            <section className={styles.section}>
              <h4 className="section-title">备注</h4>
              <p>{item.description}</p>
            </section>
          )}
          {event !== undefined && event.type !== 'preparation' && (
            <section className={styles.section}>
              <h4 className="section-title">关联准备</h4>
              {preparations.map((p) => (
                <button
                  key={p.id}
                  className={styles.preparation}
                  onClick={() => setTarget({ kind: 'event', id: p.id, occurrence: p })}
                >
                  <time>
                    {clock.formatDate(new Date(p.startAt))} {clock.formatTime(new Date(p.startAt))}
                  </time>
                  <span>{p.title}</span>
                </button>
              ))}
              {preparations.length === 0 && <p>还没有安排准备时段。</p>}
              <button className="btn-plain" onClick={() => setPreparing(event)}>
                ＋ 添加准备
              </button>
            </section>
          )}
          <FormError message={submit.error} />
        </>
      )}
    </Dialog>
  )
}
