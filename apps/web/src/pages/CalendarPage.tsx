import { useEffect, useMemo, useState } from 'react'
import type { CalendarMarker, EventOccurrence } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState } from '../components/DataState.js'
import { EventDetail } from '../components/EventDetail.js'
import { EventForm } from '../components/EventForm.js'
import { AllDayChip } from '../components/EventBlock.js'
import { PreparationForm } from '../components/PreparationForm.js'
import { CompactDayLine } from '../components/CompactDayLine.js'
import { DayItemList } from '../components/DayItemList.js'
import {
  addDays,
  monthKey,
  startOfWeek,
  weekdayShort,
  type Clock,
} from '../domain/time.js'
import { allDayOnDay, preparationsOf, timedOnDay } from '../domain/events.js'
import { isOpen, segmentOf } from '../domain/tasks.js'
import { TYPE_COLOR_VAR } from '../styles/tokens.js'
import styles from './CalendarPage.module.css'

/**
 * 日历页 —— 桌面端是**月视图 + 当天详情并排**（A4 已按推荐定案）。
 *
 * 为什么不是周视图：13 寸屏上周视图每格约 90 像素，课程名放不下。
 *
 * ## 月视图的格子只放「颜色点」，不放日程名
 *
 * 手机端那条决定（A3：不显示日程名、只用颜色标示当天有哪些类型、有重要日程加星标）
 * 在这里也照做 —— 桌面格子同样小，而且**颜色点 + 星标**已经能回答
 * 「这天忙不忙、有没有考试」。日程名放在右侧的详情里。
 *
 * ## 右侧的当天详情：与「今天」页同一套（用户看过界面后要求）
 *
 * 原先是整屏垂直时间轴（自带内嵌滚动，就是那个「右边大滑条」）。现在换成
 * **紧凑横轴 + 事项列表**，与「今天」页共用同一对组件 ——
 * 用户明确要求两处统一，不要两套形态。
 *
 * ## 「不要页面级滚动条」（用户明确要求）
 *
 * 日历页的信息量是固定的（6 周网格 + 一天的详情），**页面装得下**，所以
 * 页面本身不滚（见 `CalendarPage.module.css` 的 `height`/`overflow`），
 * 装不下时由右侧详情那块**自己内嵌滚动**。
 */

