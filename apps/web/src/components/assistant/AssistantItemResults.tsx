import { useRef, useState, type CSSProperties } from 'react'
import type { AgentTask, GoalRow, ItemCommand, TaskRow } from '@tm/shared/contracts'
import { useRuntime } from '../../app/runtime.js'
import { itemPreviewOf, reviseItemCommand } from '../../domain/assistant.js'
import { goalProgress } from '../../domain/goals.js'
import { isFinished } from '../../domain/tasks.js'
import { DAY_ROW_HEIGHT_PX } from '../../styles/tokens.js'
import { FormError } from '../Dialog.js'
import { TaskForm } from '../TaskForm.js'
import { GoalForm } from '../GoalForm.js'
import { DockedDetailContext } from '../SplitView.js'
import rows from '../DayItemList.module.css'
import goals from '../../pages/GoalsPage.module.css'
import styles from '../../pages/AssistantPage.module.css'

type Entry =
  | { entity: 'task'; row: TaskRow; before?: TaskRow | null; deleted: boolean }
  | { entity: 'goal'; row: GoalRow; before?: GoalRow | null; deleted: boolean }
interface Props {
  task: AgentTask
  canEdit: boolean
  canRevise: boolean
  busy: boolean
  selected: string | null
  onSelect: (key: string | null) => void
  onSave: (plan: ItemCommand[], title: string) => Promise<boolean>
}

export function AssistantItemResults(props: Props) {
  const entries: Entry[] = props.task.committedAt
    ? props.task.changes.flatMap((change): Entry[] =>
        'task' in change.after
          ? [
              {
                entity: 'task',
                row: change.after.task,
                before: change.before && 'task' in change.before ? change.before.task : null,
                deleted: change.after.deleted,
              },
            ]
          : 'goal' in change.after
            ? [
                {
                  entity: 'goal',
                  row: change.after.goal,
                  before: change.before && 'goal' in change.before ? change.before.goal : null,
                  deleted: change.after.deleted,
                },
              ]
            : [],
      )
    : itemPreviewOf(props.task).flatMap((item): Entry[] =>
        'task' in item
          ? [{ entity: 'task', row: item.task, deleted: item.deleted }]
          : 'goal' in item
            ? [{ entity: 'goal', row: item.goal, deleted: item.deleted }]
            : [],
      )
  return (
    <>
      {(['task', 'goal'] as const).map((entity) => {
        const group = entries.filter((entry) => entry.entity === entity)
        return (
          group.length > 0 && (
            <section
              key={entity}
              className={[styles.itemGroup, entity === 'task' ? rows.wrap : ''].join(' ')}
              style={{ '--row-h': `${DAY_ROW_HEIGHT_PX}px` } as CSSProperties}
              aria-label={entity === 'task' ? '本轮待办' : '本轮目标'}
            >
              <h3 className={styles.dateHeading}>{entity === 'task' ? '待办' : '目标'}</h3>
              {group.map((entry) => (
                <ItemResult key={entry.row.id} {...props} entry={entry} />
              ))}
            </section>
          )
        )
      })}
    </>
  )
}

