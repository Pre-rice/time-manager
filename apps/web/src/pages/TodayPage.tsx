import { useEffect, useMemo, useState } from 'react'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import type { ViewKey } from '../App.js'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { DataState, FreshnessNotice } from '../components/DataState.js'
import { EventForm, type EventFormValues } from '../components/EventForm.js'
import { SyncStatusLine } from '../components/SyncStatusLine.js'
import { AllDayChip } from '../components/EventBlock.js'
import { CompactDayLine } from '../components/CompactDayLine.js'
import { DayItemList } from '../components/DayItemList.js'
import {
  allDayOnDay,
  visibleOccurrences,
  preparationParentCandidates,
  preparationsOf,
  timedOnDay,
  upcomingExams,
} from '../domain/events.js'
import { compareTasks, isOpen, segmentOf } from '../domain/tasks.js'
import { semesterPosition } from '../domain/time.js'
import { ItemDetails } from '../components/ItemDetails.js'
import { SplitView } from '../components/SplitView.js'
import { useTaskFinish } from '../components/useTaskFinish.js'
import styles from './TodayPage.module.css'

/**
 * 「今天」页 —— 最高频的视图。
 *
 * 依据 `docs/视图与交互设计.md` §1.2 与 §二，从上到下是：
 *   日期+周次+休/班标记 → 数据新鲜度与同步按钮（**同一行**，用户明确要求）
 *   → 全天时间轴（默认滚到当前时刻）→「接下来」（未来 7 天的考试）
 *   → 今日到期、已逾期与无 DDL 的待办 → 早安卡片
 * 待确认与一句话添加在真实能力接入前不展示（§十三）。
 *
 * ## 三个刻意的决定（§二）
 *
 * - **打开即「今天」**，不是打开即日历 —— 翻到日历再找今天，多两步
 * - **时间轴显示全天，只是默认滚到当前时刻** —— 你会想知道「下午还有什么」
 * - **加载失败不显示空白**：有缓存就显示缓存 + 一行「更新失败」；没缓存就明确错误 + 重试
 */

export interface TodayPageProps {
  onNavigate: (view: ViewKey) => void
}

