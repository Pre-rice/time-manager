import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WheelEvent as ReactWheelEvent } from 'react'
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
  addMonths,
  daysBetween,
  daysInMonth,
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
  /**
   * 翻月方向 —— 只用于**动效**。
   *
   * 为什么需要它：内容滑入的方向必须与「翻页方向」一致，否则往未来翻的时候
   * 内容却从左边进来，观感上是错的。`+1` = 往未来（内容从右侧滑入）、
   * `-1` = 往过去。
   *
   * 它不参与任何业务计算 —— 网格范围只由 `anchorDate` 决定。
   */
  const [monthDirection, setMonthDirection] = useState<1 | -1>(1)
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
  const goMonth = useCallback((delta: number) => {
    setMonthDirection(delta > 0 ? 1 : -1)
    setAnchorDate((d) => addMonths(d, delta))
  }, [])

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
              setMonthDirection(1)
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
          /* 月视图 + 当天详情。滚轮切换月份挂在**这一块**而不是整页 ——
             否则在右侧当天列表里滚动时也会翻月，那是错的。
             `onWheel` 只在这里，见下面的 `onWheelMonth`。 */
          <div className={styles.layout} onWheel={onWheelMonth} data-testid="month-wheel-area">
            {/* ── 月视图 ──────────────────────────────────────────────── */}
            <div className={styles.monthPanel}>
              <div className={styles.weekdayRow}>
                {['一', '二', '三', '四', '五', '六', '日'].map((w) => (
                  <span key={w} className={styles.weekday}>
                    {w}
                  </span>
                ))}
              </div>

              {/*
                ⚠️ `key` 是**动效的关键**：翻月时 anchorDate 变了，但 React 会
                复用同一个 DOM 节点，CSS 动画因此不会重放（`animation-name`
                没变）。用「月份」当 key 强制重新挂载，动画才会每次从头播。
                这是「翻月毫无过渡、硬切一下」那个问题的正解 ——
                不是为了重置状态（网格本来就是纯展示，没有内部状态）。
              */}
              <div
                key={monthKey(anchorDate)}
                className={styles.grid}
                data-month-direction={monthDirection}
              >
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
                  selectedTaskId={null}
                  parentTitleOf={parentTitleOf}
                  onSelectEvent={setSelected}
                  /* 日历页右侧是「看某一天」的地方，不做写操作入口 ——
                     要改待办去它的详情，那里有编辑/完成/删除（今天页与待办页）。
                     这里传空实现是**刻意的**：不在这里放一个按下去没反应的按钮。 */
                  onSelectTask={() => undefined}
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
function markerTintClass(
  marker: CalendarMarker | undefined,
  css: Record<string, string>,
): string {
  if (marker === undefined) return ''
  if (marker.kind === 'holiday') return css['cellHoliday'] ?? ''
  if (marker.kind === 'adjusted_workday') return css['cellWorkday'] ?? ''
  return ''
}
