import { useMemo } from 'react'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { hourNotches, layoutDayBand } from '../domain/compactDay.js'
import {
  DAY_AXIS_TOP_PX,
  DAY_BAND_HEIGHT_PX,
  DAY_BAND_TOTAL_PX,
  DAY_BAR_HEIGHT_PX,
  DAY_BAR_TOP_PX,
  DAY_LABEL_LINE_PX,
  DAY_LABEL_STEP_HOURS,
  DAY_LABEL_TOP_GAP_PX,
  DAY_NOTCH_HEIGHT_PX,
  DAY_NOW_HEIGHT_PX,
  DAY_NOW_WIDTH_PX,
  DAY_RAIL_HEIGHT_PX,
  DAY_RAIL_TOP_PX,
  DAY_RAIL_WIDTH_PX,
  DAY_STRONG_HOURS,
  TYPE_COLOR_VAR,
  TYPE_LABEL,
} from '../styles/tokens.js'
import styles from './CompactDayLine.module.css'

/**
 * 刻度带 —— 一天的**事务分布**，压成一条 24 小时的横轴。
 *
 * ## 形态是用户逐轮定稿的（规格见 `docs/视图与交互设计.md` §8.1）
 *
 * | | |
 * |---|---|
 * | 方向 | 横向，00:00–24:00 平分为 24 等份 |
 * | 日程 | **6px 高的圆角横条**，底边**压在标尺线上**；条内**没有任何文字/图标** |
 * | 重叠 | **不分层** —— 按开始时刻升序画，**晚的盖住早的** |
 * | 待办 | 截止时刻一根 **3px 宽、12px 高**的圆角竖线 |
 * | 现在 | 与待办竖线**同宽同高同圆角同位置**，只多一根顶端横线 → **类 T 形**；<br>颜色是**浅蓝 + 一圈黑边**（比强调色更显眼），黑边沿着**整个 T 的轮廓**一圈 |
 * | 刻度 | **每个整数时刻**一根 4px 的「尺子式」突出（0→24 共 25 根） |
 * | 数字 | **每 3 小时一个**（0/3/…/24 共 9 个）；深灰 = 0/6/12/18/24，其余浅灰 |
 *
 * ## 几何量只有一个事实源
 *
 * 纵向位置全部由 `styles/tokens.ts` 的 `DAY_*` 常量算出来，**以 CSS 自定义属性注入**，
 * 不在 CSS 里再写一遍数字 —— 写两遍必然漂移。
 *
 * ## 用户明确要求的三条（不能改）
 *
 * 1. **横条上只有颜色** —— 不写标题、不写时间、不写图标、不写「教务」标记。
 * 2. **全天日程不进横轴**（没有时刻，由调用方放在列表最前）。
 * 3. **无 DDL 的待办不进横轴**（没有时间点，调用方不传进来即可）。
 */