export function TodayPage({ onNavigate }: TodayPageProps) {
  const { clock, client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [selected, setSelected] = useState<EventOccurrence | null>(null)
  /**
   * 选中的**待办** —— 与选中的日程分开放。
   *
   * 两种 id 空间不同（`EventOccurrence.id` 是 `<源id>@<时刻>`，待办是行 id），
   * 混成一个字段迟早会撞。而且两者要显示的详情也不同。
   */
  const [selectedTask, setSelectedTask] = useState<TaskRow | null>(null)
  const [creating, setCreating] = useState(false)
  const [somedayOpen, setSomedayOpen] = useState(false)
  const { finishedNow, changeStatus, toggleDone } = useTaskFinish()

  const now = useNow()
  const today = clock.businessDate(now)
  const dateLabel = clock.formatDateWithWeekday(now)

  // ⚠️ 过 `visibleOccurrences()` 滤掉被取消的 —— 契约从 schemaVersion 5 起
  // **照样返回**取消的发生（好让「恢复这一次」做得出来），所以每个视图都要自己滤一次。
  const allEvents = snapshot.events.kind === 'ready' ? snapshot.events.data : []
  const events = visibleOccurrences(allEvents)
  const tasks = snapshot.tasks.kind === 'ready' ? snapshot.tasks.data : []
  const markers = snapshot.markers.kind === 'ready' ? snapshot.markers.data : []
  /**
   * 当前学期（同步时由服务端写下）。
   *
   * `ready` + `null` = **还没成功同步过**，与「加载中/取失败」是两回事：
   * 前者显示「未设置学期起始日」，后者显示的是加载态或错误（不在这里编一句话）。
   */
  const semester = snapshot.semester.kind === 'ready' ? snapshot.semester.data : null

  const allDay = useMemo(() => allDayOnDay(events, clock, today), [events, clock, today])
  const timed = useMemo(() => timedOnDay(events, clock, today), [events, clock, today])
  const exams = useMemo(() => upcomingExams(events, clock, today, 7), [events, clock, today])

  const todayTasks = useMemo(
    () =>
      tasks
        .filter((t) => {
          const segment = segmentOf(t, clock, today)
          if (segment !== 'overdue' && segment !== 'today') return false
          // C1：刚结束的（完成或取消）要**继续留在列表里**，否则一点就消失
          return isOpen(t) || finishedNow[t.id] !== undefined
        })
        .sort(compareTasks),
    [tasks, clock, today, finishedNow],
  )
  const somedayTasks = useMemo(
    () => tasks.filter((t) => isOpen(t) && t.deadline === null).sort(compareTasks),
    [tasks],
  )
  // 留行只影响列表；汇总始终只统计仍未完成的待办。
  const dueTodayCount = todayTasks.filter(
    (task) => isOpen(task) && segmentOf(task, clock, today) === 'today',
  ).length
  const overdueCount = todayTasks.filter(
    (task) => isOpen(task) && segmentOf(task, clock, today) === 'overdue',
  ).length
  const eventCount = timed.length + allDay.length

  const marker = markers.find((m) => m.date === today) ?? null
  const position = semester === null ? null : semesterPosition(today, semester)

  const parentTitleOf = (parentEventId: string): string | null =>
    events.find((e) => e.sourceEventId === parentEventId)?.title ?? null

  return (
    <SplitView
      detail={
        selected !== null || selectedTask !== null ? (
          <ItemDetails
            key={selected !== null ? `event-${selected.id}` : `task-${selectedTask!.id}`}
            selection={
              selected !== null
                ? { kind: 'event', id: selected.id }
                : { kind: 'task', id: selectedTask!.id }
            }
            onClose={() => {
              setSelected(null)
              setSelectedTask(null)
            }}
            onTaskStatus={changeStatus}
          />
        ) : null
      }
    >
      <div className={styles.page}>
        <div className={styles.mainCol}>
          {/* 顶部：日期 + 周次 + 休/班 */}
          <header className={styles.header}>
            <div className={styles.headerMain}>
              <h1 className={styles.date}>
                {dateLabel}
                {marker !== null && (
                  <span
                    className={
                      marker.kind === 'holiday' ? styles.markerHoliday : styles.markerWorkday
                    }
                    title={marker.label}
                  >
                    {marker.kind === 'holiday'
                      ? '休'
                      : marker.kind === 'adjusted_workday'
                        ? '班'
                        : '·'}
                  </span>
                )}
              </h1>
              <p className={styles.subline}>
                {position === null
                  ? '未设置学期起始日'
                  : position.kind === 'before'
                    ? '学期未开始'
                    : position.kind === 'after'
                      ? '学期已结束'
                      : `第 ${String(position.week)} 教学周`}
                {marker !== null && <> · {marker.label}</>}
              </p>
            </div>

            <div className={styles.headerActions}>
              <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
                新建日程
              </button>
            </div>
          </header>

          {/* 数据新鲜度 + 同步按钮在**同一行**（用户明确要求 C7） */}
          <SyncStatusLine
            state={snapshot.sync}
            clock={clock}
            onSync={() => void client.triggerSync()}
            syncing={snapshot.pendingIds.includes('sync')}
            onRetryLoad={() => void client.refreshAll()}
          />

          <DataState
            renderEmpty
            state={snapshot.events}
            label="日程"
            onRetry={() => void client.refreshAll()}
            emptyText="今天没有安排。"
          >
            {() => (
              <>
                <FreshnessNotice
                  cachedAt={snapshot.events.kind === 'ready' ? snapshot.events.cachedAt : null}
                  now={now}
                />

                {/* 全天日程**排在最前**（用户明确要求）。它们没有时刻，不进横轴。 */}
                {allDay.length > 0 && (
                  <div className={styles.allDayRow}>
                    {allDay.map((occ) => (
                      <AllDayChip
                        key={occ.id}
                        occurrence={occ}
                        onClick={() => {
                          setSelectedTask(null)
                          setSelected(occ)
                        }}
                      />
                    ))}
                  </div>
                )}

                {/*
                刻度带 + 事项列表**包在一个共用容器里**（`.day-view`，定义在 global.css）。
                间距必须由这一层给：交给页面容器的 gap，日历页就会和这里不一样
                （实测 40px vs 16px，用户一眼看出「日历页挤成一坨」）。
              */}
                <div className="day-view">
                  {/* 一天的事务分布 —— 一条紧凑横轴 */}
                  <CompactDayLine
                    occurrences={timed}
                    tasks={todayTasks}
                    clock={clock}
                    isoDate={today}
                    now={now}
                    onSelectEvent={(occ) => {
                      setSelectedTask(null)
                      setSelected((prev) => (prev?.id === occ.id ? null : occ))
                    }}
                    parentTitleOf={parentTitleOf}
                  />

                  {/* 全天只在上方标签行展示；混合列表等两类数据读取成功后再判断空态。 */}
                  <DataState
                    renderEmpty
                    state={snapshot.tasks}
                    label="待办"
                    onRetry={() => void client.refreshAll()}
                    emptyText=""
                  >
                    {() => (
                      <DayItemList
                        allDay={[]}
                        timed={timed}
                        tasks={todayTasks}
                        clock={clock}
                        today={today}
                        selectedId={selected?.id ?? null}
                        selectedTaskId={selectedTask?.id ?? null}
                        parentTitleOf={parentTitleOf}
                        onToggleEvent={(occ) => {
                          setSelectedTask(null)
                          setSelected((prev) => (prev?.id === occ.id ? null : occ))
                        }}
                        onToggleTask={(task) => {
                          setSelected(null)
                          setSelectedTask((prev) => (prev?.id === task.id ? null : task))
                        }}
                        onToggleDone={toggleDone}
                        finishedNow={finishedNow}
                        busyIds={snapshot.pendingIds}
                      />
                    )}
                  </DataState>
                </div>
              </>
            )}
          </DataState>

          {/* ── 接下来：未来 7 天的考试 ──────────────────────────────────────── */}
          <section className={styles.section}>
            <h2 className="section-title">接下来</h2>
            <DataState
              renderEmpty
              state={snapshot.events}
              label="考试日程"
              onRetry={() => void client.refreshAll()}
              emptyText=""
            >
              {() =>
                exams.length === 0 ? (
                  <p className="muted">未来 7 天没有考试。</p>
                ) : (
                  <ul className={styles.examList}>
                    {exams.map((exam) => (
                      <li key={exam.id}>
                        <button
                          type="button"
                          className={styles.examItem}
                          onClick={() => {
                            setSelectedTask(null)
                            setSelected(exam)
                          }}
                        >
                          <span className={styles.examDate}>
                            {clock.formatDateWithWeekday(new Date(exam.startAt))}{' '}
                            <time className="num">{clock.formatTime(new Date(exam.startAt))}</time>
                          </span>
                          <span className={styles.examTitle}>{exam.title}</span>
                          <span className={styles.examPrep}>
                            {preparationsOf(events, exam.sourceEventId).length > 0
                              ? `已排 ${String(preparationsOf(events, exam.sourceEventId).length)} 段准备`
                              : '还没排准备'}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )
              }
            </DataState>
          </section>

          {/* ── 随时可做（无 DDL 的待办）────────────────────────────────────────
          用户明确要求：**无 DDL 的待办不进横轴与上方的时间序列**（它们没有时间点，
          混进去会让人以为「今天必须做完」）。但它们仍要能在这里被看到与勾掉，
          所以单独折在底部，不与日程争注意力（原设计 D5）。 */}
          {somedayTasks.length > 0 && (
            <section className={styles.section}>
              <header className={styles.sectionHead}>
                <h2 className="section-title">随时可做</h2>
                <button type="button" className="btn-plain" onClick={() => onNavigate('tasks')}>
                  全部待办
                </button>
              </header>
              <div className={styles.someday}>
                <button
                  type="button"
                  className="btn-plain"
                  onClick={() => setSomedayOpen((v) => !v)}
                >
                  {somedayOpen ? '收起' : `展开（${String(somedayTasks.length)}）`}
                </button>
                {somedayOpen && (
                  <ul className={styles.taskList}>
                    {somedayTasks.map((task) => (
                      <li key={task.id} className={styles.taskItem}>
                        <input
                          type="checkbox"
                          checked={false}
                          onChange={() => void client.setTaskStatus(task.id, 'done')}
                          aria-label={`完成「${task.title}」`}
                        />
                        <span className={styles.taskTitle}>{task.title}</span>
                        {task.isImportant && <span className={styles.taskStar}>★</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}

          {/* ── 早安卡片 ─────────────────────────────────────────────────────── */}
          <section className={styles.section}>
            <h2 className="section-title">早安</h2>
            <div className={styles.morningCard}>
              <DataState
                renderEmpty
                state={snapshot.events}
                label="日程"
                onRetry={() => void client.refreshAll()}
                emptyText=""
              >
                {() => (
                  <DataState
                    renderEmpty
                    state={snapshot.tasks}
                    label="待办"
                    onRetry={() => void client.refreshAll()}
                    emptyText=""
                  >
                    {() => (
                      <p className={styles.morningText}>
                        {eventCount === 0 && dueTodayCount === 0 && overdueCount === 0
                          ? '今天没有日程或到期的待办。'
                          : `今天有 ${String(eventCount)} 项日程${dueTodayCount > 0 ? `、${String(dueTodayCount)} 件今日到期的待办` : ''}${overdueCount > 0 ? `，还有 ${String(overdueCount)} 件已逾期待办` : ''}。`}
                        {exams.length > 0 &&
                          ` 最近一场考试在 ${clock.formatDateWithWeekday(new Date(exams[0]!.startAt))}。`}
                      </p>
                    )}
                  </DataState>
                )}
              </DataState>
              <p className="muted">根据当前已加载的日程和待办汇总。</p>
            </div>
          </section>
        </div>

        {/* ── 弹层表单（不属于任何一栏，是覆盖在页面上的对话框）──────────────── */}
        {creating && (
          <EventForm
            clock={clock}
            mode="create"
            defaultDate={today}
            parentCandidates={preparationParentCandidates(events)}
            onClose={() => setCreating(false)}
            onSubmit={async (values: EventFormValues) => {
              const ok = await client.createEvent(toCreateRequest(values))
              if (ok) {
                setCreating(false)
              }
              return ok
            }}
          />
        )}
      </div>
    </SplitView>
  )
}

/** 表单值 → 创建请求（只在这里做一次映射，避免两处各写一遍默认值） */
function toCreateRequest(values: EventFormValues) {
  return {
    title: values.title,
    type: values.type,
    description: values.description,
    isAllDay: values.isAllDay,
    isImportant: values.isImportant,
    startAt: values.startAt,
    durationMin: values.durationMin,
    rrule: values.rrule,
    location: values.location,
    // 准备时段才有父 —— 契约：不是准备就必无父（`ck_events_parent_required`）
    parentEventId: values.parentEventId,
    forOccurrenceAt: values.forOccurrenceAt,
  }
}

/** 每分钟跳一次的当前时刻（供「现在」线与相对时间用） */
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
