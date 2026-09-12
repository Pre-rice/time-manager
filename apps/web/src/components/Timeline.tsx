import { useEffect, useMemo, useRef, useState } from 'react'
import type { EventOccurrence } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { isOutsideTimelineWindow } from '../domain/events.js'
import { layoutDay, minuteOffsetPx, timelineHeightPx } from '../domain/layout.js'
import { HOUR_HEIGHT_PX, TIMELINE_END_HOUR, TIMELINE_START_HOUR } from '../styles/tokens.js'
import { EventBlock } from './EventBlock.js'
import styles from './Timeline.module.css'

/**
 * 全天时间轴 —— 这个应用的**唯一记忆点**。
 *
 * 依据 `docs/视图与交互设计.md` §三：一条**连续贯穿**的垂直轴线，
 * 早上到深夜不换页、不断开；每小时 56 px（一屏约看 11 小时）。
 *
 * ## 三个刻意的决定
 *
 * 1. **显示全天，只是默认滚到当前时刻**（§二）：你会想知道「下午还有什么」。
 * 2. **可视窗口 06:00–24:00**，但窗口外的日程**不会被隐藏** ——
 *    顶上/底下会出现一行明说「另有 N 条在窗口之外」。隐藏＝静默丢数据。
 * 3. **默认滚到当前时刻**，不是滚到顶。
 */

export interface TimelineProps {
  occurrences: readonly EventOccurrence[]
  clock: Clock
  /** 显示哪一天（业务日期串）。为空表示不锚定某天（如月视图预览） */
  isoDate: string
  /** 当前时刻线只在「今天」的时间轴上才画 */
  showNowLine: boolean
  selectedId: string | null
  onSelect: (occurrence: EventOccurrence) => void
  /** 父日程标题查找（准备时段的「为《…》」要用） */
  parentTitleOf: (parentEventId: string) => string | null
}