export function CalendarPage() {
  const { clock, client } = useRuntime()
  const snapshot = useAppSnapshot()

  const now = new Date()
  const today = clock.businessDate(now)
  const [anchorDate, setAnchorDate] = useState(today)
  const [selectedDate, setSelectedDate] = useState(today)
  const [selected, setSelected] = useState<EventOccurrence | null>(null)
  const [preparingFor, setPreparingFor] = useState<EventOccurrence | null>(null)
  const [editing, setEditing] = useState<EventOccurrence | null>(null)

  const events = snapshot.events.kind === 'ready' ? snapshot.events.data : []
  const markers = snapshot.markers.kind === 'ready' ? snapshot.markers.data : []

  /** 按月取所需窗口 —— 只请求看得见的那 6 周，不整年拉 */
  const visibleRange = useMemo(() => monthGridRange(anchorDate), [anchorDate])

  // 切月时按需扩窗（数据层会合并，不会把别的月份清掉）
  useEffect(() => {
    void client.loadEventsWindow(visibleRange.from, visibleRange.to)
  }, [client, visibleRange.from, visibleRange.to])

  const byDay = useMemo(() => groupByDay(events, clock), [events, clock])
  const selectedTimed = useMemo(
    () => timedOnDay(events, clock, selectedDate),
    [events, clock, selectedDate],
  )
  const selectedAllDay = useMemo(
    () => allDayOnDay(events, clock, selectedDate),
    [events, clock, selectedDate],
  )

  /**
   * 选中那天**到期**的待办。
   *
   * 与「今天」页同一口径：只取 DDL 落在这一天的、且未结束的。
   * 逾期与否用**选中日**判断（看历史日期时不显示「已逾期」红标 —— 那天它还没逾期）。
   */
  const selectedDayTasks = useMemo(() => {
    const allTasks = snapshot.tasks.kind === 'ready' ? snapshot.tasks.data : []
    return allTasks
      .filter((t) => isOpen(t))
      .filter((t) => segmentOf(t, clock, selectedDate) === 'today')
  }, [snapshot.tasks, clock, selectedDate])

  const parentTitleOf = (parentEventId: string): string | null =>
    events.find((e) => e.sourceEventId === parentEventId)?.title ?? null

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>日历</h1>
        <div className={styles.monthNav}>
          <button
            type="button"
            className="btn-quiet"
            onClick={() => setAnchorDate((d) => addDays(d, -28))}
            aria-label="上个月"
          >
            ←
          </button>
          <span className={styles.monthLabel}>
            <span className="num">{monthKey(anchorDate).replace('-', ' 年 ')} 月</span>
          </span>
          <button
            type="button"
            className="btn-quiet"
            onClick={() => setAnchorDate((d) => addDays(d, 28))}
            aria-label="下个月"
          >
            →
          </button>
          <button
            type="button"
            className="btn-plain"
            onClick={() => {
              setAnchorDate(today)
              setSelectedDate(today)
            }}
          >
            回到今天
          </button>
        </div>
      </header>

      <DataState
        state={snapshot.events}
        label="日程"
        onRetry={() => void client.refreshAll()}
        emptyText="这个月没有安排。"
      >
        {() => (
          <div className={styles.layout}>
            {/* ── 月视图 ──────────────────────────────────────────────── */}
            <div className={styles.monthPanel}>
              <div className={styles.weekdayRow}>
                {['一', '二', '三', '四', '五', '六', '日'].map((w) => (
                  <span key={w} className={styles.weekday}>
                    {w}
                  </span>
                ))}
              </div>

              <div className={styles.grid}>
                {eachGridDay(visibleRange).map((isoDate) => {
                  const inMonth = monthKey(isoDate) === monthKey(anchorDate)
                  const dayEvents = byDay.get(isoDate) ?? []
                  const marker = markers.find((m) => m.date === isoDate)
                  const types = [...new Set(dayEvents.map((e) => e.type))]
                  const important = dayEvents.some((e) => e.isImportant)
                  const isToday = isoDate === today
                  const isSelected = isoDate === selectedDate

                  return (
                    <button
                      key={isoDate}
                      type="button"
                      className={[
                        styles.cell,
                        inMonth ? '' : styles.cellOutside,
                        isToday ? styles.cellToday : '',
                        isSelected ? styles.cellSelected : '',
                        markerTintClass(marker, styles),
                      ]
                        .filter((c): c is string => typeof c === 'string' && c.length > 0)
                        .join(' ')}
                      onClick={() => setSelectedDate(isoDate)}
                    >
                      <span className={styles.cellTop}>
                        <span className={`num ${styles.dayNumber}`}>
                          {String(Number(isoDate.slice(8, 10)))}
                        </span>
                        {important && (
                          <span className={styles.cellStar} title="有重点日程">
                            ★
                          </span>
                        )}
                        {marker !== undefined && (
                          <span className={styles.markerWord}>
                            {marker.kind === 'holiday'
                              ? '休'
                              : marker.kind === 'adjusted_workday'
                                ? '班'
                                : '·'}
                          </span>
                        )}
                      </span>

                      {/* 只用颜色标示当天有哪些类型，**不显示日程名**（A3） */}
                      <span className={styles.dots}>
                        {types.map((type) => (
                          <span
                            key={type}
                            className={styles.dot}
                            style={{ background: TYPE_COLOR_VAR[type] }}
                          />
                        ))}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* ── 选中那天的详情 ──────────────────────────────────────── */}
            <div className={styles.dayPanel}>
              <h2 className={styles.dayTitle}>
                {selectedDate.slice(5).replace('-', ' 月 ')} 日 {weekdayShort(selectedDate)}
              </h2>

              <div className={styles.dayScroll}>
                {selectedAllDay.length > 0 && (
                  <div className={styles.allDayRow}>
                    {selectedAllDay.map((occ) => (
                      <AllDayChip key={occ.id} occurrence={occ} onClick={() => setSelected(occ)} />
                    ))}
                  </div>
                )}

                {/* 与「今天」页同一套：紧凑横轴 + 下方事项列表。
                    日历页**不要页面级滚动条**（用户明确要求），所以横轴与列表都放在
                    一个内嵌滚动区里 —— 页面本身不滚，装不下时由这一块自己滚。 */}
                <CompactDayLine
                  occurrences={selectedTimed}
                  tasks={selectedDayTasks}
                  clock={clock}
                  isoDate={selectedDate}
                  now={new Date()}
                  onSelectEvent={setSelected}
                  parentTitleOf={parentTitleOf}
                />

                <DayItemList
                  allDay={[]}
                  timed={selectedTimed}
                  tasks={selectedDayTasks}
                  clock={clock}
                  today={selectedDate}
                  selectedId={selected?.id ?? null}
                  parentTitleOf={parentTitleOf}
                  onSelectEvent={setSelected}
                  onToggleTask={(taskId) => void client.setTaskStatus(taskId, 'done')}
                  busyIds={snapshot.pendingIds}
                />
              </div>
            </div>
          </div>
        )}
      </DataState>

      {selected !== null && (
        <EventDetail
          occurrence={selected}
          clock={clock}
          parentTitle={
            selected.parentEventId === null ? null : parentTitleOf(selected.parentEventId)
          }
          children={preparationsOf(events, selected.sourceEventId)}
          busy={snapshot.pendingIds.includes(selected.id)}
          onAddPreparation={() => setPreparingFor(selected)}
          onEdit={() => setEditing(selected)}
          onDelete={() => {
            void client.deleteEvent(selected.sourceEventId).then((ok) => {
              if (ok) setSelected(null)
            })
          }}
          onClose={() => setSelected(null)}
          onSelectChild={setSelected}
        />
      )}

      {preparingFor !== null && (
        <PreparationForm
          clock={clock}
          parent={preparingFor}
          onClose={() => setPreparingFor(null)}
          onSubmit={async (values) => {
            const ok = await client.createPreparation(preparingFor, values)
            if (ok) setPreparingFor(null)
            return ok
          }}
        />
      )}

      {editing !== null && (
        <EventForm
          clock={clock}
          mode="edit"
          defaultDate={selectedDate}
          editing={editing}
          onClose={() => setEditing(null)}
          onSubmit={async (values) => {
            const ok = await client.updateEvent(editing.sourceEventId, {
              title: values.title,
              isAllDay: values.isAllDay,
              isImportant: values.isImportant,
              startAt: values.startAt,
              durationMin: values.durationMin,
              rrule: values.rrule,
            })
            if (ok) setEditing(null)
            return ok
          }}
        />
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

/** 月视图要显示 6 周：从锚定日期所在周的周一，到之后 41 天 */
function monthGridRange(anchorDate: string): { from: string; to: string } {
  const from = startOfWeek(anchorDate)
  return { from, to: addDays(from, 41) }
}

function eachGridDay(range: { from: string; to: string }): string[] {
  const days: string[] = []
  for (let i = 0; i < 42; i++) days.push(addDays(range.from, i))
  return days
}

/** 按业务日期把「发生」分组 —— 跨日的算在**开始**那一天（与 `occurrencesOnDay` 同口径） */
function groupByDay(
  occurrences: readonly EventOccurrence[],
  clock: Clock,
): Map<string, EventOccurrence[]> {
  const map = new Map<string, EventOccurrence[]>()
  for (const occ of occurrences) {
    const day = clock.businessDate(new Date(occ.startAt))
    const list = map.get(day) ?? []
    list.push(occ)
    map.set(day, list)
  }
  return map
}

/** 放假 / 调休的整格底色 */
function markerTintClass(
  marker: CalendarMarker | undefined,
  css: Record<string, string>,
): string {
  if (marker === undefined) return ''
  if (marker.kind === 'holiday') return css['cellHoliday'] ?? ''
  if (marker.kind === 'adjusted_workday') return css['cellWorkday'] ?? ''
  return ''
}
