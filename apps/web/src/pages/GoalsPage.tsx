import { useState } from 'react'
import type { GoalRow } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState } from '../components/DataState.js'
import { GoalForm, type GoalFormValues } from '../components/GoalForm.js'
import styles from './GoalsPage.module.css'

/**
 * 目标页 —— 卡片 + 进度条。
 *
 * D2 已按推荐定案：**要「已完成」折叠区**，不是完成即删
 * —— 目标删掉就失去了「这一年我做到了什么」的记录。
 */

export function GoalsPage() {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<GoalRow | null>(null)
  const [showDone, setShowDone] = useState(false)

  const goals = snapshot.goals.kind === 'ready' ? snapshot.goals.data : []
  const active = goals.filter((g) => !isReached(g))
  const reached = goals.filter(isReached)

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>目标</h1>
        <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
          新建目标
        </button>
      </header>

      <DataState
        state={snapshot.goals}
        label="目标"
        onRetry={() => void client.refreshAll()}
        emptyText="还没有设长期目标。"
      >
        {() => (
          <>
            {active.length === 0 && <p className="muted">没有进行中的目标。</p>}

            <div className={styles.cards}>
              {active.map((goal) => (
                <GoalCard
                  key={goal.id}
                  goal={goal}
                  onEdit={() => setEditing(goal)}
                  onStep={(delta) =>
                    void client.updateGoal(goal.id, {
                      currentValue: Math.max(0, goal.currentValue + delta),
                    })
                  }
                />
              ))}
            </div>

            {reached.length > 0 && (
              <section className={styles.doneSection}>
                <button type="button" className="btn-plain" onClick={() => setShowDone((v) => !v)}>
                  {showDone ? '收起' : `已达成的目标（${String(reached.length)}）`}
                </button>
                {showDone && (
                  <div className={styles.cards}>
                    {reached.map((goal) => (
                      <GoalCard
                        key={goal.id}
                        goal={goal}
                        onEdit={() => setEditing(goal)}
                        onStep={(delta) =>
                          void client.updateGoal(goal.id, {
                            currentValue: Math.max(0, goal.currentValue + delta),
                          })
                        }
                      />
                    ))}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </DataState>

      {creating && (
        <GoalForm
          mode="create"
          onClose={() => setCreating(false)}
          onSubmit={async (values: GoalFormValues) => {
            const ok = await client.createGoal({
              title: values.title,
              targetValue: values.targetValue,
              currentValue: values.currentValue,
              unit: values.unit,
            })
            if (ok) setCreating(false)
            return ok
          }}
        />
      )}

      {editing !== null && (
        <GoalForm
          mode="edit"
          editing={editing}
          onClose={() => setEditing(null)}
          onSubmit={async (values: GoalFormValues) => {
            const ok = await client.updateGoal(editing.id, {
              title: values.title,
              targetValue: values.targetValue,
              currentValue: values.currentValue,
              unit: values.unit,
            })
            if (ok) setEditing(null)
            return ok
          }}
        />
      )}
    </div>
  )
}

function GoalCard({
  goal,
  onEdit,
  onStep,
}: {
  goal: GoalRow
  onEdit: () => void
  onStep: (delta: number) => void
}) {
  const target = goal.targetValue
  const ratio = target === null || target <= 0 ? null : Math.min(1, goal.currentValue / target)
  const percent = ratio === null ? null : Math.round(ratio * 100)

  return (
    <article className={styles.card}>
      <header className={styles.cardHead}>
        <button type="button" className={styles.cardTitle} onClick={onEdit}>
          {goal.title}
        </button>
        <span className={styles.progressText}>
          {target === null
            ? `${String(goal.currentValue)}${goal.unit ?? ''}`
            : `${String(goal.currentValue)}/${String(target)}${goal.unit ?? ''}`}
        </span>
      </header>

      {ratio === null ? (
        // 没有目标值时不画进度条 —— 画一条空条等于暗示「进度是 0%」
        <p className="muted">未按数值衡量</p>
      ) : (
        <>
          <div
            className={styles.track}
            role="progressbar"
            aria-valuenow={goal.currentValue}
            aria-valuemin={0}
            aria-valuemax={target ?? undefined}
            aria-label={`${goal.title} 进度`}
          >
            <div className={styles.fill} style={{ width: `${String(percent ?? 0)}%` }} />
          </div>
          <span className={styles.percent}>{percent}%</span>
        </>
      )}

      <footer className={styles.cardActions}>
        <button type="button" className="btn-plain" onClick={() => onStep(1)}>
          +1
        </button>
        <button type="button" className="btn-plain" onClick={() => onStep(-1)}>
          −1
        </button>
        {goal.description !== null && goal.description.length > 0 && (
          <span className={styles.cardDesc}>{goal.description}</span>
        )}
      </footer>
    </article>
  )
}

/** 达成 = 有目标值且当前值已到（没有目标值的永远算「进行中」） */
function isReached(goal: GoalRow): boolean {
  return goal.targetValue !== null && goal.currentValue >= goal.targetValue
}
