import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { endAtOf } from '../domain/events.js'
import { segmentOf } from '../domain/tasks.js'
import {
  DAY_DETAIL_HEIGHT_PX,
  DAY_ROW_HEIGHT_PX,
  TYPE_COLOR_VAR,
  TYPE_LABEL,
} from '../styles/tokens.js'
import styles from './DayItemList.module.css'

/**
 * 刻度带下方的**事项列表** —— 当天具体有什么，全在这里。
 *
 * ## 形态是用户逐轮定稿的（规格见 `docs/视图与交互设计.md` §8.2 / §8.3）
 *
 * 一行是**五列**：
 *
 * ```
 * 时间(78)  标记(16)   标题(1fr)              地点(auto)   类型描述(auto)
 * 07:00–07:45  ●       早读                    图书馆 3 楼   日程
 * 18:00        ☐       小组项目分工                          待办
 * 昨天         ☐       交高数作业  逾期        图书馆 1 楼   待办
 * ```
 *
 * - **时间在最左**，但离容器左端留一段距离（用户：「紧贴很难看」）。
 *   日程显示**完整起止**，待办**只显示 ddl**。
 * - **右边不再是「时间 · 地点」一长串**（用户：「显示两个时间太重复了」）：
 *   地点单独一列，最右边是**类型描述**（不框起来）。
 * - **标记列**：日程＝圆点，待办＝完成框，两者同列居中 —— 所以时间列一定对齐。
 * - **逾期待办置顶**，时间列放**相对时间**（昨天 / 前天 / 3天前）并标红，
 *   标题右边再加红色的「**逾期**」二字。用户：「下面是红色的已经看得出来了」，
 *   所以**没有「逾期待办」小节标题**。
 *
 * ## 就地展开
 *
 * 点一行 → **就在那一行下面**展开（不是右边单独一列）。展开区：
 * 只有外面一个大框、中间一条与外框同色的分隔线、下方那一半**只有一行**：
 * 左边描述（过长省略号）、右边三个按钮。同一时刻**只展开一个**（手风琴）。
 */

export interface DayItemListProps {
  allDay: readonly EventOccurrence[]
  timed: readonly EventOccurrence[]
  /** 当天到期的待办。**函数内部会滤掉无 DDL 的**，调用方不必先过滤 */
  tasks: readonly TaskRow[]
  clock: Clock
  /** 哪一天（业务日期串）——判断待办是否已逾期 */
  today: string
  /** 当前展开的日程 id */
  expandedId: string | null
  /** 当前展开的待办 id（与 `expandedId` 分开：两种 id 空间不同，不该混成一个字段） */
  expandedTaskId: string | null
  parentTitleOf: (parentEventId: string) => string | null
  onToggleEvent: (occurrence: EventOccurrence) => void
  onToggleTask: (task: TaskRow) => void
  onToggleDone: (taskId: string) => void
  /**
   * **本次进入页面期间刚「结束掉」的**待办 —— id → 是怎么结束的。
   *
   * 用户定的 C1（`docs/视图与交互设计.md` §C1）：**勾选完成后不立即消失，
   * 等下次切回这个页面时才消失**。用户后来补充：**点「取消」也一样**
   * （「和完成待办是一样的逻辑」）—— 取消也是「结束」，凭什么它秒消失。
   *
   * 所以这些条目要**继续留在列表里**，画成划掉的样子；真正的过滤发生在
   * 页面重新进入时（集合随页面卸载而清空）。
   *
   * `'done'` 与 `'missed'` 分开记：只有 `'done'` 才把勾选框画成勾上，
   * `'missed'` 只是划掉（它并没有完成）。
   *
   * 移动端 `TodayScreen` 早就是这套做法，这里是照它对齐。
   */
  finishedNow: Readonly<Record<string, FinishKind>>
  /**
   * 展开区里的三个动作。**都是可选的** —— 不传就不渲染那颗按钮。
   * 日历页是「看某一天」的地方，不做写操作入口，所以它一个都不传。
   */
  onEditEvent?: (occurrence: EventOccurrence) => void
  onEditTask?: (task: TaskRow) => void
  onCancelTask?: (task: TaskRow) => void
  onDeleteEvent?: (occurrence: EventOccurrence) => void
  onDeleteTask?: (task: TaskRow) => void
  /** 正在提交中的条目 id —— 用于禁用勾选框，避免连点 */
  busyIds: readonly string[]
}

type Row =
  | { kind: 'event'; at: string | null; occurrence: EventOccurrence }
  | { kind: 'task'; at: string; task: TaskRow; overdue: boolean; relDay: string | null }

/**
 * 待办是怎么「结束」的。
 * `done` = 做完了（勾选框画勾）；`missed` = 该做没做成（界面上的「取消」按钮，只划掉）。
 */
export type FinishKind = 'done' | 'missed'