function ItemResult({
  task,
  entry,
  canEdit,
  canRevise,
  busy,
  selected,
  onSelect,
  onSave,
}: Props & { entry: Entry }) {
  const { client, clock } = useRuntime()
  const key = task.id + ':' + entry.row.id
  const active = selected === key
  const editable = canEdit && !entry.deleted
  const [current, setCurrent] = useState<Entry | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const request = useRef(0)
  const pendingToggle = useRef<ItemCommand | null>(null)
  const close = () => {
    request.current++
    setCurrent(null)
    setError(null)
    onSelect(null)
  }
  async function read(): Promise<Entry> {
    if (!task.committedAt) return entry
    if (entry.entity === 'task') {
      const row = await client.loadSourceTask(entry.row.id)
      if (!row) throw new Error('这条待办已删除，无法编辑。')
      return { ...entry, row }
    }
    const row = await client.loadSourceGoal(entry.row.id)
    if (!row) throw new Error('这个目标已删除，无法编辑。')
    return { ...entry, row }
  }
  async function open() {
    if (busy) return
    if (active) {
      close()
      return
    }
    const token = ++request.current
    onSelect(key)
    setCurrent(null)
    setError(null)
    if (!editable) return
    setLoading(true)
    try {
      const value = await read()
      if (token === request.current) setCurrent(value)
    } catch (cause) {
      if (token === request.current)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (token === request.current) setLoading(false)
    }
  }
  async function save(command: ItemCommand) {
    const plan = canRevise && task.plan ? reviseItemCommand(task.plan, command) : [command]
    const ok = await onSave(plan, entry.row.title)
    if (!ok) throw new Error('这次修改没有保存，具体原因见本轮提示。')
    close()
    return true
  }
  async function toggleDone() {
    if (!editable || busy || loading) return
    setLoading(true)
    setError(null)
    try {
      if (!pendingToggle.current) {
        const value = await read()
        if (value.entity !== 'task') return
        pendingToggle.current = {
          entity: 'task',
          kind: 'update',
          id: value.row.id,
          input: {
            status: value.row.status === 'done' ? 'todo' : 'done',
            clientUpdatedAt: value.row.updatedAt,
          },
        }
      }
      await save(pendingToggle.current)
      pendingToggle.current = null
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }
  const command = task.plan?.findLast(
    (command) =>
      'entity' in command && command.entity === entry.entity && command.id === entry.row.id,
  )
  const action = entry.deleted
    ? '删除'
    : entry.before || command?.kind === 'update'
      ? '修改'
      : '添加'
  const removed = entry.deleted || task.status === 'undone'
  return (
    <div className={styles.resultItem} data-removed={removed}>
      {entry.entity === 'task' ? (
        <div className={rows.rowWrap}>
          <input
            className={rows.check}
            type="checkbox"
            aria-label={'完成待办：' + entry.row.title}
            checked={entry.row.status === 'done'}
            disabled={!editable || busy || loading}
            onChange={() => void toggleDone()}
          />
          <button
            type="button"
            className={[rows.row, isFinished(entry.row) ? rows.rowDone : ''].join(' ')}
            aria-expanded={active}
            onClick={() => void open()}
            disabled={busy}
          >
            <time className={rows.time}>
              {entry.row.deadline
                ? clock.businessDate(new Date(entry.row.deadline)).slice(5) +
                  ' ' +
                  clock.formatTime(new Date(entry.row.deadline))
                : '无截止'}
            </time>
            <span className={rows.checkCell} aria-hidden="true" />
            <span className={rows.title}>
              {entry.row.isImportant && <span className={rows.star}>★ </span>}
              <span className={rows.titleText}>{entry.row.title}</span>
            </span>
            <span className={rows.loc}>{entry.row.location ?? ''}</span>
            <span className={rows.kind}>{action}</span>
          </button>
        </div>
      ) : (
        <div className={styles.goalResult}>
          <div className={goals.copy}>
            <button
              type="button"
              className={goals.goalTitle}
              aria-expanded={active}
              onClick={() => void open()}
              disabled={busy}
            >
              {entry.row.title}
            </button>
            <p className={goals.description}>{action}</p>
          </div>
          <div className={goals.metric}>
            <div className={goals.metricLine}>
              <span className={goals.current}>
                {entry.before && entry.before.currentValue !== entry.row.currentValue
                  ? entry.before.currentValue + ' → '
                  : ''}
                {entry.row.currentValue}
                <span className={goals.target}>
                  {' '}
                  / {entry.row.targetValue ?? '未设目标值'} {entry.row.unit ?? ''}
                </span>
              </span>
              {goalProgress(entry.row) && (
                <span className={goals.percentage}>{goalProgress(entry.row)!.percent}%</span>
              )}
            </div>
            {goalProgress(entry.row) && (
              <div className={goals.track}>
                <div
                  className={goals.fill}
                  style={{ width: goalProgress(entry.row)!.width + '%' }}
                />
              </div>
            )}
          </div>
        </div>
      )}
      {!active && <FormError message={error} />}
      {active && (
        <div className={styles.inlineDetail}>
          {loading && <p role="status">正在读取…</p>}
          <FormError message={error} />
          {entry.before && (
            <p className={styles.previousValue}>
              原内容：{entry.before.title}
              {entry.entity === 'task' && 'status' in entry.before
                ? ' · ' +
                  {
                    todo: '待完成',
                    in_progress: '进行中',
                    done: '已完成',
                    cancelled: '已取消',
                    missed: '已错过',
                  }[entry.before.status]
                : ''}
            </p>
          )}
          {!editable ? (
            <div className={styles.readOnlyDetail}>
              <p>
                {entry.deleted
                  ? '已删除'
                  : task.status === 'undone'
                    ? '本次改动已撤销'
                    : '历史方案'}
              </p>
              {entry.row.description && <p>{entry.row.description}</p>}
              <button type="button" className="btn-plain" onClick={close}>
                收起
              </button>
            </div>
          ) : (
            current && (
              <DockedDetailContext.Provider value={true}>
                {current.entity === 'task' ? (
                  <TaskForm
                    key={key}
                    presentation="panel"
                    clock={clock}
                    mode="edit"
                    editing={current.row}
                    submitLabel={canRevise ? '保存草稿' : '保存修改'}
                    onClose={close}
                    onSubmit={(values) =>
                      save({
                        entity: 'task',
                        kind: 'update',
                        id: current.row.id,
                        input: { ...values, clientUpdatedAt: current.row.updatedAt },
                      })
                    }
                  />
                ) : (
                  <GoalForm
                    key={key}
                    mode="edit"
                    editing={current.row}
                    submitLabel={canRevise ? '保存草稿' : '保存修改'}
                    onClose={close}
                    onSubmit={(values) =>
                      save({
                        entity: 'goal',
                        kind: 'update',
                        id: current.row.id,
                        input: { ...values, clientUpdatedAt: current.row.updatedAt },
                      })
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
}
