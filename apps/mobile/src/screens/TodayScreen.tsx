import { useMemo, useState } from 'react'
import { ScrollView, View } from 'react-native'
import type { EventOccurrence, TaskRow } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Banner, Card, Divider, EmptyState, Tap } from '../components/primitives.js'
import { Timeline, occurrenceAccessibilityLabel } from '../components/Timeline.js'
import { SyncBar } from '../components/SyncBar.js'
import {
  useEvents,
  useMarkers,
  useSyncStatus,
  useTasks,
  mutations,
  waitForSyncToFinish,
} from '../data/hooks.js'
import { useSession } from '../data/session.js'
import { HOUR_HEIGHT_OPTIONS } from '../theme/tokens.js'
import {
  addDays,
  businessDateOf,
  businessDayRange,
  clockOf,
  fullDayLabel,
  humanizeSince,
  parseBusinessDate,
} from '../data/time.js'
import { dayBadge, describeMarkers, groupMarkersByDate } from '../data/markers.js'
import { EventSheet } from './EventSheet.js'
import { TaskRowItem } from './tasks/TaskRowItem.js'

/**
 * 「今天」页 —— 手机上 90% 的打开只想回答「我现在该干什么」
 * （`docs/视图与交互设计.md` §1.2）。
 *
 * 自上而下的顺序就是实际阅读顺序（§二）：
 *   ① 日期 + 休/班 + 数据新鲜度（一行小字）
 *   ② 同步状态与同步按钮（用户决定 C7：按钮就在状态那行旁边）
 *   ③ 全天时间轴（默认滚到当前时刻）
 *   ④ 「接下来」：未来 7 天的考试，考前一周就提示
 *   ⑤ 今天的待办（有 DDL 的按时间排，无 DDL 的折在最后）
 *
 * ⚠️ **加载失败不显示空白**（§二 刻意决定三）：有缓存就显示缓存 + 一行「更新失败」；
 * 没缓存就显示明确错误 + 重试按钮。**绝不把失败渲染成「暂无数据」**。
 *
 * ⚠️ **一处如实说明**：设计里日期那行还要显示「第 N 教学周」。
 * 教学周需要**学期起始日**，它只能从教务抓取拿到（课表页内嵌的 `var semesters`，
 * 由 A 线解析）。P1 期间没有这个数据源，所以这里**不显示教学周**，
 * 而不是显示一个推算出来的假周次 —— 推算学期起始日正是旧项目
 * `compute_semester_start()` 的事故源头（见 `docs/架构复核.md`）。
 * 接上 A 线的解析结果后补上。
 */