/** 「欠了多久」的相对说法 —— 逾期更关注时间的相对关系 */
export function overdueLabel(clock: Clock, today: string, deadline: string): string {
  const DAY_MS = 24 * 60 * 60 * 1000
  const diff = Math.round(
    (new Date(`${today}T00:00:00`).getTime() -
      new Date(`${clock.businessDate(new Date(deadline))}T00:00:00`).getTime()) /
      DAY_MS,
  )
  if (diff <= 1) return '昨天'
  if (diff === 2) return '前天'
  return `${String(diff)}天前`
}

export function DayItemList({
  allDay,
  timed,
  tasks,
  clock,
  today,
  expandedId,
  expandedTaskId,
  parentTitleOf,
  onToggleEvent,
  onToggleTask,
  onToggleDone,
  finishedNow,
  onEditEvent,
  onEditTask,
  onCancelTask,
  onDeleteEvent,
  onDeleteTask,
  busyIds,
}: DayItemListProps) {
  // 用户明确要求：无 DDL 的待办不进这个列表
  const dated = tasks.filter((t) => t.deadline !== null)
  // 逾期置顶；**从早到晚**排（欠得最久的在最上面）
  const overdueTasks = dated
    .filter((t) => segmentOf(t, clock, today) === 'overdue')
    .sort((a, b) => (a.deadline ?? '').localeCompare(b.deadline ?? ''))
  // **只列今天到期的**（`segmentOf` 是按真实 DDL 日期算的，不看数据来自哪里）
  const todayTasks = dated.filter((t) => segmentOf(t, clock, today) === 'today')

  const rows: Row[] = [
    ...overdueTasks.map((task): Row => ({
      kind: 'task',
      at: '',
      task,
      overdue: true,
      relDay: overdueLabel(clock, today, task.deadline as string),
    })),
    ...allDay.map((occ): Row => ({ kind: 'event', at: null, occurrence: occ })),
    ...timed.map((occ): Row => ({ kind: 'event', at: occ.startAt, occurrence: occ })),
    ...todayTasks.map((task): Row => ({
      kind: 'task',
      at: task.deadline as string,
      task,
      overdue: false,
      relDay: null,
    })),
  ].sort((a, b) => {
    // 逾期的整组在最前，组内保持传入顺序（已按 DDL 从早到晚排过）
    const ao = a.kind === 'task' && a.overdue ? 0 : 1
    const bo = b.kind === 'task' && b.overdue ? 0 : 1
    if (ao !== bo) return ao - bo
    if (ao === 0) return 0
    // 全天（at === null）排在当天时间序列之前
    if (a.at === null && b.at !== null) return -1
    if (a.at !== null && b.at === null) return 1
    return (a.at ?? '').localeCompare(b.at ?? '')
  })

  const nothing = rows.length === 0

  return (
    <div
      className={styles.wrap}
      style={
        {
          '--row-h': `${String(DAY_ROW_HEIGHT_PX)}px`,
          '--detail-h': `${String(DAY_DETAIL_HEIGHT_PX)}px`,
        } as React.CSSProperties
      }
    >
      <ul className={styles.list}>
        {rows.map((row) =>
          row.kind === 'event' ? (
            <li
              key={row.occurrence.id}
              className={styles.item}
              data-open={expandedId === row.occurrence.id ? 'true' : 'false'}
            >
              <RowButton
                time={row.at === null ? '全天' : timeRange(clock, row.occurrence)}
                mark="dot"
                color={TYPE_COLOR_VAR[row.occurrence.type] ?? 'var(--c-type-event)'}
                title={row.occurrence.title}
                star={row.occurrence.isImportant}
                parent={
                  row.occurrence.parentEventId === null
                    ? null
                    : parentTitleOf(row.occurrence.parentEventId)
                }
                loc={row.occurrence.location}
                kind={TYPE_LABEL[row.occurrence.type] ?? row.occurrence.type}
                overdueTag={false}
                onClick={() => onToggleEvent(row.occurrence)}
              />
              <Detail
                open={expandedId === row.occurrence.id}
                desc={row.occurrence.description}
                onEdit={onEditEvent === undefined ? null : () => onEditEvent(row.occurrence)}
                onCancel={null}
                onDelete={onDeleteEvent === undefined ? null : () => onDeleteEvent(row.occurrence)}
              />
            </li>
          ) : (
            <li
              key={row.task.id}
              className={styles.item}
              data-open={expandedTaskId === row.task.id ? 'true' : 'false'}
            >
              <div className={styles.rowWrap}>
                <input
                  type="checkbox"
                  className={styles.check}
                  /*
                   * C1：刚结束的**不移除**，只是画出来。
                   * 只有「完成」才勾上；「取消」（missed）不勾 —— 它没做完。
                   * 再点一次可以取消完成（与移动端一致，无障碍名会变成「取消完成：…」）。
                   */
                  checked={finishedNow[row.task.id] === 'done'}
                  disabled={busyIds.includes(row.task.id)}
                  onChange={() => onToggleDone(row.task.id)}
                  aria-label={
                    finishedNow[row.task.id] === 'done'
                      ? `取消完成「${row.task.title}」`
                      : `完成「${row.task.title}」`
                  }
                />
                <RowButton
                  done={finishedNow[row.task.id] !== undefined}
                  time={
                    row.overdue && row.relDay !== null
                      ? row.relDay
                      : row.at === ''
                        ? '—'
                        : clock.formatTime(new Date(row.at))
                  }
                  mark="check"
                  color={null}
                  title={row.task.title}
                  star={row.task.isImportant}
                  parent={null}
                  loc={row.task.location}
                  kind="待办"
                  overdueTag={row.overdue}
                  overdue={row.overdue}
                  onClick={() => onToggleTask(row.task)}
                />
              </div>
              <Detail
                open={expandedTaskId === row.task.id}
                desc={row.task.description}
                onEdit={onEditTask === undefined ? null : () => onEditTask(row.task)}
                onCancel={onCancelTask === undefined ? null : () => onCancelTask(row.task)}
                onDelete={onDeleteTask === undefined ? null : () => onDeleteTask(row.task)}
              />
            </li>
          ),
        )}
      </ul>

      {nothing && <p className={styles.empty}>今天没有带时刻的安排。</p>}
    </div>
  )
}