export interface CompactDayLineProps {
  /** 当天**有时刻**的日程 */
  occurrences: readonly EventOccurrence[]
  /** 当天到期的待办（只传有 DDL 的；无 DDL 的放不上这条轴） */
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

/**
 * 现在时刻的 T 形 —— **一个 SVG 路径**画出整个形状。
 *
 * 为什么不用「一个 div + 一个 ::before」拼：那样黑边会变成**横一圈、竖一圈**，
 * 用户明确说不行（「必须是整个图形一个黑边」）。一个路径就是一个轮廓。
 *
 * 圆角是**外圈 1.5 / 内圈 1.0**：描边的内圈半径 = 外圈半径 − 黑边厚，
 * 半径给小了里面那层看着就是直角（用户原话：「里面的浅蓝还是直角」）。
 * 路径按 `stroke-width/2 = 0.25` 内缩、半径同步减 0.25，所以**外轮廓尺寸不变**。
 */
const NOW_PATH = 'M1.5 0.25 H5.5 A1.25 1.25 0 0 1 6.75 1.5 A1.25 1.25 0 0 1 5.5 2.75 H4.75 V10.5 A1.25 1.25 0 0 1 3.5 11.75 A1.25 1.25 0 0 1 2.25 10.5 V2.75 H1.5 A1.25 1.25 0 0 1 0.25 1.5 A1.25 1.25 0 0 1 1.5 0.25 Z'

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
    () => layoutDayBand(occurrences, tasks, clock, isoDate, now),
    [occurrences, tasks, clock, isoDate, now],
  )
  const notches = useMemo(() => hourNotches(), [])

  const labels = notches.filter((n) => n.hour % DAY_LABEL_STEP_HOURS === 0)
  const strong = new Set(DAY_STRONG_HOURS)

  return (
    <div
      className={styles.band}
      style={
        {
          '--band-h': `${String(DAY_BAND_HEIGHT_PX)}px`,
          '--band-total': `${String(DAY_BAND_TOTAL_PX)}px`,
          '--axis-top': `${String(DAY_AXIS_TOP_PX)}px`,
          '--label-gap': `${String(DAY_LABEL_TOP_GAP_PX)}px`,
          '--label-line': `${String(DAY_LABEL_LINE_PX)}px`,
          '--bar-h': `${String(DAY_BAR_HEIGHT_PX)}px`,
          '--bar-top': `${String(DAY_BAR_TOP_PX)}px`,
          '--notch-h': `${String(DAY_NOTCH_HEIGHT_PX)}px`,
          '--rail-w': `${String(DAY_RAIL_WIDTH_PX)}px`,
          '--rail-h': `${String(DAY_RAIL_HEIGHT_PX)}px`,
          '--rail-top': `${String(DAY_RAIL_TOP_PX)}px`,
          '--now-w': `${String(DAY_NOW_WIDTH_PX)}px`,
          '--now-h': `${String(DAY_NOW_HEIGHT_PX)}px`,
        } as React.CSSProperties
      }
      role="img"
      aria-label={`一天的事务分布，共 ${String(layout.bars.length)} 条日程、${String(
        layout.deadlines.length,
      )} 个截止时刻`}
    >
      {/* 每个整数时刻一根「尺子式」突出（最底层）。两端的线各内缩 1px，否则会画到容器外 */}
      {notches.map((n) => (
        <span
          key={n.hour}
          className={styles.notch}
          style={{
            left:
              n.hour === 0
                ? '0'
                : n.hour === 24
                  ? 'calc(100% - 1px)'
                  : `${String(n.leftPct)}%`,
          }}
          aria-hidden="true"
        />
      ))}

      {/* 轴：贯穿全天的一条发丝线 */}
      <div className={styles.axis} aria-hidden="true" />

      {/*
        日程：只有颜色、没有文字。
        **already 按开始时刻升序**（`layoutDayBand` 排过），所以照序渲染，
        重叠时后画的（晚的）自然盖住先画的 —— 这就是「不分层」。
      */}
      {layout.bars.map((bar) => (
        <button
          key={bar.occurrence.id}
          type="button"
          className={styles.bar}
          style={{
            left: `${String(bar.leftPct)}%`,
            width: `${String(bar.widthPct)}%`,
            background: TYPE_COLOR_VAR[bar.occurrence.type] ?? 'var(--c-type-event)',
            opacity: bar.occurrence.missingFromSource ? 0.45 : 1,
          }}
          title={barLabel(bar.occurrence, clock, parentTitleOf)}
          aria-label={barLabel(bar.occurrence, clock, parentTitleOf)}
          onClick={() => onSelectEvent(bar.occurrence)}
        />
      ))}

      {/* 待办：截止时刻一根竖线。它只是**刻度**，具体信息在下方列表里 */}
      {layout.deadlines.map((mark) => (
        <div
          key={mark.taskId}
          className={styles.rail}
          style={{ left: `${String(mark.atPct)}%` }}
          title={`待办截止 ${mark.timeLabel}：${mark.title}`}
          aria-hidden="true"
        />
      ))}

      {/* 现在：与待办竖线同位同高，只多一根顶端横线（T 形） */}
      {layout.nowPct !== null && (
        <svg
          className={styles.now}
          viewBox="0 0 7 12"
          style={{ left: `${String(layout.nowPct)}%` }}
          aria-hidden="true"
          data-testid="now-line"
        >
          <path d={NOW_PATH} />
        </svg>
      )}

      {/* 刻度数字：每 3 小时一个，分两档灰。首尾贴边，否则会被容器裁掉一半 */}
      {labels.map((n) => (
        <span
          key={n.hour}
          className={styles.label}
          data-strong={strong.has(n.hour) ? 'true' : 'false'}
          {...(n.hour === 0 ? { 'data-edge': 'start' } : {})}
          {...(n.hour === 24 ? { 'data-edge': 'end' } : {})}
          style={{ left: `${String(n.leftPct)}%` }}
          aria-hidden="true"
        >
          {String(n.hour)}
        </span>
      ))}
    </div>
  )
}
