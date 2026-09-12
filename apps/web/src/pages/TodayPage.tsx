import { useEffect, useMemo, useState } from 'react'
import type { EventOccurrence } from '@tm/shared/contracts'
import type { ViewKey } from '../App.js'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { AiExtractPanel, type ConfirmedItem } from '../components/AiExtractPanel.js'
import { DataState, FreshnessNotice } from '../components/DataState.js'
import { EventDetail } from '../components/EventDetail.js'
import { EventForm, type EventFormValues } from '../components/EventForm.js'
import { PreparationForm } from '../components/PreparationForm.js'
import { SyncStatusLine } from '../components/SyncStatusLine.js'
import { AllDayChip } from '../components/EventBlock.js'
import { Timeline } from '../components/Timeline.js'
import { allDayOnDay, preparationsOf, timedOnDay, upcomingExams } from '../domain/events.js'
import { hasOverlap } from '../domain/layout.js'
import { compareTasks, isOpen, segmentOf } from '../domain/tasks.js'
import styles from './TodayPage.module.css'

/**
 * 「今天」页 —— 最高频的视图。
 *
 * 依据 `docs/视图与交互设计.md` §1.2 与 §二，从上到下是：
 *   日期+周次+休/班标记 → 数据新鲜度与同步按钮（**同一行**，用户明确要求）
 *   → 全天时间轴（默认滚到当前时刻）→「接下来」（未来 7 天的考试）
 *   → 今天到期与无 DDL 的待办 → 早安卡片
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
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<EventOccurrence | null>(null)
  const [preparingFor, setPreparingFor] = useState<EventOccurrence | null>(null)
  const [aiOpen, setAiOpen] = useState(false)
  const [somedayOpen, setSomedayOpen] = useState(false)

  const now = useNow()
  const today = clock.businessDate(now)
  const dateLabel = clock.formatDateWithWeekday(now)

  const events = snapshot.events.kind === 'ready' ? snapshot.events.data : []
  const tasks = snapshot.tasks.kind === 'ready' ? snapshot.tasks.data : []
  const markers = snapshot.markers.kind === 'ready' ? snapshot.markers.data : []

  const allDay = useMemo(() => allDayOnDay(events, clock, today), [events, clock, today])
  const timed = useMemo(() => timedOnDay(events, clock, today), [events, clock, today])
  const exams = useMemo(() => upcomingExams(events, clock, today, 7), [events, clock, today])
  const overlap = useMemo(() => hasOverlap(timed), [timed])

  const todayTasks = useMemo(
    () =>
      tasks
        .filter((t) => isOpen(t))
        .filter((t) => {
          const segment = segmentOf(t, clock, today)
          return segment === 'overdue' || segment === 'today'
        })
        .sort(compareTasks),
    [tasks, clock, today],
  )
  const somedayTasks = useMemo(
    () => tasks.filter((t) => isOpen(t) && t.deadline === null).sort(compareTasks),
    [tasks],
  )

  const marker = markers.find((m) => m.date === today) ?? null
  const weekIndex = weekOfSemester(today)

  const selectedChildren = useMemo(
    () => (selected === null ? [] : preparationsOf(events, selected.sourceEventId)),
    [events, selected],
  )

  const parentTitleOf = (parentEventId: string): string | null =>
    events.find((e) => e.sourceEventId === parentEventId)?.title ?? null

  return (
    <div className={styles.page}>
      {/* ── 顶部：日期 + 周次 + 休/班 ─────────────────────────────────────── */}
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <h1 className={styles.date}>
            {dateLabel}
            {marker !== null && (
              <span
                className={marker.kind === 'holiday' ? styles.markerHoliday : styles.markerWorkday}
                title={marker.label}
              >
                {marker.kind === 'holiday' ? '休' : marker.kind === 'adjusted_workday' ? '班' : '·'}
              </span>
            )}
          </h1>
          <p className={styles.subline}>
            {weekIndex === null ? '未设置学期起始日' : `第 ${String(weekIndex)} 教学周`}
            {marker !== null && <> · {marker.label}</>}
          </p>
        </div>

        <div className={styles.headerActions}>
          <button type="button" className="btn-quiet" onClick={() => setAiOpen(true)}>
            用一句话添加
          </button>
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

            {overlap && <p className={styles.overlap}>有日程时间重叠，已并排显示。</p>}

            {allDay.length > 0 && (
              <div className={styles.allDayRow}>
                {allDay.map((occ) => (
                  <AllDayChip key={occ.id} occurrence={occ} onClick={() => setSelected(occ)} />
                ))}
              </div>
            )}

            <Timeline
              occurrences={timed}
              clock={clock}
              isoDate={today}
              showNowLine
              selectedId={selected?.id ?? null}
              onSelect={setSelected}
              parentTitleOf={parentTitleOf}
            />
          </>
        )}
      </DataState>

      {/* ── 接下来：未来 7 天的考试 ──────────────────────────────────────── */}
      <section className={styles.section}>
        <h2 className="section-title">接下来</h2>
        {exams.length === 0 ? (
          <p className="muted">未来 7 天没有考试。</p>
        ) : (
          <ul className={styles.examList}>
            {exams.map((exam) => (
              <li key={exam.id}>
                <button type="button" className={styles.examItem} onClick={() => setSelected(exam)}>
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
        )}
      </section>

      {/* ── 今天的待办 ───────────────────────────────────────────────────── */}
      <section className={styles.section}>
        <header className={styles.sectionHead}>
          <h2 className="section-title">今天的待办</h2>
          <button type="button" className="btn-plain" onClick={() => onNavigate('tasks')}>
            全部待办
          </button>
        </header>

        <DataState
          state={snapshot.tasks}
          label="待办"
          onRetry={() => void client.refreshAll()}
          emptyText="今天没有到期的待办。"
        >
          {() =>
            todayTasks.length === 0 ? (
              <p className="muted">今天没有到期的待办。</p>
            ) : (
              <ul className={styles.taskList}>
                {todayTasks.map((task) => {
                  const overdue = segmentOf(task, clock, today) === 'overdue'
                  return (
                    <li key={task.id} className={styles.taskItem}>
                      <input
                        type="checkbox"
                        checked={false}
                        onChange={() => void client.setTaskStatus(task.id, 'done')}
                        aria-label={`完成「${task.title}」`}
                      />
                      <span className={styles.taskTitle}>{task.title}</span>
                      {task.isImportant && <span className={styles.taskStar}>★</span>}
                      {overdue && <span className={styles.overdueTag}>已逾期</span>}
                      {task.deadline !== null && (
                        <time className={`num ${styles.taskTime}`}>
                          {clock.formatTime(new Date(task.deadline))}
                        </time>
                      )}
                    </li>
                  )
                })}
              </ul>
            )
          }
        </DataState>

        {/* D5：无 DDL 的待办**显示但折在底部**，不与日程争注意力 */}
        {somedayTasks.length > 0 && (
          <div className={styles.someday}>
            <button type="button" className="btn-plain" onClick={() => setSomedayOpen((v) => !v)}>
              {somedayOpen ? '收起' : `随时可做（${String(somedayTasks.length)}）`}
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
        )}
      </section>

      {/* ── 早安卡片 ─────────────────────────────────────────────────────── */}
      <section className={styles.section}>
        <h2 className="section-title">早安</h2>
        <div className={styles.morningCard}>
          <p className={styles.morningText}>
            今天有 {timed.length + allDay.length} 项日程
            {todayTasks.length > 0 ? `、${String(todayTasks.length)} 件到期的事` : ''}。
            {exams.length > 0 && ` 最近一场考试在 ${clock.formatDateWithWeekday(new Date(exams[0]!.startAt))}。`}
          </p>
          <p className="muted">
            这段文案目前是根据数据<strong>本地拼的</strong>；AI 生成的早安文案属于 P2（每天凌晨 4 点
            服务端生成 + 推送，见 `docs/数据一致性与任务可靠性设计.md` §3.3）。
          </p>
        </div>
      </section>

      {/* ── 详情与表单 ───────────────────────────────────────────────────── */}
      {selected !== null && (
        <EventDetail
          occurrence={selected}
          clock={clock}
          parentTitle={
            selected.parentEventId === null ? null : parentTitleOf(selected.parentEventId)
          }
          children={selectedChildren}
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

      {creating && (
        <EventForm
          clock={clock}
          mode="create"
          defaultDate={today}
          onClose={() => setCreating(false)}
          onSubmit={async (values: EventFormValues) => {
            const ok = await client.createEvent(toCreateRequest(values))
            if (ok) setCreating(false)
            return ok
          }}
        />
      )}

      {editing !== null && (
        <EventForm
          clock={clock}
          mode="edit"
          defaultDate={today}
          editing={editing}
          onClose={() => setEditing(null)}
          onSubmit={async (values: EventFormValues) => {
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

      {aiOpen && (
        <AiExtractPanel
          clock={clock}
          rawText=""
          onClose={() => setAiOpen(false)}
          onConfirm={async (items: ConfirmedItem[]) => {
            for (const item of items) {
              if (item.kind === 'task') {
                await client.createTask({ title: item.title, deadline: item.deadline })
              } else {
                await client.createEvent({
                  title: item.title,
                  startAt: item.startAt,
                  durationMin: item.durationMin,
                })
              }
            }
            setAiOpen(false)
            return true
          }}
        />
      )}
    </div>
  )
}

/** 表单值 → 创建请求（只在这里做一次映射，避免两处各写一遍默认值） */
function toCreateRequest(values: EventFormValues) {
  return {
    title: values.title,
    type: values.type,
    isAllDay: values.isAllDay,
    isImportant: values.isImportant,
    startAt: values.startAt,
    durationMin: values.durationMin,
    rrule: values.rrule,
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

/**
 * 「第几教学周」。
 *
 * ⚠️ **暂时算不出来，如实返回 `null` 而不是编一个数**：
 * 教学周需要「学期起始日」，而那个数据的来源是复旦课表页内嵌的
 * `var semesters`（P1-A 的 `parse/semesters.ts`）。在拿到学期起始日之前，
 * 显示「第 6 教学周」就是**造数据**。所以界面显示「未设置学期起始日」。
 */
function weekOfSemester(_isoDate: string): number | null {
  return null
}
