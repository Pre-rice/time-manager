import { useEffect, useMemo, useRef, useState } from 'react'
import { ScrollView, StyleSheet, View, type LayoutChangeEvent } from 'react-native'
import type { EventOccurrence } from '@tm/shared/contracts'
import { useTheme } from '../theme/useTheme.js'
import { AppText, Tap } from './primitives.js'
import { blockPalette, typeLabel } from './block-palette.js'
import { allDayOccurrences, layoutDay, MIN_BLOCK_HEIGHT } from './timeline-layout.js'
import {
  BLOCK_BAR_WIDTH,
  BLOCK_BAR_WIDTH_IMPORTANT,
  IMPORTANT_STAR_MIN_HEIGHT,
  TIMELINE_END_HOUR,
  TIMELINE_START_HOUR,
} from '../theme/tokens.js'
import { clockOf } from '../data/time.js'

/**
 * 日期时间轴 —— 全应用**唯一的记忆点**（`docs/视图与交互设计.md` §3.1）。
 *
 * 设计约束（都是用户拍过板或文档已定的）：
 *   - **一条连续贯穿的垂直时间轴**，早上到深夜不换页、不断开
 *   - 时间刻度用**发丝线**，不是色块
 *   - 每小时高度默认 56 px（一屏约看 11 小时）
 *   - 日程卡**不要大色块**；用**左侧一条窄色条**编码类型（B1：只用颜色区分）
 *   - 默认**滚到当前时刻**，但全天都在（你会想知道「下午还有什么」）
 *   - 全天日程**不进时间轴**，单独一行显示在上方（原因见 `timeline-layout.ts`）
 *
 * ⚠️ 列宽用 `onLayout` **实测**，不用百分比。
 * 理由：一列时 `width: '100%' - gap` 这种算法在 RN 里做不到
 * （RN 不支持 CSS `calc()`），而百分比宽度下的「多列留缝」没法表达。
 * 实测一次宽度后一切用像素，行为完全可预测。
 */

const HOURS = Array.from(
  { length: TIMELINE_END_HOUR - TIMELINE_START_HOUR + 1 },
  (_, i) => TIMELINE_START_HOUR + i,
)

/** 时间轴左侧刻度列宽 */
const GUTTER_WIDTH = 44
/** 同槽多列之间的缝隙 */
const COLUMN_GAP = 2

export interface TimelineProps {
  /** 该业务日的日程发生 */
  occurrences: readonly EventOccurrence[]
  /** 该业务日 `00:00` 对应的 UTC 时刻 */
  dayStartUtc: Date
  /** 每小时像素高度 */
  hourHeight: number
  /** 当前时刻（用于画「现在」线并默认滚过去）。`null` = 不画 */
  now: Date | null
  onPressOccurrence?: (occurrence: EventOccurrence) => void
}

