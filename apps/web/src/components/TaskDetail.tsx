import type { TaskRow } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { SEGMENT_LABEL, segmentOf } from '../domain/tasks.js'
import { STATUS_LABEL } from '../styles/tokens.js'
import styles from './ItemDetail.module.css'

/**
 * 单条**待办**的详情。
 *
 * ## 为什么需要它
 *
 * 用户看过实际界面后的反馈：「点击一个事项后，效果很难看。你应该展示具体的信息，
 * 而且还要可以编辑、取消和删除。」
 *
 * 做实之前，`DayItemList` 里的待办行**是个 `div`，根本不可点** ——
 * 点待办没有任何反应，连"难看"都谈不上，是"没反应"。
 *
 * ## 与日程详情共用同一套外观
 *
 * 两者都是「一条事情的完整信息 + 对它能做的操作」，所以共用
 * `ItemDetail.module.css` 的版式（同样的标题排版、同样的事实表、同样的底部操作区），
 * 不各写一套 —— 两套必然漂移。
 *
 * ## 三个操作
 *
 * | 操作 | 说明 |
 * |---|---|
 * | **编辑** | 标题、备注、DDL（复用 `TaskForm`） |
 * | **完成 / 取消完成** | 直接在这里切换，不必进编辑表单 |
 * | **删除** | 软删除，失败会明确报错（不静默） |
 */
export interface TaskDetailProps {
  task: TaskRow
  clock: Clock
  /** 用哪一天判断「已逾期」（看历史日期时不该标红） */
  today: string
  busy: boolean
  onEdit: () => void
  onDelete: () => void
  onToggleDone: () => void
  onClose: () => void
}

export function TaskDetail({
  task,
  clock,
  today,
  busy,
  onEdit,
  onDelete,
  onToggleDone,
  onClose,
}: TaskDetailProps) {
  const segment = segmentOf(task, clock, today)
  const done = task.status === 'done'

  return (
    <aside className={styles.panel} aria-label="待办详情">
      <header className={styles.header}>
        {/* 待办没有类型色，用一条中性的竖条占住同样的位置，版式才与日程详情对齐 */}
        <span className={styles.typeBar} data-kind="task" aria-hidden="true" />
        <div className={styles.headText}>
          <h2 className={styles.title}>
            {task.isImportant && (
              <span className={styles.star} title="重点">
                ★
              </span>
            )}
            <span className={done ? styles.titleDone : undefined}>{task.title}</span>
          </h2>
          <div className={styles.meta}>
            <span className="tag">待办</span>
            <span className="tag">{STATUS_LABEL[task.status] ?? task.status}</span>
            {segment === 'overdue' && <span className={styles.dangerTag}>已逾期</span>}
            {segment === 'someday' && <span className="tag">没有截止时间</span>}
            {task.source === 'fudan' && <span className="tag tag-source">教务</span>}
            {task.userModified && <span className="tag">已手动修改</span>}
          </div>
        </div>
        <button type="button" className={styles.close} onClick={onClose} aria-label="关闭详情">
          ✕
        </button>
      </header>

      <dl className={styles.facts}>
        <div className={styles.fact}>
          <dt>截止</dt>
          <dd className="num">
            {task.deadline === null ? (
              // 没有 DDL 是**合法状态**，不是缺数据 —— 如实说清楚它对界面的影响
              <span className={styles.muted}>没有截止时间（不进日历，只在列表里）</span>
            ) : (
              `${clock.formatDateWithWeekday(new Date(task.deadline))} ${clock.formatTime(
                new Date(task.deadline),
              )}`
            )}
          </dd>
        </div>

        {task.description !== null && task.description.length > 0 && (
          <div className={styles.fact}>
            <dt>备注</dt>
            <dd className={styles.description}>{task.description}</dd>
          </div>
        )}

        <div className={styles.fact}>
          <dt>所属时段</dt>
          {/* 「随时可做」是 someday 段的界面名，与待办页保持一致 */}
          <dd>{SEGMENT_LABEL[segment] ?? segment}</dd>
        </div>

        {task.missingFromSource && (
          <div className={styles.fact}>
            <dt>注意</dt>
            <dd className={styles.warning}>
              教务侧已看不到这条了。<strong>没有</strong>删除它，因为教务没显示不等于取消。
            </dd>
          </div>
        )}
      </dl>

      <footer className={styles.actions}>
        <button
          type="button"
          className={done ? 'btn-quiet' : 'btn-primary'}
          onClick={onToggleDone}
          disabled={busy}
        >
          {done ? '取消完成' : '标记完成'}
        </button>
        <button type="button" className="btn-quiet" onClick={onEdit} disabled={busy}>
          编辑
        </button>
        {/* 删除放最后并与其他按钮拉开距离 —— 它是不可逆的那个 */}
        <button
          type="button"
          className={`btn-quiet ${styles.dangerAction}`}
          onClick={onDelete}
          disabled={busy}
        >
          删除
        </button>
      </footer>
    </aside>
  )
}
