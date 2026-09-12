import type { EventOccurrence } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { endAtOf } from '../domain/events.js'
import { formatDuration } from '../domain/time.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import styles from './ItemDetail.module.css'

/**
 * 单条日程的详情面板。
 *
 * 两处产品决定（`docs/视图与交互设计.md` §4.1）：
 *   - **准备时段按它自己的时间排**，不强制贴在父前面（C3）
 *   - 抓取来的课程/考试带「教务」小标记；**用户改过之后不再被覆盖**
 *
 * 操作只有三个：加准备时段、修改、删除。
 * **不提供「改类型」** —— 契约里 `type` 不可通过接口修改（改了会造出
 * 「准备时段没有父」这类孤儿记录，旧项目正是这么坏的）。
 *
 * ⚠️ 版式共用 `ItemDetail.module.css`（与待办详情同一份）——
 * 两者是「一条事情的完整信息 + 对它能做的操作」，各写一套样式必然慢慢分叉。
 */

export interface EventDetailProps {
  occurrence: EventOccurrence
  clock: Clock
  /** 父日程标题（仅准备时段需要） */
  parentTitle: string | null
  children: readonly EventOccurrence[]
  busy: boolean
  onAddPreparation: () => void
  onEdit: () => void
  onDelete: () => void
  onClose: () => void
  onSelectChild: (child: EventOccurrence) => void
}

export function EventDetail({
  occurrence,
  clock,
  parentTitle,
  children,
  busy,
  onAddPreparation,
  onEdit,
  onDelete,
  onClose,
  onSelectChild,
}: EventDetailProps) {
  const start = new Date(occurrence.startAt)
  const end = endAtOf(occurrence)
  const typeColor = TYPE_COLOR_VAR[occurrence.type] ?? 'var(--c-type-event)'

  return (
    <aside
      className={styles.panel}
      style={{ ['--item-color' as string]: typeColor }}
      aria-label="日程详情"
    >
      <header className={styles.header}>
        <span className={styles.typeBar} aria-hidden="true" />
        <div className={styles.headText}>
          <h2 className={styles.title}>
            {occurrence.isImportant && (
              <span className={styles.star} title="重点">
                ★
              </span>
            )}
            {occurrence.title}
          </h2>
          <div className={styles.meta}>
            <span className="tag">{TYPE_LABEL[occurrence.type] ?? occurrence.type}</span>
            {occurrence.source === 'fudan' && <span className="tag tag-source">教务</span>}
            {occurrence.userModified && <span className="tag">已手动修改</span>}
            {occurrence.missingFromSource && (
              <span className={styles.warning}>教务侧已不可见</span>
            )}
          </div>
        </div>
        <button type="button" className={styles.close} onClick={onClose} aria-label="关闭详情">
          ✕
        </button>
      </header>

      <dl className={styles.facts}>
        <div className={styles.fact}>
          <dt>时间</dt>
          <dd className="num">
            {occurrence.isAllDay
              ? `${clock.formatDateWithWeekday(start)} 全天`
              : `${clock.formatDateWithWeekday(start)} ${clock.formatTime(start)} – ${clock.formatTime(end)}`}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>时长</dt>
          <dd>{occurrence.isAllDay ? '全天' : formatDuration(occurrence.durationMin)}</dd>
        </div>
        {occurrence.description !== null && occurrence.description.length > 0 && (
          <div className={styles.fact}>
            <dt>说明</dt>
            <dd className={styles.description}>{occurrence.description}</dd>
          </div>
        )}
        {occurrence.parentEventId !== null && (
          <div className={styles.fact}>
            <dt>为谁准备</dt>
            <dd>{parentTitle === null ? '（父日程不在当前显示范围内）' : `《${parentTitle}》`}</dd>
          </div>
        )}
        {occurrence.rrule !== null && (
          <div className={styles.fact}>
            <dt>重复</dt>
            {/* 原样显示规则字符串，不做「通俗化翻译」—— 翻译错了比不翻译更糟 */}
            <dd className={`num ${styles.rrule}`}>{occurrence.rrule}</dd>
          </div>
        )}
        {occurrence.missingFromSource && (
          <div className={styles.fact}>
            <dt>注意</dt>
            <dd className={styles.warning}>
              教务侧已看不到这条了。<strong>没有</strong>删除它，因为教务没显示不等于取消。
            </dd>
          </div>
        )}
      </dl>

      {children.length > 0 && (
        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>准备时段（{children.length}）</h3>
          <ul className={styles.childList}>
            {children.map((child) => (
              <li key={child.id}>
                <button
                  type="button"
                  className={styles.childItem}
                  onClick={() => onSelectChild(child)}
                >
                  <span
                    className={styles.childType}
                    style={{ background: TYPE_COLOR_VAR['preparation'] }}
                    aria-hidden="true"
                  />
                  <span className={styles.childTitle}>{child.title}</span>
                  <span className={`num ${styles.childTime}`}>
                    {clock.formatDateWithWeekday(new Date(child.startAt))}{' '}
                    {clock.formatTime(new Date(child.startAt))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className={styles.actions}>
        {/* 准备时段不能为自己再加准备（契约里准备时段没有子） */}
        {occurrence.type !== 'preparation' && (
          <button type="button" className="btn-quiet" onClick={onAddPreparation} disabled={busy}>
            加准备时段
          </button>
        )}
        <button type="button" className="btn-quiet" onClick={onEdit} disabled={busy}>
          编辑
        </button>
        {/* 删除推到最右：它不可逆，不该和「编辑」挨着 */}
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
