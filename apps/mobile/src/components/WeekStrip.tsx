import { View } from 'react-native'
import type { EventType } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Dot, Tap } from './primitives.js'
import { typeColor } from '../theme/tokens.js'
import { WEEKDAY_HEADS, addDays, dayOfWeek, parseBusinessDate } from '../data/time.js'

/**
 * 一周条 —— 月视图与单日时间轴之间的过渡（`docs/视图与交互设计.md` §1.2）。
 *
 * 与月视图是同一套编码：**只用颜色**（B1），有重要日程加星标。
 * 但周条上显示日号，且**选中态用强调色底** —— 它比月视图承担了更多的「我在哪一天」。
 */
export interface WeekStripProps {
  /** 该周任意一天的日期（通常是选中日） */
  anchorDate: string
  selectedDate: string
  today: string
  /** 业务日期 → 当天的类型列表 */
  dayTypes: (date: string) => EventType[]
  dayHasImportant: (date: string) => boolean
  onSelectDate: (date: string) => void
}

export function WeekStrip({
  anchorDate,
  selectedDate,
  today,
  dayTypes,
  dayHasImportant,
  onSelectDate,
}: WeekStripProps) {
  const theme = useTheme()

  // 周条从**周日**起，与上面的月视图表头对齐（月视图表头是「日 一 二 …」）
  const anchorDow = dayOfWeek(anchorDate)
  const weekStart = addDays(anchorDate, -anchorDow)
  const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i))

  return (
    <View
      style={{
        flexDirection: 'row',
        paddingHorizontal: theme.space.sm,
        paddingVertical: theme.space.xs,
      }}
    >
      {days.map((date, index) => {
        const types = dayTypes(date)
        const important = dayHasImportant(date)
        const isSelected = date === selectedDate
        const isToday = date === today
        const d = parseBusinessDate(date)

        return (
          <Tap
            key={date}
            onPress={() => onSelectDate(date)}
            accessibilityLabel={`${d.month} 月 ${d.day} 日 周${WEEKDAY_HEADS[index] ?? ''}${
              important ? '，有重要日程' : ''
            }`}
            style={{ flex: 1 }}
          >
            <View
              style={{
                alignItems: 'center',
                paddingVertical: theme.space.xs,
                borderRadius: theme.radius.block,
                backgroundColor: isSelected ? theme.colors.accentSoft : undefined,
                gap: 2,
              }}
            >
              <AppText variant="micro" muted>
                {WEEKDAY_HEADS[index]}
              </AppText>
              <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                <AppText
                  variant="body"
                  numeric
                  weight={isToday ? 'semibold' : 'regular'}
                  color={isToday ? theme.colors.accent : undefined}
                >
                  {d.day}
                </AppText>
                {important && (
                  <AppText variant="micro" color={theme.colors.typeExam} style={{ marginLeft: 1 }}>
                    ★
                  </AppText>
                )}
              </View>
              <View style={{ flexDirection: 'row', gap: 2, minHeight: 5 }}>
                {types.slice(0, 4).map((type) => (
                  <Dot key={type} color={typeColor(type, theme.colors)} />
                ))}
              </View>
            </View>
          </Tap>
        )
      })}
    </View>
  )
}
