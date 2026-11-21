import { useLayoutEffect, useRef, useState } from 'react'
import type { CalendarMarker } from '@tm/shared/contracts'
import { visibleSummaryCount, type MonthEntry } from '../domain/month.js'
import type { Clock } from '../domain/time.js'
import { TYPE_COLOR_VAR } from '../styles/tokens.js'
import type { ItemSelection } from './ItemDetails.js'
import styles from './MonthDayCell.module.css'

interface Props {
  date: string
  inMonth: boolean
  today: boolean
  selected: boolean
  entries: readonly MonthEntry[]
  marker: CalendarMarker | undefined
  clock: Clock
  onOpenDay: () => void
  onOpenItem: (selection: ItemSelection) => void
}

export function MonthDayCell({
  date,
  inMonth,
  today,
  selected,
  entries,
  marker,
  clock,
  onOpenDay,
  onOpenItem,
}: Props) {
  const space = useRef<HTMLDivElement>(null)
  const probe = useRef<HTMLSpanElement>(null)
  const [count, setCount] = useState(0)
  useLayoutEffect(() => {
    const box = space.current,
      row = probe.current
    if (box === null || row === null) return
    const measure = () => {
      const rowHeight = row.getBoundingClientRect().height
      if (rowHeight > 0) setCount(visibleSummaryCount(entries.length, box.clientHeight, rowHeight))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    observer.observe(row)
    return () => observer.disconnect()
  }, [entries.length])

  const types = [...new Set(entries.map((entry) => entry.type))]
  const important = entries.some((entry) => entry.isImportant)
  return (
    <div
      className={styles.cell}
      data-outside={!inMonth}
      data-today={today}
      data-selected={selected}
      data-marker={marker?.kind}
      data-total={entries.length}
    >
      <button
        type="button"
        className={styles.openDay}
        data-date={date}
        onClick={onOpenDay}
        aria-label={`${date}，${String(entries.length)} 项安排`}
      />
      <div className={styles.top}>
        <time dateTime={date} className={styles.date}>
          {String(Number(date.slice(8)))}
        </time>
        {important && (
          <span className={styles.star} aria-label="有重点事务">
            ★
          </span>
        )}
        {marker !== undefined && (
          <span className={styles.marker} title={marker.label}>
            {marker.kind === 'holiday' ? '休' : marker.kind === 'adjusted_workday' ? '班' : '·'}
          </span>
        )}
        {entries.length > 0 && (
          <span className={styles.compactCount} aria-label={`${String(entries.length)} 项安排`}>
            {String(entries.length)}
          </span>
        )}
      </div>
      <div ref={space} className={styles.summaries}>
        <span ref={probe} className={styles.probe} aria-hidden="true">
          测量
        </span>
        {entries.slice(0, count).map((entry) => (
          <button
            key={`${entry.kind}-${entry.id}`}
            type="button"
            className={styles.summary}
            data-kind={entry.kind}
            data-type={entry.type}
            onClick={() => onOpenItem({ kind: entry.kind, id: entry.id })}
            title={`${entry.at === null ? '全天' : clock.formatTime(new Date(entry.at))} ${entry.title}`}
          >
            <span
              className={entry.kind === 'task' ? styles.check : styles.dot}
              style={{ background: entry.kind === 'task' ? undefined : TYPE_COLOR_VAR[entry.type] }}
              aria-hidden="true"
            />
            <time>{entry.at === null ? '全天' : clock.formatTime(new Date(entry.at))}</time>
            <span className={styles.text}>
              {entry.isImportant && <span className={styles.star}>★ </span>}
              {entry.title}
            </span>
          </button>
        ))}
        {entries.length > count && (
          <button type="button" className={styles.more} onClick={onOpenDay}>
            另 {String(entries.length - count)} 项
          </button>
        )}
      </div>
      <div className={styles.mobileMarks} aria-hidden="true">
        <div>
          {types.map((type) => (
            <span
              key={type}
              className={type === 'task' ? styles.check : styles.dot}
              style={{ background: type === 'task' ? undefined : TYPE_COLOR_VAR[type] }}
            />
          ))}
        </div>
        {entries.length > 0 && <span>{String(entries.length)} 项</span>}
      </div>
    </div>
  )
}
