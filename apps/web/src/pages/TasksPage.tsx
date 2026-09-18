import { useEffect, useMemo, useState } from 'react'
import type { TaskRow } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState, FreshnessNotice } from '../components/DataState.js'
import { TaskForm, type TaskFormValues } from '../components/TaskForm.js'
import { groupTasks, isFinished } from '../domain/tasks.js'
import styles from './TasksPage.module.css'

/**
 * 待办页 —— 一条列表分四段：已逾期 → 今天到期 → 7 天内及更远 → 随时可做。
 *
 * （A5 已按推荐定案：**不做**「有 DDL / 无 DDL」两个页签 —— 用户的
 * 心理模型是「我现在能做什么」，两个页签会来回切。）
 *
 * ## 「勾选完成后不立即消失」怎么实现的（C1，用户已明确）
 *
 * 用户的原话是：**不立即消失，等下次切回这个页面时再消失**。实现要点在
 * `docs/视图与交互设计.md` §4.2 已写明：
 *
 * > 完成状态要**立即写服务端**（乐观更新），但列表的**过滤动作推迟到页面
 * > 重新进入时**执行 —— 否则「不消失」会变成「永不消失」。
 *
 * 所以这里的做法是：
 *   - 点击勾选 → **立即** `setTaskStatus(id, 'done')`（服务端马上知道）
 *   - 但本次「在场」期间，该条**留在原地、显示为划掉**
 *   - 离开页面再回来 → 组件重新挂载 → `completedThisVisit` 清空 → 它自然消失
 */