export function Timeline({
  occurrences,
  dayStartUtc,
  hourHeight,
  now,
  onPressOccurrence,
}: TimelineProps) {
  const theme = useTheme()
  const scrollRef = useRef<ScrollView>(null)
  const [trackWidth, setTrackWidth] = useState(0)

  const blocks = useMemo(
    () => layoutDay(occurrences, dayStartUtc, hourHeight),
    [occurrences, dayStartUtc, hourHeight],
  )
  const allDay = useMemo(() => allDayOccurrences(occurrences), [occurrences])

  const totalHeight = (TIMELINE_END_HOUR - TIMELINE_START_HOUR) * hourHeight

  /** 当前时刻线的位置（相对时间轴顶部）；不在这一天则为 `null` */
  const nowTop = useMemo(() => {
    if (now === null) return null
    const offsetMinutes = (now.getTime() - dayStartUtc.getTime()) / 60_000
    const dayMinutes = (TIMELINE_END_HOUR - TIMELINE_START_HOUR) * 60
    if (offsetMinutes < 0 || offsetMinutes > dayMinutes) return null
    return (offsetMinutes / 60) * hourHeight
  }, [now, dayStartUtc, hourHeight])

  // 打开就滚到当前时刻（上方留一小时，能看到「刚才」）
  const scrolledRef = useRef(false)
  useEffect(() => {
    if (scrolledRef.current || nowTop === null) return
    scrolledRef.current = true
    const target = Math.max(nowTop - hourHeight, 0)
    // 等布局完成再滚，否则 scrollTo 会被忽略
    const timer = setTimeout(() => {
      scrollRef.current?.scrollTo({ y: target, animated: false })
    }, 0)
    return () => {
      clearTimeout(timer)
    }
  }, [nowTop, hourHeight])

  const onTrackLayout = (event: LayoutChangeEvent): void => {
    setTrackWidth(event.nativeEvent.layout.width)
  }

  return (
    <View style={{ flex: 1 }}>
      {allDay.length > 0 && (
        <View
          style={{
            paddingHorizontal: theme.space.lg,
            paddingBottom: theme.space.sm,
            gap: theme.space.xs,
          }}
        >
          {allDay.map((o) => {
            const palette = blockPalette(o, theme)
            return (
              <Tap
                key={o.id}
                onPress={() => onPressOccurrence?.(o)}
                accessibilityLabel={occurrenceAccessibilityLabel(o)}
              >
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: theme.space.sm,
                    backgroundColor: palette.surface,
                    borderRadius: theme.radius.block,
                    paddingVertical: theme.space.xs,
                    paddingHorizontal: theme.space.sm,
                    borderLeftWidth: o.isImportant
                      ? BLOCK_BAR_WIDTH_IMPORTANT
                      : BLOCK_BAR_WIDTH,
                    borderLeftColor: palette.bar,
                  }}
                >
                  <AppText variant="caption" weight="medium" muted>
                    全天
                  </AppText>
                  <AppText variant="caption" numberOfLines={1} style={{ flex: 1 }}>
                    {o.title}
                  </AppText>
                  {/* 全天块高度足够，所以重要标记一律用星标 */}
                  {o.isImportant && (
                    <AppText variant="caption" color={palette.bar}>
                      ★
                    </AppText>
                  )}
                </View>
              </Tap>
            )
          })}
        </View>
      )}

      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ height: totalHeight + theme.space.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={{ flexDirection: 'row' }}>
          {/* 左侧刻度 */}
          <View style={{ width: GUTTER_WIDTH }}>
            {HOURS.map((hour) => (
              <View key={hour} style={{ height: hourHeight }}>
                <AppText
                  variant="micro"
                  muted
                  numeric
                  style={{
                    // 让刻度文字**压在整点线上**（时间轴惯例），而不是行首
                    marginTop: -6,
                    paddingRight: theme.space.sm,
                    textAlign: 'right',
                  }}
                >
                  {hour === TIMELINE_END_HOUR ? '' : `${String(hour).padStart(2, '0')}:00`}
                </AppText>
              </View>
            ))}
          </View>

          {/* 轴体 */}
          <View style={{ flex: 1, height: totalHeight }} onLayout={onTrackLayout}>
            {HOURS.map((hour) => (
              <View
                key={hour}
                style={{
                  height: hourHeight,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.hairline,
                }}
              />
            ))}

            {trackWidth > 0 &&
              blocks.map((block) => {
                const palette = blockPalette(block.occurrence, theme)
                const showStar = block.height >= IMPORTANT_STAR_MIN_HEIGHT
                const start = new Date(block.occurrence.startAt)
                const end = new Date(start.getTime() + block.occurrence.durationMin * 60_000)
                const columnWidth = trackWidth / block.columns
                const left = block.column * columnWidth

                return (
                  <View
                    key={block.occurrence.id}
                    style={{
                      position: 'absolute',
                      top: block.top,
                      height: block.height,
                      left,
                      width: columnWidth,
                    }}
                  >
                    <Tap
                      onPress={() => onPressOccurrence?.(block.occurrence)}
                      accessibilityLabel={occurrenceAccessibilityLabel(block.occurrence)}
                      style={{ flex: 1 }}
                    >
                      <View
                        style={{
                          flex: 1,
                          flexDirection: 'row',
                          backgroundColor: palette.surface,
                          borderRadius: theme.radius.block,
                          overflow: 'hidden',
                          marginRight: COLUMN_GAP,
                        }}
                      >
                        {/*
                          类型 = **左侧色条的宽度与颜色**，不是整块大色块（§3.2 取舍一）。
                          「重要」在块太矮放不下星标时，改为**加粗这条色条** ——
                          这是用户尚未答复那一项我采用的默认，见最终报告。
                        */}
                        <View
                          style={{
                            width: block.occurrence.isImportant
                              ? BLOCK_BAR_WIDTH_IMPORTANT
                              : BLOCK_BAR_WIDTH,
                            backgroundColor: palette.bar,
                          }}
                        />
                        <View
                          style={{
                            flex: 1,
                            paddingHorizontal: theme.space.sm,
                            paddingVertical: 2,
                          }}
                        >
                          <View
                            style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
                          >
                            {block.occurrence.isImportant && showStar && (
                              <AppText variant="caption" color={palette.bar}>
                                ★
                              </AppText>
                            )}
                            <AppText
                              variant="caption"
                              weight="medium"
                              numberOfLines={1}
                              style={{ flexShrink: 1 }}
                            >
                              {block.occurrence.title}
                            </AppText>
                          </View>

                          {block.height >= MIN_BLOCK_HEIGHT + 14 && (
                            <AppText variant="micro" muted numeric numberOfLines={1}>
                              {clockOf(start)}–{clockOf(end)}
                              {block.occurrence.type === 'preparation' ? ' · 准备' : ''}
                            </AppText>
                          )}
                        </View>
                      </View>
                    </Tap>
                  </View>
                )
              })}

            {/* 「现在」时刻线 —— 强调色只出现在这里、主按钮、选中态（§3.2） */}
            {nowTop !== null && (
              <View
                pointerEvents="none"
                style={{
                  position: 'absolute',
                  top: nowTop,
                  left: 0,
                  right: 0,
                  flexDirection: 'row',
                  alignItems: 'center',
                }}
              >
                <View
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    backgroundColor: theme.colors.accent,
                    marginLeft: -4,
                  }}
                />
                <View
                  style={{ flex: 1, height: 1.5, backgroundColor: theme.colors.accent }}
                />
              </View>
            )}
          </View>
        </View>
      </ScrollView>
    </View>
  )
}

/**
 * 无障碍标签：把视觉上被省略的信息补全。
 *
 * 为什么必须有：本设计**只用颜色**编码类型（B1），
 * 色弱用户与读屏用户拿到的是一个没有任何类型信息的块。
 * 标签里补上「考试」「准备」这些词，是这个决定必须付的补偿。
 */
export function occurrenceAccessibilityLabel(occurrence: EventOccurrence): string {
  const start = new Date(occurrence.startAt)
  const end = new Date(start.getTime() + occurrence.durationMin * 60_000)
  const parts = [
    typeLabel(occurrence.type),
    occurrence.title,
    `${clockOf(start)} 到 ${clockOf(end)}`,
  ]
  if (occurrence.isAllDay) parts.push('全天')
  if (occurrence.isImportant) parts.push('重要')
  if (occurrence.userModified) parts.push('已手动修改')
  if (occurrence.source === 'fudan') parts.push('来自教务')
  return parts.join('，')
}
