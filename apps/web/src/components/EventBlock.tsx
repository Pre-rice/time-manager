import type { EventOccurrence } from '@tm/shared/contracts'
import { TYPE_COLOR_VAR } from '../styles/tokens.js'
import styles from './EventBlock.module.css'

/**
 * 全天日程的那一条（不进刻度带，单独一行）。
 *
 * 说明：这个文件原来还导出一个 `EventBlock`（竖向时间轴里的一块日程），
 * 那条轴已作废、组件也删了，只剩这一个。见 `docs/视图与交互设计.md` §8.6。
 */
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
