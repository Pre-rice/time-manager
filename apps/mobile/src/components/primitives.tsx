import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native'
import type { ReactNode } from 'react'
import { useTheme } from '../theme/useTheme.js'

/**
 * 基础件。
 *
 * 为什么要有这一层：`docs/视图与交互设计.md` §3.4 定的排版规则
 * （字号只四档、间距只用 4 的倍数、字重只用 400/500/600）如果靠每个组件
 * 自己 `StyleSheet.create` 写，几个月后必然出现「这里 13、那里 14」的漂移。
 * 所有文字都走 `<AppText variant=…>`，规则就只有一处。
 */

export type TextVariant =
  | 'heading' // 页面标题 22
  | 'title' // 小标题 17
  | 'body' // 正文 15
  | 'caption' // 次要 13
  | 'micro' // 极小 11（时间刻度）

export interface AppTextProps {
  variant?: TextVariant
  /** 字重。默认 `regular`；标题类用 `semibold` */
  weight?: 'regular' | 'medium' | 'semibold'
  /** 次要文字色 */
  muted?: boolean
  /**
   * 用哪个语义色（如类型色、危险色）。给了就覆盖 `muted`。
   *
   * ⚠️ 显式写 `| undefined`：项目开了 `exactOptionalPropertyTypes`，
   * 不写的话「把可能为 undefined 的变量传进来」会编译失败，
   * 于是各处只能写 `color={x ?? default}` 这种噪音。
   */
  color?: string | undefined
  /** 等宽数字 —— 时间、计数用它，宽度一致才不会跳（§3.4） */
  numeric?: boolean
  children: ReactNode
  style?: StyleProp<TextStyle>
  numberOfLines?: number
}

export function AppText({
  variant = 'body',
  weight = 'regular',
  muted = false,
  color,
  numeric = false,
  children,
  style,
  numberOfLines,
}: AppTextProps) {
  const theme = useTheme()

  const fontSize =
    variant === 'heading'
      ? theme.font.heading
      : variant === 'title'
        ? theme.font.title
        : variant === 'caption'
          ? theme.font.caption
          : variant === 'micro'
            ? theme.font.micro
            : theme.font.body

  return (
    <Text
      numberOfLines={numberOfLines}
      style={[
        {
          fontSize,
          fontWeight:
            weight === 'semibold'
              ? theme.weight.semibold
              : weight === 'medium'
                ? theme.weight.medium
                : theme.weight.regular,
          color: color ?? (muted ? theme.colors.textMuted : theme.colors.text),
          // 等宽数字：时间、计数用它，宽度一致才不会跳（§3.4）
          ...(numeric ? { fontVariant: ['tabular-nums' as const] } : {}),
        },
        style,
      ]}
    >
      {children}
    </Text>
  )
}

/** 卡片：比页面底色亮一层，不用阴影（移动端阴影又慢又脏，§3.2） */
export function Card({
  children,
  style,
  padded = true,
}: {
  children: ReactNode
  style?: StyleProp<ViewStyle>
  padded?: boolean
}) {
  const theme = useTheme()
  return (
    <View
      style={[
        {
          backgroundColor: theme.colors.surface,
          borderRadius: theme.radius.card,
          padding: padded ? theme.space.lg : 0,
        },
        style,
      ]}
    >
      {children}
    </View>
  )
}

/** 一条发丝分隔线 */
export function Divider({ style }: { style?: StyleProp<ViewStyle> }) {
  const theme = useTheme()
  return (
    <View
      style={[
        { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.hairline },
        style,
      ]}
    />
  )
}

/**
 * 可点区域。
 *
 * `hitSlop` 统一给 8 —— 移动端手指比鼠标粗，
 * 而时间轴上的小块本身只有十几像素高。
 */
export function Tap({
  children,
  onPress,
  onLongPress,
  style,
  disabled = false,
  accessibilityLabel,
}: {
  children: ReactNode
  onPress?: (() => void) | undefined
  /** 长按。用于「不进表单就能改」的低频操作（如待办的重要性标记） */
  onLongPress?: (() => void) | undefined
  style?: StyleProp<ViewStyle>
  disabled?: boolean
  accessibilityLabel?: string | undefined
}) {
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={disabled || (onPress === undefined && onLongPress === undefined)}
      accessibilityRole="button"
      {...(accessibilityLabel === undefined ? {} : { accessibilityLabel })}
      hitSlop={8}
      style={({ pressed }) => [style, { opacity: pressed ? 0.6 : 1 }]}
    >
      {children}
    </Pressable>
  )
}

/**
 * 状态条 —— 放在页面顶部的一行小字。
 *
 * 「数据是什么时候的」「上次同步成功了吗」「失败原因是什么」这三个问题
 * （`docs/数据一致性与任务可靠性设计.md` §3.4）在移动端就由它回答。
 * **失败绝不允许被渲染成「暂无数据」**，所以它有一个显式的 `tone`。
 */
export function Banner({
  tone,
  children,
  onPress,
}: {
  tone: 'info' | 'warning' | 'danger' | 'success'
  children: ReactNode
  onPress?: () => void
}) {
  const theme = useTheme()
  const palette = {
    info: { bg: theme.colors.accentSoft, fg: theme.colors.accent },
    warning: { bg: theme.colors.warningSoft, fg: theme.colors.warning },
    danger: { bg: theme.colors.dangerSoft, fg: theme.colors.danger },
    success: { bg: theme.colors.successSoft, fg: theme.colors.success },
  }[tone]

  return (
    <Tap onPress={onPress}>
      <View
        style={{
          backgroundColor: palette.bg,
          borderRadius: theme.radius.block,
          paddingHorizontal: theme.space.md,
          paddingVertical: theme.space.sm,
        }}
      >
        <AppText variant="caption" color={palette.fg}>
          {children}
        </AppText>
      </View>
    </Tap>
  )
}

/** 空状态。**只在确实「没有任何数据」时用** —— 失败不许走这里 */
export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  const theme = useTheme()
  return (
    <View style={{ paddingVertical: theme.space.xxl, alignItems: 'center', gap: theme.space.xs }}>
      <AppText variant="body" muted>
        {title}
      </AppText>
      {hint !== undefined && (
        <AppText variant="caption" muted style={{ textAlign: 'center' }}>
          {hint}
        </AppText>
      )}
    </View>
  )
}

/** 小圆点（自定义特殊日期用，与官方节假日的整格底色长得不一样，§3.5） */
export function Dot({ color }: { color: string }) {
  return <View style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: color }} />
}