export function TodayScreen({ onOpenSettings }: { onOpenSettings: () => void }) {
  const theme = useTheme()
  const session = useSession()
  const hourHeight = HOUR_HEIGHT_OPTIONS.standard

  const today = session.today
  const tomorrow = useMemo(() => addDays(today, 1), [today])
  /** 时间轴显示 [今天 00:00, 明天 00:00)，半开区间与数据库查询口径一致 */
  const events = useEvents(today, tomorrow)
  const tasks = useTasks()
  const sync = useSyncStatus()
  /** 日历标识（放假 / 调休）—— 取今天所在年份那一年 */
  const markers = useMarkers(parseBusinessDate(today).year)

  const markersByDate = useMemo(() => groupMarkersByDate(markers.data ?? []), [markers.data])
  const todayMarkers = markersByDate.get(today)
  const badge = dayBadge(todayMarkers)

  const [selected, setSelected] = useState<EventOccurrence | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [completedNow, setCompletedNow] = useState<ReadonlySet<string>>(new Set())

  const dayRange = useMemo(() => businessDayRange(today), [today])
  const todayOccurrences = events.data ?? []

  const { scheduledTasks, undatedTasks } = useMemo(() => {
    const open = tasks.data?.open ?? []
    const scheduled = open
      .filter((t) => t.deadline !== null && businessDateOf(new Date(t.deadline)) === today)
      .sort((a, b) => (a.deadline ?? '').localeCompare(b.deadline ?? ''))
    const undated = open.filter((t) => t.deadline === null)
    return { scheduledTasks: scheduled, undatedTasks: undated }
  }, [tasks.data, today])

  /** 「接下来」：未来 7 天的考试（今天之后），考前一周就开始提示 */
  const upcomingExams = useMemo(() => {
    const from = dayRange.end.getTime()
    const to = from + 7 * 86_400_000
    return todayOccurrences
      .filter((o) => {
        const at = Date.parse(o.startAt)
        return o.type === 'exam' && at >= from && at < to
      })
      .sort((a, b) => a.startAt.localeCompare(b.startAt))
  }, [todayOccurrences, dayRange.end])

  const handleSync = async (): Promise<void> => {
    setSyncing(true)
    setNotice(null)
    try {
      await mutations.triggerSync()
      /*
       * 一次同步写的是**两样东西**（教务的日程 + eLearning 的待办），
       * 所以刷的时候两样都要刷 —— 少刷一样就会「同步成功了但列表里没有」
       * （web 上踩过这个坑，见 docs/PROGRESS.md）。
       */
      await waitForSyncToFinish()
      await sync.refresh()
      await events.refresh()
      await tasks.refresh()
    } catch (cause) {
      setNotice(`同步失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setSyncing(false)
    }
  }

  /**
   * 勾选完成。
   *
   * ⚠️ **用户决定 C1**：勾选后条目**不立即消失**，等下次切回这个页面才消失。
   * 所以这里是「立即写服务端 + 本地记一个 justCompleted 集合」，
   * **过滤动作推迟到页面重新进入时**（`AppShell` 切标签时重置这个集合）。
   * 实现要点：完成状态必须**立即**落服务端，否则「不消失」会变成「永不消失」。
   */
  const completeTask = async (task: TaskRow): Promise<void> => {
    setCompletedNow((prev) => new Set(prev).add(task.id))
    try {
      await mutations.updateTask(task.id, { status: 'done', clientUpdatedAt: task.updatedAt })
    } catch (cause) {
      // 规则 6：乐观更新失败要**可见** —— 把勾去掉并说明原因
      setCompletedNow((prev) => {
        const next = new Set(prev)
        next.delete(task.id)
        return next
      })
      setNotice(`标记完成失败：${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
    await tasks.refresh()
  }

  const markImportant = async (task: TaskRow): Promise<void> => {
    try {
      await mutations.updateTask(task.id, {
        isImportant: !task.isImportant,
        clientUpdatedAt: task.updatedAt,
      })
      await tasks.refresh()
    } catch (cause) {
      setNotice(`改重要性失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  const isLoading = events.loading && events.data === null
  const hasNoData = !isLoading && events.data === null

  return (
    <View style={{ flex: 1 }}>
      {/* ① 日期 + 休/班 + 新鲜度 */}
      <View style={{ paddingHorizontal: theme.space.lg, paddingTop: theme.space.sm, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: theme.space.sm }}>
          <AppText variant="heading" weight="semibold">
            {fullDayLabel(today)}
          </AppText>
          {/* 放假 / 调休：与日历格子走**同一个口径**（dayBadge），不各写一套说法 */}
          {badge !== null && (
            <AppText
              variant="caption"
              color={badge === '休' ? theme.colors.holidayText : theme.colors.adjustedWorkdayText}
            >
              · {badge}
            </AppText>
          )}
        </View>
        <AppText variant="caption" muted>
          {session.fixtures ? '示例数据' : '实时数据'}
          {events.source === 'cache' && events.cachedAt !== null
            ? ` · 缓存于 ${humanizeSince(events.cachedAt, session.now)}`
            : ''}
          {describeMarkers(todayMarkers) === null
            ? ''
            : ` · ${describeMarkers(todayMarkers) ?? ''}`}
        </AppText>
      </View>

      {/* ② 同步状态 + 同步按钮（用户决定 C7：按钮就在这一行旁边） */}
      <SyncBar
        status={sync.data}
        statusError={sync.loadError ?? sync.refreshError}
        now={session.now}
        syncing={syncing}
        onSync={() => {
          void handleSync()
        }}
        onPressDetail={onOpenSettings}
      />

      {/* 提示区：所有「不顺利」都在这里显式暴露，没有一个走「空数据」 */}
      <View style={{ paddingHorizontal: theme.space.lg, gap: theme.space.xs }}>
        {notice !== null && <Banner tone="danger">{notice}</Banner>}
        {events.refreshError !== null && (
          <Banner tone="warning">更新失败，以下可能不是最新：{events.refreshError}</Banner>
        )}
        {events.cacheNotice !== null && <Banner tone="info">{events.cacheNotice}</Banner>}
        {sync.data?.lastRun?.status === 'partial' && (
          <Banner tone="warning" onPress={onOpenSettings}>
            上次同步有 {sync.data.failures.length} 条失败，点这里看原始内容
          </Banner>
        )}
      </View>

      {/* ③ 时间轴 */}
      {isLoading && (
        <View style={{ padding: theme.space.xl }}>
          <AppText variant="body" muted>
            正在读取今天的安排…
          </AppText>
        </View>
      )}

      {hasNoData && (
        <View style={{ padding: theme.space.lg, gap: theme.space.md }}>
          <Banner tone="danger">没能读取今天的安排：{events.loadError ?? '未知原因'}</Banner>
          <Tap onPress={() => void events.refresh()}>
            <Card style={{ alignItems: 'center' }}>
              <AppText variant="body" color={theme.colors.accent} weight="medium">
                重试
              </AppText>
            </Card>
          </Tap>
        </View>
      )}

      {!isLoading && !hasNoData && (
        <View style={{ flex: 1, paddingTop: theme.space.sm }}>
          <Timeline
            occurrences={todayOccurrences}
            dayStartUtc={dayRange.start}
            hourHeight={hourHeight}
            now={today === session.today ? session.now : null}
            onPressOccurrence={setSelected}
          />
        </View>
      )}

      {/* ④⑤ 折在下方，「现在该干什么」不被它们抢注意力 */}
      <ScrollView
        style={{ maxHeight: 200 }}
        contentContainerStyle={{
          paddingHorizontal: theme.space.lg,
          paddingBottom: theme.space.lg,
          gap: theme.space.md,
        }}
      >
        {upcomingExams.length > 0 && (
          <Card>
            <AppText variant="title" weight="semibold" style={{ marginBottom: theme.space.sm }}>
              接下来
            </AppText>
            {upcomingExams.map((exam, index) => (
              <View key={exam.id}>
                {index > 0 && <Divider style={{ marginVertical: theme.space.sm }} />}
                <Tap
                  onPress={() => setSelected(exam)}
                  accessibilityLabel={occurrenceAccessibilityLabel(exam)}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <AppText variant="body" numberOfLines={1}>
                        {exam.title}
                      </AppText>
                      <AppText variant="caption" muted numeric>
                        {businessDateOf(new Date(exam.startAt))} · {clockOf(new Date(exam.startAt))}
                      </AppText>
                    </View>
                    {exam.isImportant && (
                      <AppText variant="caption" color={theme.colors.typeExam}>
                        ★
                      </AppText>
                    )}
                  </View>
                </Tap>
              </View>
            ))}
          </Card>
        )}

        <Card>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              marginBottom: theme.space.xs,
            }}
          >
            <AppText variant="title" weight="semibold">
              今天要做
            </AppText>
            <AppText variant="caption" muted numeric>
              {scheduledTasks.length + undatedTasks.length} 条
            </AppText>
          </View>

          {tasks.data === null && tasks.loadError !== null && (
            <Banner tone="danger">待办读取失败：{tasks.loadError}</Banner>
          )}

          {tasks.data !== null && scheduledTasks.length === 0 && undatedTasks.length === 0 && (
            <EmptyState title="今天没有待办" hint="待办页可以随时加一条" />
          )}

          {scheduledTasks.map((task) => (
            <TaskRowItem
              key={task.id}
              task={task}
              today={today}
              justCompleted={completedNow.has(task.id)}
              onToggleDone={(t) => void completeTask(t)}
              onToggleImportant={(t) => void markImportant(t)}
            />
          ))}

          {undatedTasks.length > 0 && (
            <>
              <Divider style={{ marginVertical: theme.space.sm }} />
              <AppText variant="micro" muted style={{ marginBottom: theme.space.xs }}>
                随时可做
              </AppText>
              {undatedTasks.map((task) => (
                <TaskRowItem
                  key={task.id}
                  task={task}
                  today={today}
                  justCompleted={completedNow.has(task.id)}
                  onToggleDone={(t) => void completeTask(t)}
                  onToggleImportant={(t) => void markImportant(t)}
                />
              ))}
            </>
          )}
        </Card>
      </ScrollView>

      <EventSheet occurrence={selected} onClose={() => setSelected(null)} />
    </View>
  )
}
