import type { EventOccurrence } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { endAtOf } from '../domain/events.js'
import { formatDuration } from '../domain/time.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import { importantDecoration, type LaidOutOccurrence } from '../domain/layout.js'
import { IMPORTANT_STAR_MIN_HEIGHT_PX } from '../styles/tokens.js'
import styles from './EventBlock.module.css'

/**
 * 时间轴上的一块日程。
 *
 * ## 视觉纪律（`docs/视图与交互设计.md` §三，照做不发挥）
 *
 * - **不要大色块**：四个类型各一块饱和色看着就花，还会盖住时间轴的秩序感。
 *   所以类型色只出现在**左侧一条 3px 的色条**上，块本身是纸面白。
 * - **只用颜色区分类型，不做形状区分**（用户已明确决定 B1）。块内唯一的
 *   附加信息是**文字**：来源「教务」小标记、准备时段的「为《父日程名》」。
 * - 「重要」标记：块够高显示★，太矮放不下就用**左侧加粗色条**。
 *   ⚠️ 这一条**用户尚未答复**（`docs/视图与交互设计.md` §七 第 1 项），
 *   先按提案的默认实现，看到实际效果后可改。
 */

export interface EventBlockProps {
  laid: LaidOutOccurrence
  clock: Clock
  /** 该日程的父标题（仅准备时段需要）。为 `null` 时说明父不在当前窗口内 */
  parentTitle: string | null
  selected: boolean
  onClick: () => void
}

export function EventBlock({ laid, clock, parentTitle, selected, onClick }: EventBlockProps) {
  const { occurrence, topPx, heightPx, column, columnCount } = laid

  const start = new Date(occurrence.startAt)
  const end = endAtOf(occurrence)
  const decoration = importantDecoration(
    occurrence.isImportant,
    heightPx,
    IMPORTANT_STAR_MIN_HEIGHT_PX,
  )

  // 分列：同一簇里均分宽度。留 2px 间隙，否则相邻块看起来是一块
  const widthPercent = 100 / columnCount
  const leftPercent = widthPercent * column

  const typeColor = TYPE_COLOR_VAR[occurrence.type] ?? 'var(--c-type-event)'
  // 块内能放几行文字：22px 放一行，40px 能放两行，再高就三行
  const lines = heightPx >= 56 ? 3 : heightPx >= 40 ? 2 : 1

  return (
    <button
      type="button"
      className={selected ? styles.blockSelected : styles.block}
      style={{
        top: `${String(topPx)}px`,
        height: `${String(heightPx)}px`,
        left: `calc(${String(leftPercent)}% + 2px)`,
        width: `calc(${String(widthPercent)}% - 4px)`,
        // 类型色只用于左侧色条与标题的极小面积着色
        ['--block-type-color' as string]: typeColor,
      }}
      onClick={onClick}
      aria-label={`${TYPE_LABEL[occurrence.type] ?? occurrence.type}：${occurrence.title}，${clock.formatTime(start)} 至 ${clock.formatTime(end)}`}
      data-important-bar={decoration === 'bar' ? 'true' : 'false'}
    >
      <span className={styles.titleRow}>
        {decoration === 'star' && (
          <span className={styles.star} title="重点">
            ★
          </span>
        )}
        <span className={styles.title}>{occurrence.title}</span>
      </span>

      {lines >= 2 && (
        <span className={styles.timeRow}>
          <time className="num">
            {clock.formatTime(start)}–{clock.formatTime(end)}
          </time>
          <span className={styles.duration}>{formatDuration(occurrence.durationMin)}</span>
        </span>
      )}

      {lines >= 3 && (
        <span className={styles.metaRow}>
          {occurrence.type === 'preparation' && parentTitle !== null && (
            <span className={styles.parent}>为《{parentTitle}》</span>
          )}
          {occurrence.source === 'fudan' && <span className="tag tag-source">教务</span>}
          {occurrence.missingFromSource && (
            <span className={styles.missing}>教务侧已不可见</span>
          )}
        </span>
      )}
    </button>
  )
}

/** 全天日程的那一条（不进时间轴，单独一行） */
export function AllDayChip({
  occurrence,
  onClick,
}: {
  occurrence: EventOccurrence
  onClick: () => void
}) {
  const typeColor = TYPE_COLOR_VAR[occurrence.type] ?? 'var(--c-type-event)'
  return (
    <button
      type="button"
      className={styles.allDayChip}
      style={{ ['--block-type-color' as string]: typeColor }}
      onClick={onClick}
      aria-label={`全天：${occurrence.title}`}
    >
      {occurrence.isImportant && (
        <span className={styles.star} title="重点">
          ★
        </span>
      )}
      <span className={styles.title}>{occurrence.title}</span>
      <span className={styles.allDayTag}>全天</span>
    </button>
  )
}
