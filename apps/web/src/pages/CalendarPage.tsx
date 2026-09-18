import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WheelEvent as ReactWheelEvent } from 'react'
import type { CalendarMarker, EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState } from '../components/DataState.js'
import { EventForm } from '../components/EventForm.js'
import { AllDayChip } from '../components/EventBlock.js'
import { TaskForm } from '../components/TaskForm.js'
import { CompactDayLine } from '../components/CompactDayLine.js'
import { DayItemList, type FinishKind } from '../components/DayItemList.js'
import {
  addDays,
  addMonths,
  daysBetween,
  daysInMonth,
  monthKey,
  startOfWeek,
  weekdayShort,
  type Clock,
} from '../domain/time.js'
import {
  allDayOnDay,
  visibleOccurrences,
  cancelledOccurrencesOf,
  preparationParentCandidates,
  preparationsForOccurrence,
  timedOnDay,
} from '../domain/events.js'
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
  /**
   * 翻月方向 —— 只用于**动效**。
   *
   * 为什么需要它：内容滑入的方向必须与「翻页方向」一致，否则往未来翻的时候
   * 内容却从左边进来，观感上是错的。`+1` = 往未来（内容从右侧滑入）、
   * `-1` = 往过去。
   *
   * 它不参与任何业务计算 —— 网格范围只由 `anchorDate` 决定。
   */
  /**
   * 翻月时**正在离开的那个月**（连同方向）。
   *
   * 用户的原话：「不是强制切换+过场动画，而是**直接把当前这个日期往下走，
   * 上面的出来**，这样才丝滑」。所以要同时画出「走的」和「来的」两个月，
   * 让它们**一起连续地移动**，而不是旧的瞬间消失、新的自己淡入。
   */
  const [leaving, setLeaving] = useState<{ anchor: string; dir: 1 | -1 } | null>(null)
  const [selected, setSelected] = useState<EventOccurrence | null>(null)
  /*
   * 选中的**待办** —— 与选中的日程分开放（两种 id 空间不同，混成一个字段迟早会撞）。
   * 与「今天」页同一套：详情是在那一行下面**就地展开**的，不再有右侧详情栏。
   */
  const [selectedTask, setSelectedTask] = useState<TaskRow | null>(null)
  const [editing, setEditing] = useState<EventOccurrence | null>(null)
  const [editingTask, setEditingTask] = useState<TaskRow | null>(null)
  /*
   * 「＋ 添加准备」—— **新建准备统一走 EventForm（类型选「准备」）**，
   * 与「今天」页同一套（`PreparationForm` 已删）。
   * 用户要求过「日历页统一成今天页那样」，所以这个入口这里也要有。
   */
  const [createPrepFor, setCreatePrepFor] = useState<EventOccurrence | null>(null)
  const [creating, setCreating] = useState(false)
  /**
   * **本次进入日历页期间刚「结束掉」的待办** —— 与今天页同一套（用户定的 C1）：
   * 完成或取消后**不立即消失**，留在原地划掉，等下次切回这个页面时才消失。
   */
  const [finishedNow, setFinishedNow] = useState<Record<string, FinishKind>>({})

  // ⚠️ 过 `visibleOccurrences()` 滤掉被取消的 —— 契约从 schemaVersion 5 起
  // **照样返回**取消的发生（好让「恢复这一次」做得出来），所以每个视图都要自己滤一次。
  const allEvents = snapshot.events.kind === 'ready' ? snapshot.events.data : []
  const events = visibleOccurrences(allEvents)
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
    return (
      allTasks
        .filter((t) => segmentOf(t, clock, selectedDate) === 'today')
        // C1：刚结束的（完成或取消）要继续留在列表里，否则一点就消失
        .filter((t) => isOpen(t) || finishedNow[t.id] !== undefined)
    )
  }, [snapshot.tasks, clock, selectedDate, finishedNow])

  const parentTitleOf = (parentEventId: string): string | null =>
    events.find((e) => e.sourceEventId === parentEventId)?.title ?? null

  /**
   * 滚轮切换月份（用户要求）。
   *
   * ## 两个必须处理的坑
   *
   * 1. **触控板一次滑动会连发几十个 wheel 事件** —— 不节流的话手指一划就翻过去
   *    好几个月，完全失控。所以用「距上次翻月不足 `WHEEL_COOLDOWN_MS` 就忽略」。
   * 2. **方向**：`deltaY > 0` 是向下滚 = 看后面的月份（下个月）；
   *    `< 0` 是向上滚 = 上个月。与「翻页」的直觉一致。
   *
   * 用 28 天而不是「月份 +1」：跨月天数不齐（31/30/2 月），
   * 加 28 天可能落到同一月里。这里的目标是「翻一屏」而不是「精确到同一个日号」，
   * 而锚点只决定网格从哪一周开始 —— 按钮上的「上个月/下个月」用的是同一套，
   * 保持两处一致比追求精确更重要。
   *
   * ⚠️ 挂在 `.layout` 上而不是整页：在右侧当天列表里滚动时**不该**翻月。
   */
  const wheelLockRef = useRef(0)

  /**
   * 翻月 —— **按自然月**（`addMonths`），不是加 28 天。
   *
   * 加 28 天的问题：跨月天数不齐，同一个「上月/下月」按钮在不同日期会跳过
   * 或重复某个月。而且网格现在以**当月 1 号**为基准，锚点必须始终落在目标月内。
   *
   * 「回到今天」会把锚点重置回今天 —— 那时网格仍按**今天所在月**算，
   * 因为 `monthGridRange` 只取锚点的年月。
   */
  const goMonth = useCallback(
    (delta: number) => {
      setLeaving({ anchor: anchorDate, dir: delta > 0 ? 1 : -1 })
      setAnchorDate((d) => addMonths(d, delta))
    },
    [anchorDate],
  )

  const onWheelMonth = useCallback(
    (event: ReactWheelEvent) => {
      // 横向滚动（触控板横向手势）不动月份 —— 那更可能是在水平滑动
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const now = Date.now()
      if (now - wheelLockRef.current < WHEEL_COOLDOWN_MS) return
      wheelLockRef.current = now
      // deltaY > 0 = 向下滚 = 看后面的月份
      goMonth(event.deltaY > 0 ? 1 : -1)
    },
    [goMonth],
  )

  /**
   * 画某个月的网格。
   *
   * 抽成函数是为了**同时**画出「正在离开的」和「正在进来的」两个月 ——
   * 翻月时两层一起连续移动，才不会看着像「硬切 + 过场动画」。
   * 网格本身是纯展示、没有内部状态，所以按任意锚点重画都是安全的。
   */
  const renderMonthGrid = (anchor: string) => {
    const anchorMonth = monthKey(anchor)
    return (
      <div className={styles.grid}>
        {eachGridDay(monthGridRange(anchor)).map((isoDate) => {
          const inMonth = monthKey(isoDate) === anchorMonth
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
              /* `data-date` 只给测试用：按日号文本点格子不稳（格子上的日号可能带「休/班」角标），
                 有了它，端到端冒烟可以直接说「点 2026-09-20 那一格」。 */
              data-date={isoDate}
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
    )
  }

  return (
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
              // 「回到今天」也走同一条动画：离开的是当前这个月，方向按月的先后定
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
        emptyText="这个月没有安排。"
      >
        {() => (
          /* 月视图 + 当天详情。
             ⚠️ `onWheel` 只挂在**月视图那一列**（`.monthPanel`）—— 原来挂在 `.layout`
             上，而 `.layout` 把右侧当天列表也包进去了，于是在右边滚动也会翻月
             （用户：「在日历界面的任何位置滚滚轮都会切月份，你这不搞笑吗」）。 */
          <div className={styles.layout} data-testid="month-wheel-area">
            {/* ── 月视图 ──────────────────────────────────────────────── */}
            <div className={styles.monthPanel} onWheel={onWheelMonth}>
              <div className={styles.weekdayRow}>
                {['一', '二', '三', '四', '五', '六', '日'].map((w) => (
                  <span key={w} className={styles.weekday}>
                    {w}
                  </span>
                ))}
              </div>

              {/*
                翻月：**「走的」和「来的」两个月同时在场、一起连续移动**。
                用户的原话：「不是强制切换+过场动画，而是直接把当前这个日期
                往下走，上面的出来，这样才丝滑」。

                `key` 让每次翻月都重新挂载、动画从头播；`onAnimationEnd`
                把离开的那层摘掉（它带着 `pointer-events: none`，不会挡住点击）。
              */}
              <div className={styles.monthViewport}>
                {leaving !== null && (
                  <div
                    key={`leave-${leaving.anchor}`}
                    className={styles.monthLeave}
                    data-month-direction={leaving.dir}
                    aria-hidden="true"
                    onAnimationEnd={() => setLeaving(null)}
                  >
                    {renderMonthGrid(leaving.anchor)}
                  </div>
                )}
                <div
                  key={`enter-${monthKey(anchorDate)}`}
                  className={styles.monthEnter}
                  data-month-direction={leaving === null ? undefined : leaving.dir}
                >
                  {renderMonthGrid(anchorDate)}
                </div>
              </div>
            </div>

            {/* ── 选中那天的详情 ──────────────────────────────────────── */}
            <div className={styles.dayPanel} data-testid="day-panel">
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

                {/* 与「今天」页**同一套**：刻度带 + 下方事项列表，包在共用的
                    `.day-view` 容器里（间距由它给，两页才会一模一样）。
                    日历页**不要页面级滚动条**（用户明确要求），所以这一整块放在
                    一个内嵌滚动区里 —— 页面本身不滚，装不下时由这一块自己滚。 */}
                <div className="day-view">
                  <CompactDayLine
                    occurrences={selectedTimed}
                    tasks={selectedDayTasks}
                    clock={clock}
                    isoDate={selectedDate}
                    now={new Date()}
                    onSelectEvent={(occ) =>
                      setSelected((prev) => (prev?.id === occ.id ? null : occ))
                    }
                    parentTitleOf={parentTitleOf}
                  />

                  <DayItemList
                    allDay={[]}
                    timed={selectedTimed}
                    tasks={selectedDayTasks}
                    clock={clock}
                    today={selectedDate}
                    expandedId={selected?.id ?? null}
                    expandedTaskId={selectedTask?.id ?? null}
                    parentTitleOf={parentTitleOf}
                    onToggleEvent={(occ) =>
                      setSelected((prev) => (prev?.id === occ.id ? null : occ))
                    }
                    onToggleTask={(task) => {
                      setSelected(null)
                      setSelectedTask((prev) => (prev?.id === task.id ? null : task))
                    }}
                    onToggleDone={(taskId) => {
                      // C1：勾上只记一笔 + 立即落服务端，**不移除**这一行（再点可取消）
                      const wasDone = finishedNow[taskId] === 'done'
                      setFinishedNow((prev) => {
                        const next = { ...prev }
                        if (wasDone) delete next[taskId]
                        else next[taskId] = 'done'
                        return next
                      })
                      void client.setTaskStatus(taskId, wasDone ? 'todo' : 'done').then((ok) => {
                        if (!ok) {
                          setFinishedNow((prev) => {
                            const next = { ...prev }
                            if (wasDone) next[taskId] = 'done'
                            else delete next[taskId]
                            return next
                          })
                        }
                      })
                    }}
                    /*
                     * 与「今天」页**完全同一套动作** —— 用户要求「日历页统一成今天页那样」，
                     * 所以这里不再有「只读页」那套例外。
                     * C1 同样适用：取消后**留在原地划掉**，切回页面才消失。
                     */
                    onCancelTask={(task) => {
                      setFinishedNow((prev) => ({ ...prev, [task.id]: 'missed' }))
                      void client.setTaskStatus(task.id, 'missed').then((ok) => {
                        if (!ok) {
                          setFinishedNow((prev) => {
                            const next = { ...prev }
                            delete next[task.id]
                            return next
                          })
                        }
                      })
                    }}
                    finishedNow={finishedNow}
                    onEditEvent={(occ) => setEditing(occ)}
                    onEditTask={(task) => setEditingTask(task)}
                    onDeleteEvent={(occ) => {
                      void client.deleteEvent(occ.sourceEventId).then((ok) => {
                        if (ok) setSelected(null)
                      })
                    }}
                    onDeleteTask={(task) => {
                      void client.deleteTask(task.id).then((ok) => {
                        if (ok) setSelectedTask(null)
                      })
                    }}
                    busyIds={snapshot.pendingIds}
                  />
                </div>
              </div>
            </div>
          </div>
        )}
      </DataState>

      {/* 待办的编辑表单 —— 与「今天」页同一套（就地展开区里的「编辑」按钮打开它） */}
      {editingTask !== null && (
        <TaskForm
          clock={clock}
          mode="edit"
          editing={editingTask}
          onClose={() => setEditingTask(null)}
          onSubmit={async (values) => {
            const ok = await client.updateTask(editingTask.id, values)
            if (ok) setEditingTask(null)
            return ok
          }}
        />
      )}

      {/* 新建准备时段 —— 由编辑框里「准备」那一行的「＋ 添加准备」打开 */}
      {creating && (
        <EventForm
          clock={clock}
          mode="create"
          defaultDate={selectedDate}
          createDefaults={
            createPrepFor === null
              ? undefined
              : {
                  type: 'preparation',
                  parentEventId: createPrepFor.sourceEventId,
                  // 父重复时**必须**给锚点（契约要求）：为它的**哪一次**准备
                  forOccurrenceAt: createPrepFor.rrule === null ? null : createPrepFor.recurrenceAt,
                }
          }
          parentTitle={createPrepFor?.title ?? null}
          parentCandidates={preparationParentCandidates(events, createPrepFor?.sourceEventId)}
          onClose={() => {
            setCreating(false)
            setCreatePrepFor(null)
          }}
          onSubmit={async (values) => {
            const ok = await client.createEvent({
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
            if (ok) {
              setCreating(false)
              setCreatePrepFor(null)
            }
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
          loadSource={(id) => client.loadSourceEvent(id)}
          parentTitle={parentTitleOf(editing.parentEventId ?? '')}
          preparations={preparationsForOccurrence(
            events,
            editing.sourceEventId,
            editing.recurrenceAt,
          )}
          parentCandidates={preparationParentCandidates(events, editing.sourceEventId)}
          onOpenPreparation={(preparation) => setEditing(preparation)}
          /* ⚠️ 这里必须用**没滤过**的那一份（`allEvents`）：`events` 里已经没有取消掉的那些了 */
          cancelledOccurrences={cancelledOccurrencesOf(allEvents, editing.sourceEventId)}
          /* 「恢复」= 删掉那一条取消例外行（与「今天」页同一条路，见那里的注释） */
          onRestoreOccurrence={(occurrence) =>
            client.deleteOccurrence(editing.sourceEventId, occurrence.recurrenceAt)
          }
          onAddPreparation={(parent) => {
            // 与「今天」页同一条路：关掉这个框，换成「新建准备时段」（类型预设、父已带入）
            setEditing(null)
            setCreatePrepFor(parent)
            setCreating(true)
          }}
          /* 「删除」的数量随情况变：不重复一个「删除」，重复是「删除这一次」+「删除全部 N 次」 */
          onDeleteOne={async () => {
            const ok =
              editing.rrule === null
                ? await client.deleteEvent(editing.sourceEventId)
                : await client.patchOccurrence(editing.sourceEventId, {
                    cancelled: true,
                    recurrenceAt: editing.recurrenceAt,
                  })
            if (ok) setEditing(null)
            return ok
          }}
          onDeleteSeries={
            editing.rrule === null
              ? undefined
              : async () => {
                  const ok = await client.deleteEvent(editing.sourceEventId)
                  if (ok) setEditing(null)
                  return ok
                }
          }
          onRevertOccurrence={
            editing.exceptionId === null
              ? undefined
              : async () => {
                  const ok = await client.deleteOccurrence(
                    editing.sourceEventId,
                    editing.recurrenceAt,
                  )
                  if (ok) setEditing(null)
                  return ok
                }
          }
          onClose={() => setEditing(null)}
          onSubmit={async (values) => {
            const ok =
              values.scope === 'occurrence'
                ? await client.patchOccurrence(editing.sourceEventId, {
                    recurrenceAt: values.recurrenceAt ?? editing.recurrenceAt,
                    title: values.title,
                    description: values.description,
                    location: values.location,
                    isAllDay: values.isAllDay,
                    isImportant: values.isImportant,
                    startAt: values.startAt,
                    durationMin: values.durationMin,
                  })
                : await client.updateEvent(editing.sourceEventId, {
                    type: values.type,
                    title: values.title,
                    description: values.description,
                    location: values.location,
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

/**
 * 滚轮翻月的冷却时间（毫秒）。
 *
 * 触控板一次滑动会连发几十个 `wheel` 事件，不节流会一次翻过去好几个月。
 * 320ms 大致是「一次有意的滚动」与「连续滑动中相邻两次」之间的分界。
 */
const WHEEL_COOLDOWN_MS = 320

/**
 * 月视图要覆盖的范围：**从当月 1 号所在那一周的周一开始，到当月最后一天所在那一周的周日为止**。
 *
 * ## ⚠️ 这里原来有个真 bug（用户实测报出来的）
 *
 * 原实现是 `startOfWeek(anchorDate)` 起算 42 天，而 `anchorDate` 初值是**今天**。
 * 于是网格从「今天那一周的周一」开始 —— 2026-09-12 是周六，所以网格从 **9/7** 开始，
 * **9 月 1–6 日根本不在网格里**，用户看到的就是「9 月只从 7 号开始有东西」。
 *
 * 正确做法是以**当月 1 号**为基准：
 *
 * ```
 *        8月                         9月                       10月
 *  一 二 三 四 五 六 日   一 二 三 四 五 六 日   一 二 三 四 五 六 日
 *                 1  2    3  4  5  6  7  8  9    10 11 …
 *  └──── 上月的补白 ────┘ └──── 本月完整 ────┘ └─ 下月的补白 ─┘
 * ```
 *
 * 这是所有日历应用的通行做法：**网格以月为单位，不是以今天为单位**。
 */
function monthGridRange(anchorDate: string): { from: string; to: string } {
  const monthStart = `${monthKey(anchorDate)}-01`
  const from = startOfWeek(monthStart)
  const lastDay = daysInMonth(Number(anchorDate.slice(0, 4)), Number(anchorDate.slice(5, 7)))
  const monthEnd = `${monthKey(anchorDate)}-${String(lastDay).padStart(2, '0')}`
  // 到月末所在那一周的周日为止 —— 用 `startOfWeek(end)` 回到周一再加回 6 天
  const to = addDays(startOfWeek(monthEnd), 6)
  return { from, to }
}

/**
 * 网格里要渲染的日期。
 *
 * 从 `from` 逐日走到 `to`。**不是固定 42 天** —— 5 行的月份只需要 35 格，
 * 多渲染一整行空行会把页面撑高。同时加了一道上限保护：超过 42 天说明算错了，
 * 直接抛错而不是静默少渲染（少渲染＝日期凭空消失，那是最难查的一类 bug）。
 */
function eachGridDay(range: { from: string; to: string }): string[] {
  const days: string[] = []
  let cursor = range.from
  let guard = 0
  while (daysBetween(cursor, range.to) >= 0) {
    days.push(cursor)
    cursor = addDays(cursor, 1)
    guard += 1
    if (guard > 42) {
      throw new Error(`月视图网格超过 42 天：${range.from} → ${range.to}`)
    }
  }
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
function markerTintClass(marker: CalendarMarker | undefined, css: Record<string, string>): string {
  if (marker === undefined) return ''
  if (marker.kind === 'holiday') return css['cellHoliday'] ?? ''
  if (marker.kind === 'adjusted_workday') return css['cellWorkday'] ?? ''
  return ''
}
