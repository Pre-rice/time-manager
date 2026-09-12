import { useMemo, useState } from 'react'
import { ScrollView, View } from 'react-native'
import type { EventOccurrence, EventType } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Banner, Card, Tap } from '../components/primitives.js'
import { MonthView, MonthHeader, datesOfMonth } from '../components/MonthView.js'
import { WeekStrip } from '../components/WeekStrip.js'
import { Timeline } from '../components/Timeline.js'
import { useEvents, useMarkers } from '../data/hooks.js'
import { useSession } from '../data/session.js'
import { HOUR_HEIGHT_OPTIONS } from '../theme/tokens.js'
import {
  addDays,
  businessDateOf,
  businessDayRange,
  fullDayLabel,
  parseBusinessDate,
  startOfMonth,
} from '../data/time.js'
import { groupMarkersByDate } from '../data/markers.js'
import { EventSheet } from './EventSheet.js'

/**
 * 日历页。
 *
 * **手机布局**（用户决定 A3 之后）：**月视图 + 一周条 + 单日时间轴**三段叠起来。
 *
 * 月视图的行为由用户明确指定：
 *   **不做日程名，只用颜色标示当天有哪些日程类型；有重要日程则加星标。**
 * 见 `MonthView` 的实现说明。
 *
 * ⚠️ 三段共用**一次**区间查询：`useEvents(该月 1 号, 该月最后一天 + 1)`。
 * 不为每个视图各查一次 —— 那会让「月视图上的点和下面时间轴上的块不一致」
 * 成为可能（两次请求之间数据变了）。
 */
export function CalendarScreen() {
  const theme = useTheme()
  const session = useSession()
  const hourHeight = HOUR_HEIGHT_OPTIONS.standard

  const [selectedDate, setSelectedDate] = useState(session.today)
  const [visibleMonth, setVisibleMonth] = useState(() => startOfMonth(session.today))

  const monthDate = parseBusinessDate(visibleMonth)
  const firstOfMonth = visibleMonth
  /** 月视图可能显示前后月的边角格，所以查询范围向外扩一周 */
  const rangeFrom = useMemo(() => addDays(firstOfMonth, -7), [firstOfMonth])
  const rangeTo = useMemo(() => {
    const days = datesOfMonth(monthDate.year, monthDate.month)
    const last = days[days.length - 1] ?? firstOfMonth
    return addDays(last, 8)
  }, [firstOfMonth, monthDate.year, monthDate.month])

  const events = useEvents(rangeFrom, rangeTo)
  const markers = useMarkers(monthDate.year)
  const markersByDate = useMemo(() => groupMarkersByDate(markers.data ?? []), [markers.data])

  /**
   * 按业务日期把日程分桶。
   *
   * 归到哪一天用**日程的开始时刻**落在哪个业务日，而不是「与哪一天有重叠」——
   * 一个 23:00 到次日 01:00 的日程只在**开始那天**的格子里出现。
   * 理由是月视图的格子只有那么大，跨日日程画进两天会让人以为有两条。
   */
  const byDate = useMemo(() => {
    const map = new Map<string, EventOccurrence[]>()
    for (const occurrence of events.data ?? []) {
      const date = businessDateOf(new Date(occurrence.startAt))
      const list = map.get(date)
      if (list === undefined) {
        map.set(date, [occurrence])
      } else {
        list.push(occurrence)
      }
    }
    return map
  }, [events.data])

  const dayTypes = (date: string): EventType[] => {
    const list = byDate.get(date) ?? []
    const seen = new Set<EventType>()
    for (const o of list) seen.add(o.type)
    return [...seen]
  }
  const dayHasImportant = (date: string): boolean =>
    (byDate.get(date) ?? []).some((o) => o.isImportant)

  const selectedRange = useMemo(() => businessDayRange(selectedDate), [selectedDate])
  const selectedOccurrences = byDate.get(selectedDate) ?? []

  const [selected, setSelected] = useState<EventOccurrence | null>(null)

  const shiftMonth = (delta: number): void => {
    const next = new Date(Date.UTC(monthDate.year, monthDate.month - 1 + delta, 1))
    setVisibleMonth(
      `${String(next.getUTCFullYear()).padStart(4, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`,
    )
  }

  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ paddingBottom: theme.space.lg }}>
        <MonthHeader
          year={monthDate.year}
          month={monthDate.month}
          onPrev={() => shiftMonth(-1)}
          onNext={() => shiftMonth(1)}
        />

        {/* 加载/失败提示：月视图本身不显示「数据」以外的信息，所以提示放这里 */}
        <View style={{ paddingHorizontal: theme.space.lg, gap: theme.space.xs }}>
          {events.loadError !== null && (
            <Banner tone="danger">日程读取失败：{events.loadError}</Banner>
          )}
          {events.refreshError !== null && (
            <Banner tone="warning">
              更新失败，月视图可能不是最新：{events.refreshError}
            </Banner>
          )}
        </View>

        <MonthView
          year={monthDate.year}
          month={monthDate.month}
          dayTypes={dayTypes}
          dayHasImportant={dayHasImportant}
          markersByDate={markersByDate}
          selectedDate={selectedDate}
          today={session.today}
          onSelectDate={setSelectedDate}
        />

        <View style={{ height: theme.space.sm }} />

        <WeekStrip
          anchorDate={selectedDate}
          selectedDate={selectedDate}
          today={session.today}
          dayTypes={dayTypes}
          dayHasImportant={dayHasImportant}
          onSelectDate={setSelectedDate}
        />

        <View
          style={{
            paddingHorizontal: theme.space.lg,
            paddingVertical: theme.space.sm,
            flexDirection: 'row',
            alignItems: 'baseline',
            justifyContent: 'space-between',
          }}
        >
          <AppText variant="title" weight="semibold">
            {fullDayLabel(selectedDate)}
          </AppText>
          <AppText variant="caption" muted numeric>
            {selectedOccurrences.length} 条
          </AppText>
        </View>

        {/* 单日时间轴 —— 与「今天」页共用同一个组件，行为完全一致 */}
        <View style={{ height: 420 }}>
          {selectedOccurrences.length === 0 && !events.loading ? (
            <Card style={{ margin: theme.space.lg, alignItems: 'center' }}>
              <AppText variant="body" muted>
                这一天没有安排
              </AppText>
              <AppText variant="caption" muted style={{ marginTop: theme.space.xs }}>
                点某天的格子可以在时间轴上看那一天
              </AppText>
            </Card>
          ) : (
            <Timeline
              occurrences={selectedOccurrences}
              dayStartUtc={selectedRange.start}
              hourHeight={hourHeight}
              now={selectedDate === session.today ? session.now : null}
              onPressOccurrence={setSelected}
            />
          )}
        </View>

        <Tap onPress={() => setSelectedDate(session.today)} style={{ alignSelf: 'center' }}>
          <View
            style={{
              marginTop: theme.space.sm,
              paddingHorizontal: theme.space.lg,
              paddingVertical: theme.space.xs,
              borderRadius: theme.radius.pill,
              borderWidth: 1,
              borderColor: theme.colors.accent,
            }}
          >
            <AppText variant="caption" color={theme.colors.accent} weight="medium">
              回到今天
            </AppText>
          </View>
        </Tap>
      </ScrollView>

      <EventSheet occurrence={selected} onClose={() => setSelected(null)} />
    </View>
  )
}