export function Timeline({
  occurrences,
  clock,
  isoDate,
  showNowLine,
  selectedId,
  onSelect,
  parentTitleOf,
}: TimelineProps) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  /** 首次/换日时的目标滚动位置（每次重算，但只被 effect 读一次） */
  const initialScrollTopRef = useRef(0)
  const now = useNow()

  const layouts = useMemo(
    () => layoutDay(occurrences, clock, TIMELINE_START_HOUR * 60),
    [occurrences, clock],
  )

  const outside = useMemo(
    () =>
      occurrences
        .map((occ) => ({
          occ,
          where: isOutsideTimelineWindow(occ, clock, TIMELINE_START_HOUR, TIMELINE_END_HOUR),
        }))
        .filter((x): x is { occ: EventOccurrence; where: 'before' | 'after' } => x.where !== null),
    [occurrences, clock],
  )

  const nowOffsetPx = useMemo(() => {
    if (!showNowLine) return null
    const wall = clock.zone.toBusinessDateTime(now)
    const minute = wall.hour * 60 + wall.minute
    if (minute < TIMELINE_START_HOUR * 60 || minute >= TIMELINE_END_HOUR * 60) return null
    return minuteOffsetPx(minute, TIMELINE_START_HOUR * 60)
  }, [showNowLine, now, clock])

  // 记住「首次定位」该滚到哪 —— 实时更新，但只被上面的 effect 消费一次
  initialScrollTopRef.current =
    nowOffsetPx === null ? 0 : Math.max(0, nowOffsetPx - HOUR_HEIGHT_PX)

  // 默认滚到当前时刻（早于窗口起点则滚到 0）。
  //
  // ⚠️ 依赖里**只能放 `isoDate`**：如果放进 `nowOffsetPx`，那么每分钟「现在」线
  // 一跳，这个 effect 就会把 `scrollTop` 拉回去 —— 用户往下翻着看晚上的安排，
  // 一分钟后又被打回当前时刻。第一版就是这么写的，实际滚一下就能发现。
  useEffect(() => {
    const el = scrollerRef.current
    if (el === null) return
    el.scrollTop = initialScrollTopRef.current
    // 只在切换日期时重新定位
  }, [isoDate])

  const hours: number[] = []
  for (let h = TIMELINE_START_HOUR; h < TIMELINE_END_HOUR; h++) hours.push(h)

  return (
    <div className={styles.wrapper}>
      {outside.some((x) => x.where === 'before') && (
        <OutsideNotice
          occurrences={outside.filter((x) => x.where === 'before').map((x) => x.occ)}
          where="before"
          clock={clock}
          onSelect={onSelect}
        />
      )}

      <div className={styles.scroller} ref={scrollerRef}>
        <div className={styles.canvas} style={{ height: `${String(timelineHeightPx(TIMELINE_START_HOUR, TIMELINE_END_HOUR))}px` }}>
          {/* 小时刻度：发丝线 + 靠右的时刻数字（数字在左会与块抢视线） */}
          {hours.map((hour) => (
            <div
              key={hour}
              className={styles.hourRow}
              style={{ top: `${String(minuteOffsetPx(hour * 60, TIMELINE_START_HOUR * 60))}px` }}
            >
              <span className={styles.hourLabel}>
                <time className="num">{String(hour).padStart(2, '0')}:00</time>
              </span>
              <span className={styles.hourLine} />
            </div>
          ))}

          {/* 块区：左侧留出 52px 给刻度数字 */}
          <div className={styles.blocks}>
            {layouts.map((laid) => (
              <EventBlock
                key={laid.occurrence.id}
                laid={laid}
                clock={clock}
                parentTitle={
                  laid.occurrence.parentEventId === null
                    ? null
                    : parentTitleOf(laid.occurrence.parentEventId)
                }
                selected={laid.occurrence.id === selectedId}
                onClick={() => onSelect(laid.occurrence)}
              />
            ))}
          </div>

          {/* 「现在」线：强调色的三处合法用法之一 */}
          {nowOffsetPx !== null && (
            <div className={styles.nowLine} style={{ top: `${String(nowOffsetPx)}px` }}>
              <span className={styles.nowDot} />
              <span className={styles.nowLabel}>
                <time className="num">{clock.formatTime(now)}</time>
              </span>
            </div>
          )}

          {layouts.length === 0 && (
            <p className={styles.emptyHint}>这一天没有安排。</p>
          )}
        </div>
      </div>

      {outside.some((x) => x.where === 'after') && (
        <OutsideNotice
          occurrences={outside.filter((x) => x.where === 'after').map((x) => x.occ)}
          where="after"
          clock={clock}
          onSelect={onSelect}
        />
      )}
    </div>
  )
}

/**
 * 窗口外的日程。
 *
 * **必须存在**：时间轴只画 06:00–24:00，若把凌晨的日程直接丢掉，
 * 用户会以为那天没有安排 —— 那是静默丢数据。
 */
function OutsideNotice({
  occurrences,
  where,
  clock,
  onSelect,
}: {
  occurrences: EventOccurrence[]
  where: 'before' | 'after'
  clock: Clock
  onSelect: (occ: EventOccurrence) => void
}) {
  return (
    <div className={styles.outside}>
      <span className={styles.outsideLabel}>
        {where === 'before' ? '凌晨还有' : '午夜之后还有'} {occurrences.length} 条：
      </span>
      {occurrences.map((occ) => (
        <button
          key={occ.id}
          type="button"
          className={styles.outsideItem}
          onClick={() => onSelect(occ)}
        >
          <time className="num">{clock.formatTime(new Date(occ.startAt))}</time>
          <span>{occ.title}</span>
        </button>
      ))}
    </div>
  )
}

/**
 * 每分钟跳一次的「现在」。
 *
 * 用 `setInterval`（60 秒）而不是 `requestAnimationFrame`：这条线只需要分钟精度，
 * 每秒 60 次重渲染纯属浪费，而且会让滚动变卡。
 */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = window.setInterval(() => {
      setNow(new Date())
    }, 60_000)
    return () => {
      window.clearInterval(id)
    }
  }, [])
  return now
}
