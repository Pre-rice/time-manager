import { useEffect, useId, useState } from 'react'
import type { GoalRow } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState } from '../components/DataState.js'
import { Dialog, FormError } from '../components/Dialog.js'
import { GoalForm } from '../components/GoalForm.js'
import { goalProgress, goalReached, parseGoalCount } from '../domain/goals.js'
import details from '../components/ItemDetails.module.css'
import styles from './GoalsPage.module.css'

/** 目标采用甲案；计量、记录与右侧详情只作用于目标，不改日程／待办列表。 */
export function GoalsPage() {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [creating, setCreating] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [recording, setRecording] = useState<GoalRow | null>(null)
  const [recordBusy, setRecordBusy] = useState(false)
  const [showDone, setShowDone] = useState(false)
  const goals = snapshot.goals.kind === 'ready' ? snapshot.goals.data : []
  // 草稿保持原行和原分组，跨过目标值的乐观更新不能提前卸载输入。
  const displayed = goals.map((goal) => (goal.id === recording?.id ? recording : goal))
  if (recording !== null && !goals.some((goal) => goal.id === recording.id))
    displayed.push(recording)
  const active = displayed.filter((goal) => !goalReached(goal))
  const reached = displayed.filter(goalReached)
  const selected = goals.find((goal) => goal.id === selectedId)

  function renderRow(goal: GoalRow) {
    const pending = snapshot.pendingIds.includes(goal.id) || goal.id.startsWith('temp-')
    return (
      <article key={goal.id} className={styles.goalRow} aria-label={goal.title}>
        <div className={styles.copy}>
          <button
            type="button"
            className={styles.goalTitle}
            disabled={pending || recordBusy}
            onClick={() => {
              setRecording(null)
              setSelectedId(goal.id)
            }}
          >
            {goal.title}
          </button>
          {goal.description && <p className={styles.description}>{goal.description}</p>}
        </div>
        <GoalMetric goal={goal} />
        <div className={styles.rowActions}>
          {goalProgress(goal) !== null && (
            <button
              type="button"
              className="btn-plain"
              disabled={pending || recordBusy}
              onClick={() => {
                client.dismissWriteError(goal.id)
                setRecording(goal)
              }}
            >
              记录进度
            </button>
          )}
          <button
            type="button"
            className="btn-plain"
            disabled={pending || recordBusy}
            onClick={() => {
              setRecording(null)
              setSelectedId(goal.id)
            }}
          >
            详情
          </button>
        </div>
        {recording?.id === goal.id && (
          <ProgressEditor
            key={goal.id}
            goal={recording}
            onClose={() => setRecording(null)}
            onBusy={setRecordBusy}
            missing={!goals.some((row) => row.id === goal.id)}
          />
        )}
      </article>
    )
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1>目标</h1>
          {snapshot.goals.kind === 'ready' && (
            <p className={styles.summary}>
              {goals.filter((goal) => !goalReached(goal)).length} 个进行中 ·{' '}
              {goals.filter(goalReached).length} 个已达成
            </p>
          )}
        </div>
        <button
          type="button"
          className="btn-primary"
          disabled={recordBusy}
          onClick={() => {
            setRecording(null)
            setCreating(true)
          }}
        >
          新建目标
        </button>
      </header>

      <DataState
        state={snapshot.goals}
        label="目标"
        onRetry={() => void client.refreshAll()}
        emptyText="还没有目标。"
        renderEmpty
      >
        {() =>
          displayed.length === 0 ? (
            <div className={styles.empty}>
              <h2>从一个想持续投入的目标开始</h2>
              <p className="muted">可以记录读书、运动或学习进展，也可以先写下想做的事。</p>
              <button type="button" className="btn-quiet" onClick={() => setCreating(true)}>
                新建目标
              </button>
            </div>
          ) : (
            <>
              <section aria-label="进行中的目标">
                <div className={styles.sectionHead}>
                  <h2 className="section-title">
                    进行中 <span className={styles.count}>{active.length}</span>
                  </h2>
                  <div className={styles.columnCaption}>
                    <span>当前 / 目标</span>
                    <span />
                  </div>
                </div>
                {active.length === 0 ? (
                  <p className={styles.noActive}>没有进行中的目标。</p>
                ) : (
                  active.map(renderRow)
                )}
              </section>
              {reached.length > 0 && (
                <section className={styles.doneSection} aria-label="已达成的目标">
                  <button
                    type="button"
                    className={`btn-plain ${styles.doneToggle}`}
                    aria-expanded={showDone}
                    aria-controls="reached-goals"
                    disabled={recordBusy}
                    onClick={() => {
                      setRecording(null)
                      setShowDone((value) => !value)
                    }}
                  >
                    <span aria-hidden="true">{showDone ? '▾' : '▸'}</span>
                    已达成 <span className={styles.count}>{reached.length}</span>
                  </button>
                  <div id="reached-goals" hidden={!showDone}>
                    {showDone && reached.map(renderRow)}
                  </div>
                </section>
              )}
            </>
          )
        }
      </DataState>

      {creating && (
        <GoalForm
          mode="create"
          onClose={() => setCreating(false)}
          onSubmit={async (values) => {
            const ok = await client.createGoal(values)
            if (ok) setCreating(false)
            return ok
          }}
        />
      )}
      {selectedId !== null && (
        <GoalDetails key={selectedId} goal={selected} onClose={() => setSelectedId(null)} />
      )}
    </div>
  )
}

