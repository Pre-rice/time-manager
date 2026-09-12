import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { endAtOf } from '../domain/events.js'
import { segmentOf } from '../domain/tasks.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import styles from './DayItemList.module.css'

/**
 * 横轴下方的**事项列表** —— **当天**具体有什么，全在这里。
 *
 * ## 为什么这个列表是主角
 *
 * 用户看过实际界面后定的形态：横轴上**只有颜色**，所以「今天有什么」这件事
 * 完全由这个列表承担。用户明确要求的三条：
 *
 *   1. **全天日程排在最前**（它们没有时刻，排在时间序列里没有位置）
 *   2. **无 DDL 的待办不列出**（它们没有时间点，混进「今天的时间序列」
 *      会让人以为「今天必须做完」）
 *   3. 时刻 + 标题 + 类型色点，按时间依次排
 *
 * ## 排序与「只列今天」（改过两次，根因写在下面）
 *
 * 初版把待办与日程**按绝对时刻混排**，实机一看就不对：DDL 在未来几天的待办
 * （`+2` / `+5` 天）与今天的日程挤在同一列里，时间列看着完全乱序
 * （17:00 / 22:00 / 18:00 / 03:00 …）。
 *
 * **根因**：把「**今天的时间序列**」与「**未来几天到期的待办**」混成了一件事。
 * 用户说的就是「今天的事项」。
 *
 * 现在的顺序：
 *
 * ```
 * [已逾期的待办]  ← 与今天无关但需要立刻处理，置顶并红标（不属时间序列）
 * [全天日程]      ← 用户要求排在最前
 * [今天的事项]    ← 今天开始的日程 + **今天到期**的待办，按时刻混排
 * ```
 *
 * 「未来几天到期」的待办**不在这里** —— 它们在「待办」页按时段分组显示。
 * 放在今天页会与「今天」这个语义冲突，也会让时间列看着是乱的。
 */

export interface DayItemListProps {
  allDay: readonly EventOccurrence[]
  timed: readonly EventOccurrence[]
  /** 当天到期的待办。**函数内部会滤掉无 DDL 的**，调用方不必先过滤 */
  tasks: readonly TaskRow[]
  clock: Clock
  /** 哪一天（业务日期串）——判断待办是否已逾期 */
  today: string
  /** 当前选中的日程（用于高亮那一行）。传 `null` 表示没有选中日程 */
  selectedId: string | null
  /** 当前选中的待办（与 `selectedId` 分开：两种 id 空间不同，不该混成一个字段） */
  selectedTaskId: string | null
  parentTitleOf: (parentEventId: string) => string | null
  onSelectEvent: (occurrence: EventOccurrence) => void
  /** 点待办 → 打开待办详情（可编辑/完成/删除） */
  onSelectTask: (task: TaskRow) => void
  onToggleTask: (taskId: string) => void
  /** 正在提交中的条目 id —— 用于禁用勾选框，避免连点 */
  busyIds: readonly string[]
}

type Row =
  | { kind: 'event'; at: string | null; occurrence: EventOccurrence }
  | { kind: 'task'; at: string; task: TaskRow }

