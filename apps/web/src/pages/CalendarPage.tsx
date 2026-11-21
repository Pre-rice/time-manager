import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WheelEvent as ReactWheelEvent } from 'react'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState } from '../components/DataState.js'
import { Dialog } from '../components/Dialog.js'
import { EventForm } from '../components/EventForm.js'
import { AllDayChip } from '../components/EventBlock.js'
import { CompactDayLine } from '../components/CompactDayLine.js'
import { DayItemList } from '../components/DayItemList.js'
import { ItemDetails, type ItemSelection } from '../components/ItemDetails.js'
import { MonthDayCell } from '../components/MonthDayCell.js'
import { SplitView } from '../components/SplitView.js'
import { useTaskFinish } from '../components/useTaskFinish.js'
import { addMonths, monthKey, weekdayShort } from '../domain/time.js'
import {
  allDayOnDay,
  preparationParentCandidates,
  timedOnDay,
  visibleOccurrences,
} from '../domain/events.js'
import { eachGridDay, monthEntries, monthGridRange } from '../domain/month.js'
import { isOpen, segmentOf } from '../domain/tasks.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import styles from './CalendarPage.module.css'

const WHEEL_COOLDOWN_MS = 320

/** 月历平时占满；桌面详情嵌入右栏，左侧日期始终可以继续选择。 */
export function CalendarPage({ initialDate }: { initialDate?: string | undefined } = {}) {
  const { clock, client } = useRuntime()
  const snapshot = useAppSnapshot()
  const now = new Date()
  const today = clock.businessDate(now)
  const [anchorDate, setAnchorDate] = useState(initialDate ?? today)
  const [selectedDate, setSelectedDate] = useState(initialDate ?? today)
  const [leaving, setLeaving] = useState<{ anchor: string; dir: 1 | -1 } | null>(null)
  const [dayOpen, setDayOpen] = useState(initialDate !== undefined)
  const [selection, setSelection] = useState<ItemSelection | null>(null)
  const [creating, setCreating] = useState(false)
  const { finishedNow, changeStatus, toggleDone } = useTaskFinish()
  const wheelLockRef = useRef(0)

  const allEvents = snapshot.events.kind === 'ready' ? snapshot.events.data : []
  const events = useMemo(() => visibleOccurrences(allEvents), [allEvents])
  const tasks = snapshot.tasks.kind === 'ready' ? snapshot.tasks.data : []
  const markers = snapshot.markers.kind === 'ready' ? snapshot.markers.data : []
  const visibleRange = useMemo(() => monthGridRange(anchorDate), [anchorDate])
  useEffect(() => {
    void client.loadEventsWindow(visibleRange.from, visibleRange.to)
  }, [client, visibleRange.from, visibleRange.to])

  const byDay = useMemo(() => monthEntries(allEvents, tasks, clock), [allEvents, tasks, clock])
  const selectedTimed = useMemo(
    () => timedOnDay(events, clock, selectedDate),
    [events, clock, selectedDate],
  )
  const selectedAllDay = useMemo(
    () => allDayOnDay(events, clock, selectedDate),
    [events, clock, selectedDate],
  )
  const selectedDayTasks = useMemo(
    () =>
      tasks.filter(
        (task) =>
          segmentOf(task, clock, selectedDate) === 'today' &&
          (isOpen(task) || finishedNow[task.id] !== undefined),
      ),
    [tasks, clock, selectedDate, finishedNow],
  )
  const parentTitleOf = (id: string) =>
    events.find((event) => event.sourceEventId === id)?.title ?? null

  const goMonth = useCallback(
    (delta: number) => {
      setLeaving({ anchor: anchorDate, dir: delta > 0 ? 1 : -1 })
      setAnchorDate((date) => addMonths(date, delta))
    },
    [anchorDate],
  )
  const onWheelMonth = useCallback(
    (event: ReactWheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const timestamp = Date.now()
      if (timestamp - wheelLockRef.current < WHEEL_COOLDOWN_MS) return
      wheelLockRef.current = timestamp
      goMonth(event.deltaY > 0 ? 1 : -1)
    },
    [goMonth],
  )

  const closeDetails = () => {
    setSelection(null)
    setDayOpen(false)
  }
  const openDay = (date: string, item: ItemSelection | null = null) => {
    setCreating(false)
    setSelectedDate(date)
    setSelection(item)
    setDayOpen(true)
  }
  const renderMonthGrid = (anchor: string) => {
    const days = eachGridDay(monthGridRange(anchor))
    return (
      <div
        className={styles.grid}
        style={{ gridTemplateRows: 'repeat(' + String(days.length / 7) + ', minmax(0, 1fr))' }}
      >
        {days.map((date) => (
          <MonthDayCell
            key={date}
            date={date}
            inMonth={monthKey(date) === monthKey(anchor)}
            today={date === today}
            selected={date === selectedDate}
            entries={byDay.get(date) ?? []}
            marker={markers.find((marker) => marker.date === date)}
            clock={clock}
            onOpenDay={() => openDay(date)}
            onOpenItem={(item) => openDay(date, item)}
          />
        ))}
      </div>
    )
  }

  const detail =
    dayOpen || selection !== null || creating ? (
      <>
        {dayOpen && selection === null && !creating && (
          <Dialog
            key={selectedDate}
            presentation="panel"
            width={360}
            title={selectedDate + ' ' + weekdayShort(selectedDate)}
            onClose={closeDetails}
            footer={
              <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
                ＋ 新建日程
              </button>
            }
          >
            {selectedAllDay.length > 0 && (
              <div className={styles.allDayRow}>
                {selectedAllDay.map((occurrence) => (
                  <AllDayChip
                    key={occurrence.id}
                    occurrence={occurrence}
                    onClick={() => setSelection({ kind: 'event', id: occurrence.id })}
                  />
                ))}
              </div>
            )}
            <div className="day-view">
              <CompactDayLine
                occurrences={selectedTimed}
                tasks={selectedDayTasks}
                clock={clock}
                isoDate={selectedDate}
                now={now}
                onSelectEvent={(occurrence) => setSelection({ kind: 'event', id: occurrence.id })}
                parentTitleOf={parentTitleOf}
              />
              <DayItemList
                allDay={[]}
                timed={selectedTimed}
                tasks={selectedDayTasks}
                clock={clock}
                today={selectedDate}
                selectedId={null}
                selectedTaskId={null}
                parentTitleOf={parentTitleOf}
                onToggleEvent={(occurrence) => setSelection({ kind: 'event', id: occurrence.id })}
                onToggleTask={(task) => setSelection({ kind: 'task', id: task.id })}
                onToggleDone={toggleDone}
                finishedNow={finishedNow}
                busyIds={snapshot.pendingIds}
              />
            </div>
          </Dialog>
        )}
        {selection !== null && (
          <ItemDetails
            key={selection.kind + '-' + selection.id}
            selection={selection}
            onClose={closeDetails}
            onBack={() => setSelection(null)}
            onTaskStatus={changeStatus}
          />
        )}
        {creating && (
          <EventForm
            presentation="panel"
            clock={clock}
            mode="create"
            defaultDate={selectedDate}
            parentCandidates={preparationParentCandidates(events)}
            onClose={() => setCreating(false)}
            onSubmit={(values) =>
              client.createEvent({
                title: values.title,
                type: values.type,
                description: values.description,
                isAllDay: values.isAllDay,
                isImportant: values.isImportant,
                startAt: values.startAt,
                durationMin: values.durationMin,
                rrule: values.rrule,
                location: values.location,
                parentEventId: values.parentEventId,
                forOccurrenceAt: values.forOccurrenceAt,
              })
            }
          />
        )}
      </>
    ) : null

  return (
    <SplitView detail={detail}>
      <div className={styles.page}>
        <header className={styles.header}>
          <h1>日历</h1>
          <div className={styles.monthNav}>
            <button
              type="button"
              className="btn-quiet"
              onClick={() => goMonth(-1)}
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
              onClick={() => goMonth(1)}
              aria-label="下个月"
            >
              →
            </button>
            <button
              type="button"
              className="btn-plain"
              onClick={() => {
                if (monthKey(today) !== monthKey(anchorDate))
                  setLeaving({
                    anchor: anchorDate,
                    dir: monthKey(today) > monthKey(anchorDate) ? 1 : -1,
                  })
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
          emptyText=""
          renderEmpty
        >
          {() => (
            <DataState
              state={snapshot.tasks}
              label="待办"
              onRetry={() => void client.refreshAll()}
              emptyText=""
              renderEmpty
            >
              {() => (
                <DataState
                  state={snapshot.markers}
                  label="日历标识"
                  onRetry={() => void client.refreshAll()}
                  emptyText=""
                  renderEmpty
                >
                  {() => (
                    <div
                      className={styles.monthPanel}
                      onWheel={onWheelMonth}
                      data-testid="month-wheel-area"
                    >
                      <div className={styles.weekdayRow}>
                        {['一', '二', '三', '四', '五', '六', '日'].map((day) => (
                          <span key={day}>{day}</span>
                        ))}
                      </div>
                      <div
                        className={styles.monthViewport}
                        style={{ minHeight: (eachGridDay(visibleRange).length / 7) * 38 }}
                      >
                        {leaving !== null && (
                          <div
                            key={'leave-' + leaving.anchor}
                            className={styles.monthLeave}
                            data-month-direction={leaving.dir}
                            aria-hidden="true"
                            inert
                            onAnimationEnd={() => setLeaving(null)}
                          >
                            {renderMonthGrid(leaving.anchor)}
                          </div>
                        )}
                        <div
                          key={monthKey(anchorDate)}
                          className={styles.monthEnter}
                          data-month-direction={leaving?.dir}
                        >
                          {renderMonthGrid(anchorDate)}
                        </div>
                      </div>
                      <div className={styles.legend}>
                        {Object.entries(TYPE_LABEL).map(([type, label]) => (
                          <span key={type}>
                            <i style={{ background: TYPE_COLOR_VAR[type] }} />
                            {label}
                          </span>
                        ))}
                        <span>
                          <i className={styles.taskMark} />
                          待办截止
                        </span>
                        <span className={styles.legendHint}>点击日期看当天安排</span>
                      </div>
                    </div>
                  )}
                </DataState>
              )}
            </DataState>
          )}
        </DataState>
      </div>
    </SplitView>
  )
}