export function TasksPage() {
  const { clock, client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<TaskRow | null>(null)
  const [showDone, setShowDone] = useState(false)

  /**
   * 本次「在场」期间刚被勾掉的条目。
   *
   * 用 `useState` 而不是 `useRef`：它要参与渲染。组件卸载即清空 ——
   * 这正是「离开再回来才消失」的实现方式。
   */
  const [completedThisVisit, setCompletedThisVisit] = useState<readonly string[]>([])

  // 每次重新进入页面都从零开始（这就是「下次切回才消失」）
  useEffect(() => {
    setCompletedThisVisit([])
  }, [])

  const now = new Date()
  const today = clock.businessDate(now)

  const tasks = snapshot.tasks.kind === 'ready' ? snapshot.tasks.data : []

  /**
   * 分组用的数据：本次刚勾掉的条目仍然按「未完成」参与分组，
   * 这样它留在原来的段里、只是显示为划掉。
   */
  const forGrouping = useMemo(
    () =>
      tasks.map((task) =>
        completedThisVisit.includes(task.id) ? { ...task, status: 'todo' as const } : task,
      ),
    [tasks, completedThisVisit],
  )

  const groups = useMemo(() => groupTasks(forGrouping, clock, today), [forGrouping, clock, today])
  const finished = useMemo(() => tasks.filter(isFinished), [tasks])

  async function complete(task: TaskRow): Promise<void> {
    // 先记录下来（界面立刻变成划掉且留在原地），再写服务端
    setCompletedThisVisit((prev) => [...prev, task.id])
    await client.setTaskStatus(task.id, 'done')
  }

  async function uncomplete(task: TaskRow): Promise<void> {
    setCompletedThisVisit((prev) => prev.filter((id) => id !== task.id))
    await client.setTaskStatus(task.id, 'todo')
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>待办</h1>
        <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
          新建待办
        </button>
      </header>

      <DataState
        state={snapshot.tasks}
        label="待办"
        onRetry={() => void client.refreshAll()}
        emptyText="还没有待办。"
      >
        {() => (
          <>
            <FreshnessNotice
              cachedAt={snapshot.tasks.kind === 'ready' ? snapshot.tasks.cachedAt : null}
              now={now}
            />

            {groups.length === 0 && <p className="muted">没有未完成的待办。</p>}

            {groups.map((group) => (
              <section key={group.segment} className={styles.section}>
                <h2 className="section-title">
                  {group.label}
                  <span className={styles.count}>{group.tasks.length}</span>
                </h2>
                <ul className={styles.list}>
                  {group.tasks.map((task) => {
                    const done = completedThisVisit.includes(task.id)
                    return (
                      <li key={task.id} className={styles.item}>
                        <input
                          type="checkbox"
                          checked={done}
                          onChange={() => void (done ? uncomplete(task) : complete(task))}
                          aria-label={`${done ? '取消完成' : '完成'}「${task.title}」`}
                        />
                        <button
                          type="button"
                          className={done ? styles.titleDone : styles.title}
                          onClick={() => setEditing(task)}
                        >
                          {task.title}
                        </button>

                        {/* 重要标记在**列表行里**直接切换 —— 不放进表单（§4.2 ③） */}
                        <button
                          type="button"
                          className={task.isImportant ? styles.starOn : styles.starOff}
                          onClick={() =>
                            void client.updateTask(task.id, { isImportant: !task.isImportant })
                          }
                          aria-label={task.isImportant ? '取消重点' : '标为重点'}
                          title={task.isImportant ? '取消重点' : '标为重点'}
                        >
                          ★
                        </button>

                        {task.deadline !== null && (
                          <time className={`num ${styles.deadline}`}>
                            {clock.formatDate(new Date(task.deadline))}{' '}
                            {clock.formatTime(new Date(task.deadline))}
                          </time>
                        )}
                        {task.status === 'in_progress' && <span className="tag">进行中</span>}
                      </li>
                    )
                  })}
                </ul>
              </section>
            ))}

            {completedThisVisit.length > 0 && (
              <p className={styles.visitHint}>
                刚勾掉的 {completedThisVisit.length} 条仍留在原地。<strong>离开这个页面再回来</strong>
                它们才会消失 —— 这样你可以继续看、继续改，不会因为来不及撤销而误操作。
              </p>
            )}

            {/* 已完成折叠区（D2 已按推荐定案：要折叠区，不删） */}
            {finished.length > 0 && (
              <section className={styles.section}>
                <button type="button" className="btn-plain" onClick={() => setShowDone((v) => !v)}>
                  {showDone ? '收起' : `已完成 / 已取消（${String(finished.length)}）`}
                </button>
                {showDone && (
                  <ul className={styles.list}>
                    {finished.map((task) => (
                      <li key={task.id} className={styles.item}>
                        <input
                          type="checkbox"
                          checked={task.status === 'done'}
                          onChange={() =>
                            void client.setTaskStatus(
                              task.id,
                              task.status === 'done' ? 'todo' : 'done',
                            )
                          }
                          aria-label={`切换「${task.title}」的完成状态`}
                        />
                        <span className={styles.titleDone}>{task.title}</span>
                        <span className="tag">
                          {task.status === 'done' ? '已完成' : '已取消'}
                        </span>
                        <button
                          type="button"
                          className="btn-plain"
                          onClick={() => void client.deleteTask(task.id)}
                        >
                          删除
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </DataState>

      {creating && (
        <TaskForm
          clock={clock}
          mode="create"
          onClose={() => setCreating(false)}
          onSubmit={async (values: TaskFormValues) => {
            const ok = await client.createTask({
              title: values.title,
              description: values.description,
              location: values.location,
              deadline: values.deadline,
            })
            if (ok) setCreating(false)
            return ok
          }}
        />
      )}

      {editing !== null && (
        <TaskForm
          clock={clock}
          mode="edit"
          editing={editing}
          onClose={() => setEditing(null)}
          onSubmit={async (values: TaskFormValues) => {
            const ok = await client.updateTask(editing.id, {
              title: values.title,
              description: values.description,
              location: values.location,
              deadline: values.deadline,
            })
            if (ok) setEditing(null)
            return ok
          }}
        />
      )}
    </div>
  )
}