export function DayItemList({
  allDay,
  timed,
  tasks,
  clock,
  today,
  selectedId,
  selectedTaskId,
  parentTitleOf,
  onSelectEvent,
  onSelectTask,
  onToggleTask,
  busyIds,
}: DayItemListProps) {
  // 用户明确要求：无 DDL 的待办不进这个列表
  const dated = tasks.filter((t) => t.deadline !== null)
  // 逾期与「今天」分开：逾期的不属于今天的时间序列，混排会把它挤在最上面
  const overdueTasks = dated
    .filter((t) => segmentOf(t, clock, today) === 'overdue')
    .sort((a, b) => (a.deadline ?? '').localeCompare(b.deadline ?? ''))
  // **只列今天到期的**（`segmentOf` 是按真实 DDL 日期算的，不看数据来自哪里）
  const todayTasks = dated.filter((t) => segmentOf(t, clock, today) === 'today')

  const todayRows: Row[] = [
    ...timed.map((occ): Row => ({ kind: 'event', at: occ.startAt, occurrence: occ })),
    ...todayTasks.map((task): Row => ({ kind: 'task', at: task.deadline as string, task })),
  ].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))

  const nothing = allDay.length === 0 && overdueTasks.length === 0 && todayRows.length === 0

  return (
    <div className={styles.wrap}>
      {/* 1) 已逾期的待办 —— 置顶并红色标出。它们不属于「今天的时间序列」 */}
      {overdueTasks.length > 0 && (
        <ul className={styles.list}>
          {overdueTasks.map((task) => (
            <li key={task.id}>
              <TaskRowItem
                task={task}
                clock={clock}
                overdue
                busy={busyIds.includes(task.id)}
                selected={selectedTaskId === task.id}
                onToggle={onToggleTask}
                onSelect={onSelectTask}
              />
            </li>
          ))}
        </ul>
      )}

      {/* 2) 全天日程**排在最前**（「今天」这一整天） */}
      {allDay.length > 0 && (
        <ul className={styles.list}>
          {allDay.map((occ) => (
            <li key={occ.id}>
              <button
                type="button"
                className={selectedId === occ.id ? styles.rowSelected : styles.row}
                onClick={() => onSelectEvent(occ)}
              >
                <span className={`num ${styles.time}`}>全天</span>
                <span
                  className={styles.dot}
                  style={{ background: TYPE_COLOR_VAR[occ.type] ?? 'var(--c-type-event)' }}
                  aria-hidden="true"
                />
                <span className={styles.title}>
                  {occ.isImportant && (
                    <span className={styles.star} title="重点">
                      ★{' '}
                    </span>
                  )}
                  {occ.title}
                </span>
                <span className={styles.tags}>
                  <span className={styles.typeTag}>{TYPE_LABEL[occ.type] ?? occ.type}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* 3) 当天的其余事项，按时刻依次排 */}
      {todayRows.length > 0 && (
        <ul className={styles.list}>
          {todayRows.map((row) =>
            row.kind === 'event' ? (
              <li key={row.occurrence.id}>
                <EventRow
                  occ={row.occurrence}
                  clock={clock}
                  selected={selectedId === row.occurrence.id}
                  parentTitle={
                    row.occurrence.parentEventId === null
                      ? null
                      : parentTitleOf(row.occurrence.parentEventId)
                  }
                  onSelect={onSelectEvent}
                />
              </li>
            ) : (
              <li key={row.task.id}>
                <TaskRowItem
                  task={row.task}
                  clock={clock}
                  overdue={false}
                  busy={busyIds.includes(row.task.id)}
                  selected={selectedTaskId === row.task.id}
                  onToggle={onToggleTask}
                  onSelect={onSelectTask}
                />
              </li>
            ),
          )}
        </ul>
      )}

      {nothing && <p className={styles.empty}>今天没有带时刻的安排。</p>}
    </div>
  )
}

function EventRow({
  occ,
  clock,
  selected,
  parentTitle,
  onSelect,
}: {
  occ: EventOccurrence
  clock: Clock
  selected: boolean
  parentTitle: string | null
  onSelect: (occ: EventOccurrence) => void
}) {
  const start = new Date(occ.startAt)
  return (
    <button
      type="button"
      className={selected ? styles.rowSelected : styles.row}
      onClick={() => onSelect(occ)}
    >
      <time className={`num ${styles.time}`}>{clock.formatTime(start)}</time>
      <span
        className={styles.dot}
        style={{ background: TYPE_COLOR_VAR[occ.type] ?? 'var(--c-type-event)' }}
        aria-hidden="true"
      />
      <span className={styles.title}>
        {occ.isImportant && (
          <span className={styles.star} title="重点">
            ★{' '}
          </span>
        )}
        {occ.title}
        {occ.parentEventId !== null && parentTitle !== null && (
          <span className={styles.parent}> 为《{parentTitle}》</span>
        )}
      </span>
      <span className={styles.tags}>
        {occ.source === 'fudan' && <span className={styles.sourceTag}>教务</span>}
        {occ.missingFromSource && <span className={styles.missing}>教务侧已不可见</span>}
        <span className={styles.endTime}>
          {clock.formatTime(start)}–{clock.formatTime(endAtOf(occ))}
        </span>
      </span>
    </button>
  )
}

function TaskRowItem({
  task,
  clock,
  overdue,
  busy,
  selected,
  onToggle,
  onSelect,
}: {
  task: TaskRow
  clock: Clock
  overdue: boolean
  busy: boolean
  selected: boolean
  onToggle: (taskId: string) => void
  onSelect: (task: TaskRow) => void
}) {
  return (
    /*
     * ⚠️ 结构是「勾选框 + 可点主区」，**不是把主区做成 button 再把 checkbox 塞进去**。
     *
     * `<button>` 里嵌 `<input>` 是无效 HTML，且键盘行为会变得难以预料
     * （Tab 焦点顺序、空格键归谁）。所以外层是普通容器，主区自己是一个 button。
     *
     * 改之前这里整个是个 `div`，**点待办没有任何反应** —— 用户报的
     * 「点击一个事项后效果很难看」里，待办这一半其实是「没反应」。
     */
    <div className={styles.rowWithCheck}>
      <input
        type="checkbox"
        className={styles.check}
        checked={false}
        disabled={busy}
        onChange={() => onToggle(task.id)}
        aria-label={`完成「${task.title}」`}
      />
      <button
        type="button"
        className={selected ? styles.rowSelected : styles.row}
        onClick={() => onSelect(task)}
      >
        <time className={`num ${styles.time}`}>
          {task.deadline === null ? '—' : clock.formatTime(new Date(task.deadline))}
        </time>
        <span className={styles.taskMark} aria-hidden="true" />
        <span className={styles.title}>
          {task.isImportant && (
            <span className={styles.star} title="重点">
              ★{' '}
            </span>
          )}
          {task.title}
        </span>
        <span className={styles.tags}>
          {overdue && <span className={styles.overdue}>已逾期</span>}
          <span className={styles.typeTag}>待办</span>
        </span>
      </button>
    </div>
  )
}
