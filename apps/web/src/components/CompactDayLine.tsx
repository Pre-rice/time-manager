import { useMemo } from 'react'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { axisTicks, layoutCompactDay } from '../domain/compactDay.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import styles from './CompactDayLine.module.css'

/**
 * 紧凑横向分布线 —— 一天的**事务分布**，压成一条横轴。
 *
 * ## 为什么取代了原来的垂直时间轴
 *
 * 用户看过实际界面后的原话：
 *
 * > 每日视图不要采用现在这种模式。应该用上方一条线，简洁地标明一天内的事务分布、
 * > 当前时间，用颜色区分事务类型。如果是日程就是一条，待办就是一竖标明截止时间。
 * > 然后这条线下方再依次列出今天的事项，这样空间利用更高效。
 *
 * 原来的垂直轴 18 小时 × 56 px = 1008 px，还要自己内部滚动（那个「右边大滑条」）。
 * 一条横轴只要几十像素，具体信息交给下方的列表。
 *
 * ## 用户明确要求的四条（不能改）
 *
 * 1. **横条上只有颜色** —— 不写标题、不写时间、不写图标、不写「教务」标记。
 *    所以横条里是空的，可读性由 `aria-label` 与下方列表承担。
 * 2. **全天日程放在开头** —— 它们没有时间点，不进横轴，由调用方放在列表最前。
 * 3. **无 DDL 的待办不进这个视图** —— 调用方不传进来即可。
 * 4. **整页只有一条滚动** —— 本组件自身**不滚动**，高度是固定的。
 *
 * ## 重叠怎么处理
 *
 * 同时重叠的日程上下错开成多行，行数由数据决定。轴带的高度有上限
 * （`COMPACT_LINE_BAND_HEIGHT_PX`），超出后**每条变矮而不是互相遮挡**。
 */
export interface CompactDayLineProps {
  /** 当天**有时刻**的日程 */
  occurrences: readonly EventOccurrence[]
  /** 当天到期的待办（只传有 DDL 的；无 DDL 的没有时间点，放不上横轴） */
  tasks: readonly TaskRow[]
  clock: Clock
  /** 布局的是哪一天（业务日期串）——「现在」竖线只在今天才画 */
  isoDate: string
  /** 当前时刻。由调用方传入（它每分钟跳一次），组件自己不看时钟 */
  now: Date
  /** 点横条时的回调 */
  onSelectEvent: (occurrence: EventOccurrence) => void
  /** 准备时段的父标题（仅用于 `aria-label`，横条上不显示文字） */
  parentTitleOf?: (parentEventId: string) => string | null
}

/** 横条的可访问名。横条上没有文字，屏幕阅读器只能靠这里。 */
function barLabel(
  occ: EventOccurrence,
  clock: Clock,
  parentTitleOf?: (id: string) => string | null,
): string {
  const type = TYPE_LABEL[occ.type] ?? '日程'
  const start = clock.formatTime(new Date(occ.startAt))
  const end = clock.formatTime(new Date(new Date(occ.startAt).getTime() + occ.durationMin * 60_000))
  const parts = [`${type}：${occ.title}`, `${start} 至 ${end}`]
  if (occ.isImportant) parts.push('重要')
  if (occ.parentEventId !== null && parentTitleOf !== undefined) {
    const parent = parentTitleOf(occ.parentEventId)
    if (parent !== null) parts.push(`为《${parent}》准备`)
  }
  if (occ.source === 'fudan') parts.push('来自教务')
  return parts.join('，')
}

export function CompactDayLine({
  occurrences,
  tasks,
  clock,
  isoDate,
  now,
  onSelectEvent,
  parentTitleOf,
}: CompactDayLineProps) {
  const layout = useMemo(
    () => layoutCompactDay(occurrences, tasks, clock, isoDate, now),
    [occurrences, tasks, clock, isoDate, now],
  )
  const ticks = useMemo(() => axisTicks(), [])

  /** 轴带实际用了几行 —— 渲染层按它算每行高度 */
  const rowCount = layout.bars[0]?.rowCount ?? 1

  return (
    <div className={styles.wrap}>
      <div
        className={styles.band}
        style={{ ['--rows' as string]: String(rowCount) }}
        role="img"
        aria-label={`一天的事务分布，共 ${String(layout.bars.length)} 条日程、${String(
          layout.deadlines.length,
        )} 个截止时刻`}
      >
        {/* 横轴本身 */}
        <div className={styles.axis} aria-hidden="true" />

        {/* 小时刻度：每 N 小时一条发丝线。全部 24 条太密，会与轴抢视线 */}
        <div className={styles.grid} aria-hidden="true">
          {ticks.map((tick) => (
            <span key={tick.hour} className={styles.gridLine} style={{ left: `${tick.leftPct}%` }} />
          ))}
        </div>

        {/* 日程：只有颜色，没有文字 */}
        {layout.bars.map((bar) => (
          <button
            key={bar.occurrence.id}
            type="button"
            className={styles.bar}
            style={{
              left: `${bar.leftPct}%`,
              width: `${bar.widthPct}%`,
              top: `calc(var(--bar-h) * (var(--rows) - 1 - ${String(bar.row)}))`,
              background: TYPE_COLOR_VAR[bar.occurrence.type] ?? 'var(--c-type-event)',
              opacity: bar.occurrence.missingFromSource ? 0.45 : 1,
            }}
            title={barLabel(bar.occurrence, clock, parentTitleOf)}
            aria-label={barLabel(bar.occurrence, clock, parentTitleOf)}
            onClick={() => onSelectEvent(bar.occurrence)}
          />
        ))}

        {/* 待办：截止时刻上一根竖线。它只是**刻度**，具体信息在下方列表里 */}
        {layout.deadlines.map((mark) => (
          <div
            key={mark.taskId}
            className={styles.deadline}
            style={{ left: `${mark.atPct}%` }}
            title={`待办截止 ${mark.timeLabel}：${mark.title}`}
            aria-hidden="true"
          />
        ))}

        {/* 现在：贯穿轴带的竖线 + 一个点 */}
        {layout.nowPct !== null && (
          <div
            className={styles.now}
            style={{ left: `${layout.nowPct}%` }}
            aria-hidden="true"
            data-testid="now-line"
          />
        )}
      </div>

      {/* 时刻标签放在轴下方，不占横条内部空间 */}
      <div className={styles.ticks} aria-hidden="true">
        {ticks
          .filter((tick) => tick.hour < 24)
          .map((tick) => (
            <span
              key={tick.hour}
              className={styles.tickLabel}
              /* 首尾贴边，否则会被容器裁掉一半 */
              {...(tick.hour === 0 ? { 'data-edge': 'start' } : {})}
              style={{ left: `${tick.leftPct}%` }}
            >
              {String(tick.hour)}
            </span>
          ))}
      </div>

      {layout.bars.length === 0 && layout.deadlines.length === 0 && (
        <p className={styles.empty}>这一天没有带时刻的安排。</p>
      )}

      {rowCount > 1 && <p className={styles.note}>有日程时间重叠，已上下错开 {rowCount} 层显示。</p>}
    </div>
  )
}