/** 07:00–07:45 —— 左边显示**完整的持续时间**，右边不再重复 */
function timeRange(clock: Clock, occ: EventOccurrence): string {
  return `${clock.formatTime(new Date(occ.startAt))}–${clock.formatTime(endAtOf(occ))}`
}

/**
 * 行本体。**不包含勾选框** —— `<button>` 里嵌 `<input>` 是无效 HTML，
 * 且键盘行为会变得难以预料（Tab 焦点顺序、空格键归谁）。
 * 所以待办行是「勾选框 + 这个 button」两个兄弟节点，各自占一列。
 */
function RowButton({
  time,
  mark,
  color,
  title,
  star,
  parent,
  loc,
  kind,
  overdueTag,
  overdue,
  done,
  onClick,
}: {
  time: string
  mark: 'dot' | 'check'
  color: string | null
  title: string
  star: boolean
  parent: string | null
  loc: string | null
  kind: string
  overdueTag: boolean
  overdue?: boolean
  /** 刚勾选完成（本次进入页面期间）—— 画成划掉的样子 */
  done?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={[
        styles.row,
        overdue === true ? styles.rowOverdue : '',
        done === true ? styles.rowDone : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={onClick}
    >
      <time className={`num ${styles.time}`}>{time}</time>
      {mark === 'dot' ? (
        <span
          className={styles.dot}
          style={{ background: color ?? undefined }}
          aria-hidden="true"
        />
      ) : (
        <span className={styles.checkCell} aria-hidden="true" />
      )}
      <span className={styles.title}>
        {star && (
          <span className={styles.star} title="重点">
            ★{' '}
          </span>
        )}
        <span className={styles.titleText}>{title}</span>
        {parent !== null && <span className={styles.parent}>为《{parent}》</span>}
        {overdueTag && <span className={styles.overdueTag}>逾期</span>}
      </span>
      <span className={styles.loc}>{loc ?? ''}</span>
      <span className={styles.kind}>{kind}</span>
    </button>
  )
}

/**
 * 展开区。**高度固定**（`--detail-h`）：行 + 这一半 = 展开后的总高。
 * 里面只有一行：左边描述（过长省略号、绝不换行），右边三个按钮。
 * 上半与下半之间那条线，颜色与外面那个框一致。
 */
function Detail({
  open,
  desc,
  onEdit,
  onCancel,
  onDelete,
}: {
  open: boolean
  desc: string | null
  onEdit: (() => void) | null
  onCancel: (() => void) | null
  onDelete: (() => void) | null
}) {
  return (
    <div className={styles.reveal} inert={!open}>
      {/* 中间这层只负责「裁剪」：高度归零时把里面的东西（含分隔线）一并裁掉 */}
      <div className={styles.clip}>
        <div className={styles.detail}>
          <p className={styles.desc}>{desc ?? ''}</p>
          <div className={styles.actions}>
            {onEdit !== null && (
              <button type="button" className={styles.textBtn} onClick={onEdit}>
                编辑
              </button>
            )}
            {onCancel !== null && (
              <button type="button" className={styles.textBtn} onClick={onCancel}>
                取消
              </button>
            )}
            {onDelete !== null && (
              <button
                type="button"
                className={`${styles.textBtn} ${styles.dangerBtn}`}
                onClick={onDelete}
              >
                删除
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