function GoalMetric({ goal }: { goal: GoalRow }) {
  const progress = goalProgress(goal)
  if (progress === null)
    return (
      <div className={styles.metric}>
        <p className="secondary">未设目标值</p>
        <p className={styles.description}>持续记录，不计算百分比</p>
      </div>
    )
  return (
    <div className={`${styles.metric} num`}>
      <div className={styles.metricLine}>
        <span>
          <span className={styles.current}>{goal.currentValue}</span>
          <span className={styles.target}>
            {' '}
            / {goal.targetValue}
            {goal.unit ? ` ${goal.unit}` : ''}
          </span>
        </span>
        <span className={styles.percentage}>{progress.percent}%</span>
      </div>
      <div
        className={styles.track}
        role="progressbar"
        aria-label={`${goal.title} 进度`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.width}
        aria-valuetext={`${String(goal.currentValue)} / ${String(goal.targetValue)} ${goal.unit ?? ''}，${String(progress.percent)}%`}
      >
        <div className={styles.fill} style={{ width: `${String(progress.width)}%` }} />
      </div>
    </div>
  )
}

function ProgressEditor({
  goal,
  onClose,
  onBusy,
  missing,
}: {
  goal: GoalRow
  onClose: () => void
  onBusy: (busy: boolean) => void
  missing: boolean
}) {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const inputId = useId()
  const [value, setValue] = useState(String(goal.currentValue))
  const [submitting, setBusy] = useState(false)
  const busy = submitting || snapshot.pendingIds.includes(goal.id)
  const [error, setError] = useState<string | null>(null)
  const writeError = snapshot.writeErrors.find((entry) => entry.id === goal.id)?.message ?? null
  const watchConflict = useGoalConflict(goal.id, onClose)
  useEffect(() => {
    onBusy(busy)
    return () => onBusy(false)
  }, [busy, onBusy])

  async function save(): Promise<void> {
    if (busy) return
    let currentValue: number
    try {
      currentValue = parseGoalCount(value, '当前值')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    setError(null)
    client.dismissWriteError(goal.id)
    setBusy(true)
    try {
      const ok = await client.updateGoal(goal.id, { currentValue }, goal.updatedAt)
      if (ok) onClose()
      else watchConflict()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className={styles.recordEditor}
      noValidate
      aria-label={`记录「${goal.title}」的进度`}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) onClose()
      }}
    >
      <label htmlFor={inputId}>当前值</label>
      <input
        id={inputId}
        className={`field ${styles.recordInput}`}
        type="number"
        min={0}
        max={2_147_483_647}
        step={1}
        autoFocus
        value={value}
        disabled={busy}
        onChange={(event) => {
          setValue(event.target.value)
          setError(null)
          client.dismissWriteError(goal.id)
        }}
      />
      {goal.unit && <span className="secondary">{goal.unit}</span>}
      <button type="submit" className="btn-primary" disabled={busy || missing}>
        {busy ? '保存中…' : '保存'}
      </button>
      <button type="button" className="btn-quiet" disabled={busy} onClick={onClose}>
        取消
      </button>
      <p className={`${styles.recordHint} muted`}>填写当前总数，保存后替换原值。</p>
      {(error ?? writeError) !== null && (
        <div className={styles.recordFeedback}>
          <FormError message={error ?? writeError} />
        </div>
      )}
      {missing && (
        <p className={`${styles.recordFeedback} danger-text`}>
          这个目标已不在当前列表里。请取消编辑后刷新。
        </p>
      )}
    </form>
  )
}

