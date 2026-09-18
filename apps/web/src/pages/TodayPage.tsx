import { useEffect, useMemo, useState } from 'react'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import type { ViewKey } from '../App.js'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { AiExtractPanel, type ConfirmedItem } from '../components/AiExtractPanel.js'
import { DataState, FreshnessNotice } from '../components/DataState.js'
import { EventForm, type EventFormValues } from '../components/EventForm.js'
import { PendingSection } from '../components/PendingSection.js'
import { TaskForm } from '../components/TaskForm.js'
import { SyncStatusLine } from '../components/SyncStatusLine.js'
import { AllDayChip } from '../components/EventBlock.js'
import { CompactDayLine } from '../components/CompactDayLine.js'
import { DayItemList, type FinishKind } from '../components/DayItemList.js'
import {
  allDayOnDay,
  visibleOccurrences,
  cancelledOccurrencesOf,
  preparationParentCandidates,
  preparationsForOccurrence,
  preparationsOf,
  timedOnDay,
  upcomingExams,
} from '../domain/events.js'
import { compareTasks, isOpen, segmentOf } from '../domain/tasks.js'
import { semesterPosition } from '../domain/time.js'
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
  /**
   * 选中的**待办** —— 与选中的日程分开放。
   *
   * 两种 id 空间不同（`EventOccurrence.id` 是 `<源id>@<时刻>`，待办是行 id），
   * 混成一个字段迟早会撞。而且两者要显示的详情也不同。
   */
  const [selectedTask, setSelectedTask] = useState<TaskRow | null>(null)
  const [creating, setCreating] = useState(false)
  /**
   * 「新建准备时段」要挂的父 —— **新建准备统一走 EventForm（类型选「准备」）**，
   * 入口是编辑框里「准备」那一行的「＋ 添加准备」（`PreparationForm` 已删）。
   */
  const [createPrepFor, setCreatePrepFor] = useState<EventOccurrence | null>(null)
  const [editing, setEditing] = useState<EventOccurrence | null>(null)
  const [editingTask, setEditingTask] = useState<TaskRow | null>(null)
  const [aiOpen, setAiOpen] = useState(false)
  const [somedayOpen, setSomedayOpen] = useState(false)
  /**
   * **本次进入今天页期间刚「结束掉」的待办** —— id → 是完成还是取消。
   *
   * 用户定的 C1（`docs/视图与交互设计.md` §C1）：「勾选完成后**不立即消失**，
   * 等**下次切回这个页面**时再消失」；后来你补充「点**取消**后也应该是划去，
   * 和完成待办是一样的逻辑」。所以两种结束**都**留在原地画成划掉的样子。
   *
   * 页面对待办是「只取未结束的」，所以结束完本来会立刻从列表里掉出去。
   * 这里记一个表，让它们留下来；表是组件本地状态，切走时页面卸载、表清空 ——
   * 「下次切回」的过滤就自然发生了。
   *
   * 关键：**结束状态必须立即落服务端**，否则「不消失」会变成「永不消失」。
   */
  const [finishedNow, setFinishedNow] = useState<Record<string, FinishKind>>({})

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

  const marker = markers.find((m) => m.date === today) ?? null
  const position = semester === null ? null : semesterPosition(today, semester)

  const parentTitleOf = (parentEventId: string): string | null =>
    events.find((e) => e.sourceEventId === parentEventId)?.title ?? null

  /*
   * 详情**就在列表里就地展开**（用户逐轮定稿，规格见 `docs/视图与交互设计.md` §8.3）：
   * 不再有右侧那一列，也不再是「选中一个对象、复制一份快照」——
   * `selected` / `selectedTask` 现在只是「哪一行是展开的」的标记，
   * 展开区里的内容由 `DayItemList` 从那一行自己的数据渲染。
   *
   * 这样顺带修掉一个实测挖出来的 bug：原来详情面板存的是**点击那一刻的快照**，
   * 改完日程它不刷新，面板上还显示旧标题/旧时间。
   */

  return (
    <div className={styles.page}>
      <div className={styles.mainCol}>
        {/*
          「待确认」放在**最前面**（用户要求），但**不占一整屏**：
          它是一条发丝线分隔的窄行，不是一张卡片。理由见
          `PendingSection.module.css` 顶部那段 —— 上一版做成了通用边框盒子，
          与「一张印刷干净的日程纸」这套体系毫无关系。
        */}
        <PendingSection />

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

              {/* 全天日程**排在最前**（用户明确要求）。它们没有时刻，不进横轴。 */}
              {allDay.length > 0 && (
                <div className={styles.allDayRow}>
                  {allDay.map((occ) => (
                    <AllDayChip key={occ.id} occurrence={occ} onClick={() => setSelected(occ)} />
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

                {/*
                横轴下方依次列出今天的事项；点一行**就在那一行下面**展开。

                ⚠️ **全天日程传空数组**（2026-09-17 修「建一条日程出现两条」）。

                上面第 194–200 行那一行全天标签**已经把全天日程画完了**
                （用户明确要求「全天排在最前」）。这里原来传的是 `allDay={allDay}`，
                于是**同一条全天日程被画了两遍** —— 一遍在标签行、一遍在列表里。

                复现方式（已在真浏览器里跑通）：新建一条**勾了「全天」**的日程，
                今天页立刻出现两个一模一样的。

                日历页一开始就是对的（`CalendarPage.tsx` 里传的是 `allDay={[]}`）——
                也就是说「**全天只在标签行、不进列表**」是这个项目已经定下的约定，
                今天页只是没跟上。所以这里不是新规矩，是**向已有的那一边对齐**。
              */}
                <DayItemList
                  allDay={[]}
                  timed={timed}
                  tasks={todayTasks}
                  clock={clock}
                  today={today}
                  expandedId={selected?.id ?? null}
                  expandedTaskId={selectedTask?.id ?? null}
                  parentTitleOf={parentTitleOf}
                  onToggleEvent={(occ) => {
                    // 手风琴：展开另一个时，当前这条自动收回
                    setSelectedTask(null)
                    setSelected((prev) => (prev?.id === occ.id ? null : occ))
                  }}
                  onToggleTask={(task) => {
                    setSelected(null)
                    setSelectedTask((prev) => (prev?.id === task.id ? null : task))
                  }}
                  onToggleDone={(taskId) => {
                    /*
                     * C1：勾上只是「本地记一笔 + 立即落服务端」，**不移除**这一行。
                     * 再点一次可以取消完成（与移动端一致）。
                     * 失败要把记录恢复原状，否则界面会撒谎说已经完成了。
                     */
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
                   * 「取消」= **该做但没做成**（状态 `missed`），与「删除」不同：
                   * 删除是完全取消、不计入统计，取消计入统计。见 §8.3.1。
                   * C1 同样适用：**留在原地划掉**，切回页面才消失 —— 你说
                   * 「点取消后应该是划去，和完成待办是一样的逻辑」。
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
                  <button
                    type="button"
                    className={styles.examItem}
                    onClick={() => setSelected(exam)}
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
          )}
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
              <button type="button" className="btn-plain" onClick={() => setSomedayOpen((v) => !v)}>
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
            <p className={styles.morningText}>
              今天有 {timed.length + allDay.length} 项日程
              {todayTasks.length > 0 ? `、${String(todayTasks.length)} 件到期的事` : ''}。
              {exams.length > 0 &&
                ` 最近一场考试在 ${clock.formatDateWithWeekday(new Date(exams[0]!.startAt))}。`}
            </p>
            <p className="muted">
              这段文案目前是根据数据<strong>本地拼的</strong>；AI 生成的早安文案属于 P2（每天凌晨 4
              点 服务端生成 + 推送，见 `docs/drafts/数据一致性与任务可靠性设计.md` §3.3）。
            </p>
          </div>
        </section>
      </div>

      {/* ── 弹层表单（不属于任何一栏，是覆盖在页面上的对话框）──────────────── */}
      {creating && (
        <EventForm
          clock={clock}
          mode="create"
          defaultDate={today}
          /*
           * 「＋ 添加准备」带过来的预设：类型＝准备、父已确定。
           * 父是重复日程时**必须**给锚点（契约要求）—— 锚点就是父那一次发生的原始时刻。
           */
          createDefaults={
            createPrepFor === null
              ? undefined
              : {
                  type: 'preparation',
                  parentEventId: createPrepFor.sourceEventId,
                  forOccurrenceAt: createPrepFor.rrule === null ? null : createPrepFor.recurrenceAt,
                }
          }
          parentTitle={createPrepFor?.title ?? null}
          parentCandidates={preparationParentCandidates(events, createPrepFor?.sourceEventId)}
          onClose={() => {
            setCreating(false)
            setCreatePrepFor(null)
          }}
          onSubmit={async (values: EventFormValues) => {
            const ok = await client.createEvent(toCreateRequest(values))
            if (ok) {
              setCreating(false)
              setCreatePrepFor(null)
            }
            return ok
          }}
        />
      )}

      {editingTask !== null && (
        <TaskForm
          clock={clock}
          mode="edit"
          editing={editingTask}
          onClose={() => setEditingTask(null)}
          onSubmit={async (values) => {
            const ok = await client.updateTask(editingTask.id, values)
            if (ok) {
              setEditingTask(null)
              // 详情面板要跟着更新，否则它还显示旧标题/旧 DDL
              setSelectedTask((prev) => (prev === null ? null : { ...prev, ...values }))
            }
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
          /*
           * 「恢复」= 删掉那一条取消例外行（服务端 `deleteOccurrence` 就是干这个的，
           * 与「撤销单次修改」同一个端点）。成功后数据层会重取窗口，
           * 于是这一条从「已取消」列表里消失、日程也回到它原来的位置。
           */
          onRestoreOccurrence={(occurrence) =>
            client.deleteOccurrence(editing.sourceEventId, occurrence.recurrenceAt)
          }
          onAddPreparation={(parent) => {
            // 「＋ 添加准备」→ 关掉这个框，换成「新建准备时段」（类型预设成准备、父已带入）
            setEditing(null)
            setCreatePrepFor(parent)
            setCreating(true)
          }}
          /*
           * 「删除」按钮的数量随情况变（用户定案）：
           *   不重复 → 一个「删除」；重复 →「删除这一次」+「删除全部 N 次」。
           * 重复时「删除这一次」= **这一次不上了**（落一条 cancelled 例外行，
           * 规则一行不动，源记录也不标 userModified）。
           */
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
          onSubmit={async (values: EventFormValues) => {
            /*
             * 「只改这一次」与「改整条系列」打的是**两个端点**，由表单给出的
             * `scope` 决定（表单不认识数据层，路由放在页面这一层）。
             */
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
