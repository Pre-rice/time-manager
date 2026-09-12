import { StyleSheet, View } from 'react-native'
import type { CalendarMarker, EventType } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Dot, Tap } from './primitives.js'
import { typeColor } from '../theme/tokens.js'
import {
  WEEKDAY_HEADS,
  dayOfWeek,
  daysInMonth,
  firstDayOfWeekOfMonth,
} from '../data/time.js'

/**
 * 月视图 —— **手机也做**（用户决定 A3）。
 *
 * 用户的决定原文：**做月视图，但不显示日程名，只用颜色标示当天有哪些日程类型；
 * 有重要日程则加星标。**
 *
 * 所以这个组件的输出被三类信息占满（都极简）：
 *   - 日期数字
 *   - 一排**小色点**（每天出现过的类型，最多四个）
 *   - 有重要日程时，日号右上角一个小**星标**
 *   外加放假/调休的**整格底色 + 一个字**（§3.5：不是角落里放个红字）
 *
 * 刻意**不做**的事（否则这个决定会被架空）：
 *   - 不显示日程名、不显示条数、不显示时间
 *   - 不做「点某天展开当天的日程列表」以外的任何交互
 */

/** 一天最多画几个色点。超过 4 个（=四种类型全有）就没有更多信息可加了 */
const MAX_TYPE_DOTS = 4

export interface MonthViewProps {
  /** 当前显示的月份（`YYYY-MM`） */
  year: number
  month: number
  /** 业务日期字符串 `YYYY-MM-DD` → 当天的类型列表与是否有重要日程 */
  dayTypes: (date: string) => EventType[]
  dayHasImportant: (date: string) => boolean
  /** 业务日期 → 该日的日历标识（放假 / 调休 / 自定义） */
  markersByDate: Map<string, CalendarMarker[]>
  selectedDate: string
  today: string
  onSelectDate: (date: string) => void
}

function dateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function MonthView({
  year,
  month,
  dayTypes,
  dayHasImportant,
  markersByDate,
  selectedDate,
  today,
  onSelectDate,
}: MonthViewProps) {
  const theme = useTheme()

  const leading = firstDayOfWeekOfMonth(year, month)
  const total = daysInMonth(year, month)
  const cellCount = Math.ceil((leading + total) / 7) * 7

  const cells: (number | null)[] = Array.from({ length: cellCount }, (_, i) => {
    const day = i - leading + 1
    return day >= 1 && day <= total ? day : null
  })

  return (
    <View style={{ paddingHorizontal: theme.space.md }}>
      {/* 星期表头 */}
      <View style={{ flexDirection: 'row', marginBottom: theme.space.xs }}>
        {WEEKDAY_HEADS.map((head) => (
          <View key={head} style={{ flex: 1, alignItems: 'center' }}>
            <AppText variant="micro" muted>
              {head}
            </AppText>
          </View>
        ))}
      </View>

      {/* 日期格 */}
      {Array.from({ length: cellCount / 7 }, (_, weekIndex) => (
        <View key={weekIndex} style={{ flexDirection: 'row' }}>
          {cells.slice(weekIndex * 7, weekIndex * 7 + 7).map((day, dayIndex) => {
            if (day === null) {
              return <View key={`blank-${dayIndex}`} style={styles.cell} />
            }

            const key = dateKey(year, month, day)
            const types = dayTypes(key)
            const important = dayHasImportant(key)
            const markers = markersByDate.get(key) ?? []
            const holiday = markers.find((m) => m.kind === 'holiday')
            const adjusted = markers.find((m) => m.kind === 'adjusted_workday')
            const custom = markers.find((m) => m.kind === 'custom')
            const isSelected = key === selectedDate
            const isToday = key === today

            /**
             * 整格底色：放假用极浅**暖**底、调休上班用极浅**冷**底（§3.5）。
             * 用冷暖对撞而不是红绿 —— 色弱与暗色模式都能读。
             */
            const cellBg = holiday
              ? theme.colors.holidayBg
              : adjusted
                ? theme.colors.adjustedWorkdayBg
                : undefined

            const dayTextColor = holiday
              ? theme.colors.holidayText
              : adjusted
                ? theme.colors.adjustedWorkdayText
                : theme.colors.text

            return (
              <Tap
                key={key}
                onPress={() => onSelectDate(key)}
                accessibilityLabel={[
                  `${month} 月 ${day} 日`,
                  holiday ? `放假：${holiday.label}` : '',
                  adjusted ? `调休上班：${adjusted.label}` : '',
                  custom ? custom.label : '',
                  important ? '有重要日程' : '',
                ]
                  .filter((s) => s.length > 0)
                  .join('，')}
                style={styles.cell}
              >
                <View
                  style={{
                    flex: 1,
                    margin: 1,
                    borderRadius: theme.radius.block,
                    backgroundColor: isSelected ? theme.colors.accentSoft : cellBg,
                    borderWidth: isToday && !isSelected ? 1 : 0,
                    borderColor: theme.colors.accent,
                    paddingTop: 3,
                    paddingBottom: 2,
                    alignItems: 'center',
                    gap: 3,
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                    <AppText
                      variant="caption"
                      numeric
                      weight={isToday ? 'semibold' : 'regular'}
                      color={
                        isToday && !holiday && !adjusted ? theme.colors.accent : dayTextColor
                      }
                    >
                      {day}
                    </AppText>
                    {/* 有重要日程 → 星标（用户决定 A3） */}
                    {important && (
                      <AppText variant="micro" color={theme.colors.typeExam} style={{ marginLeft: 1 }}>
                        ★
                      </AppText>
                    )}
                  </View>

                  {/* 放假 / 调休的「一个字」 */}
                  {(holiday !== undefined || adjusted !== undefined) && (
                    <AppText
                      variant="micro"
                      color={holiday ? theme.colors.holidayText : theme.colors.adjustedWorkdayText}
                    >
                      {holiday ? '休' : '班'}
                    </AppText>
                  )}

                  {/* 类型色点 —— **只用颜色**标示当天有哪些类型（B1：不做形状区分） */}
                  <View style={{ flexDirection: 'row', gap: 2, minHeight: 5 }}>
                    {types.slice(0, MAX_TYPE_DOTS).map((type) => (
                      <Dot key={type} color={typeColor(type, theme.colors)} />
                    ))}
                  </View>

                  {/* 自定义特殊日期：一个小圆点，**不与官方节假日长得一样**（§3.5） */}
                  {custom !== undefined && <Dot color={theme.colors.textMuted} />}
                </View>
              </Tap>
            )
          })}
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  cell: {
    flex: 1,
    aspectRatio: 1,
  },
})

/** 月视图上方那行「2026 年 3 月」 */
export function MonthHeader({
  year,
  month,
  onPrev,
  onNext,
}: {
  year: number
  month: number
  onPrev: () => void
  onNext: () => void
}) {
  const theme = useTheme()
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: theme.space.lg,
        paddingVertical: theme.space.sm,
      }}
    >
      <Tap onPress={onPrev} accessibilityLabel="上个月">
        <AppText variant="title" color={theme.colors.accent}>
          ‹
        </AppText>
      </Tap>
      <AppText variant="title" weight="semibold" numeric>
        {year} 年 {month} 月
      </AppText>
      <Tap onPress={onNext} accessibilityLabel="下个月">
        <AppText variant="title" color={theme.colors.accent}>
          ›
        </AppText>
      </Tap>
    </View>
  )
}

/** 导出一个便于测试的纯函数版本（月视图的格子生成） */
export function monthCells(year: number, month: number): (number | null)[] {
  const leading = firstDayOfWeekOfMonth(year, month)
  const total = daysInMonth(year, month)
  const cellCount = Math.ceil((leading + total) / 7) * 7
  return Array.from({ length: cellCount }, (_, i) => {
    const day = i - leading + 1
    return day >= 1 && day <= total ? day : null
  })
}

/** 某月里所有业务日期（供月视图预取一周/一月的数据） */
export function datesOfMonth(year: number, month: number): string[] {
  const total = daysInMonth(year, month)
  return Array.from({ length: total }, (_, i) => dateKey(year, month, i + 1))
}

/** 月视图里「这一格是这一周的周几」—— 备用，供将来做周条 */
export function weekdayOf(year: number, month: number, day: number): number {
  return dayOfWeek(dateKey(year, month, day))
}