function GoalDetails({ goal, onClose }: { goal: GoalRow | undefined; onClose: () => void }) {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [editing, setEditing] = useState<GoalRow | null>(null)
  const [deleting, setDeleting] = useState<GoalRow | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const targetId = editing?.id ?? deleting?.id ?? goal?.id
  const pending = busy || (targetId !== undefined && snapshot.pendingIds.includes(targetId))
  const watchConflict = useGoalConflict(editing?.id ?? deleting?.id ?? goal?.id, () => {
    setEditing(null)
    setDeleting(null)
    if (goal === undefined) onClose()
  })
  const close = () => {
    if (!pending) {
      setDeleting(null)
      onClose()
    }
  }

  if (editing !== null)
    return (
      <GoalForm
        mode="edit"
        editing={editing}
        pending={snapshot.pendingIds.includes(editing.id)}
        onClose={() => setEditing(null)}
        onSubmit={async (values) => {
          const ok = await client.updateGoal(editing.id, values, editing.updatedAt)
          if (ok) setEditing(null)
          else watchConflict()
          return ok
        }}
      />
    )

  async function remove(): Promise<void> {
    if (deleting === null || pending) return
    setBusy(true)
    setError(null)
    try {
      if (await client.deleteGoal(deleting.id, deleting.updatedAt)) onClose()
      else watchConflict()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  // 删除的乐观结果会暂时移除数据，确认面板在请求结束前仍保持原内容。
  const current = deleting ?? goal
  return (
    <Dialog
      title="目标详情"
      presentation="panel"
      width={416}
      heading="label"
      onClose={() => {
        if (!pending && deleting !== null) setDeleting(null)
        else close()
      }}
      footer={
        current === undefined ? undefined : (
          <div className={details.actions}>
            {deleting !== null ? (
              <>
                <span className="danger-text">确认删除这个目标？</span>
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={pending}
                  onClick={() => setDeleting(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={`btn-quiet ${details.danger}`}
                  disabled={pending}
                  onClick={() => void remove()}
                >
                  {busy ? '删除中…' : '确认删除'}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={`btn-plain ${details.danger}`}
                  disabled={pending}
                  onClick={() => {
                    if (goal) {
                      client.dismissWriteError(goal.id)
                      setDeleting(goal)
                    }
                  }}
                >
                  删除…
                </button>
                <span className={details.spacer} />
                <button
                  type="button"
                  className="btn-primary"
                  disabled={pending}
                  onClick={() => {
                    if (goal) setEditing(goal)
                  }}
                >
                  编辑
                </button>
              </>
            )}
          </div>
        )
      }
    >
      {current === undefined ? (
        <p className="muted">这个目标已不在当前列表里，请关闭后刷新。</p>
      ) : (
        <>
          <h3 className={styles.detailTitle}>{current.title}</h3>
          <GoalMetric goal={current} />
          <dl className={details.facts}>
            <dt>状态</dt>
            <dd>{goalReached(current) ? '已达成' : '进行中'}</dd>
            <dt>计量</dt>
            <dd>
              {current.targetValue !== null && current.targetValue > 0
                ? '按数值衡量'
                : '未设目标值'}
            </dd>
            <dt>当前值</dt>
            <dd className="num">
              {current.currentValue}
              {current.unit ? ` ${current.unit}` : ''}
            </dd>
          </dl>
          {current.description && (
            <section className={details.section}>
              <h4 className="section-title">说明</h4>
              <p>{current.description}</p>
            </section>
          )}
        </>
      )}
      <FormError message={error} />
    </Dialog>
  )
}

/** 冲突选择完成后结束原草稿；重试失败则保留输入与真实错误。 */
function useGoalConflict(id: string | undefined, onResolved: () => void) {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    if (
      !waiting ||
      snapshot.conflicts.some((entry) => entry.id === id) ||
      snapshot.pendingIds.includes(id ?? '')
    )
      return
    setWaiting(false)
    if (!snapshot.writeErrors.some((entry) => entry.id === id)) onResolved()
  }, [id, waiting, snapshot, onResolved])
  return () => setWaiting(client.getSnapshot().conflicts.some((entry) => entry.id === id))
}
