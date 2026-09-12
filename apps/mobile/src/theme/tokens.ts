import type { EventType } from '@tm/shared/contracts'

/**
 * 视觉令牌 —— 依据 `docs/视图与交互设计.md` §三。
 *
 * 方向一句话：**「一张印刷干净的日程纸」** —— 冷白纸底、一个字重克制的中文黑体、
 * 发丝线画的时间刻度；全屏只有**一个**强调色，其余颜色一律用来编码信息。
 *
 * ⚠️ 这里的每个数值都不是随手定的，改动前先看 `docs/视图与交互设计.md` 对应小节。
 * 本文件是**唯一**放颜色与尺寸的地方，组件里不许出现裸色值（否则暗色模式必然漏改）。
 */

/** 间距只用 4 的倍数，实际只有这六个值（§3.4） */
export const SPACE = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const

/** 圆角。日程块用小圆角（像纸上贴的标签），卡片用中圆角 */
export const RADIUS = {
  block: 6,
  card: 10,
  pill: 999,
} as const

/**
 * 字号（§3.4）。手机正文 **15**，**绝不低于 14**。
 * 字重只用 400 / 500 / 600，不用 300 —— 中文细体在小字号下发虚、笔画会糊。
 */
export const FONT = {
  /** 时间轴刻度、极小元信息 */
  micro: 11,
  /** 次要信息（来源标记、父日程名） */
  caption: 13,
  /** 正文 —— 手机 15 */
  body: 15,
  /** 小标题 */
  title: 17,
  /** 页面大标题 */
  heading: 22,
  /** 数字单独一档：等宽数字，宽度一致才不会跳（§3.4） */
  numeric: 15,
} as const

export const WEIGHT = {
  regular: '400',
  medium: '500',
  semibold: '600',
} as const

/** 时间轴每小时高度（§3.4、B3：手机固定一档，但保留可调） */
export const HOUR_HEIGHT_OPTIONS = {
  compact: 44,
  standard: 56,
  loose: 72,
} as const
export type HourHeightKey = keyof typeof HOUR_HEIGHT_OPTIONS
export const DEFAULT_HOUR_HEIGHT: HourHeightKey = 'standard'

/** 时间轴的起始与结束小时：全天显示，只是默认滚到当前时刻（§二） */
export const TIMELINE_START_HOUR = 0
export const TIMELINE_END_HOUR = 24

/** 一条日程块低于这个高度时，改为「不加图标、改用左侧加粗色条」表达重要 */
export const IMPORTANT_STAR_MIN_HEIGHT = 34

/** 日程块的左边框宽度：普通 3，重要时加粗到 6 */
export const BLOCK_BAR_WIDTH = 3
export const BLOCK_BAR_WIDTH_IMPORTANT = 6

/**
 * 浅色 / 暗色两套配色。
 *
 * 结构完全对称 —— 新增一个语义色时**两边都要加**，
 * 这样「某个颜色忘了做暗色版」在类型上就是不可能的。
 */
export interface ThemeColors {
  /** 页面底色。冷调纸白，不是纯白 —— 纯白在手机上刺眼，且没法用「更亮」表达层级（§3.2） */
  background: string
  /** 卡片底色 */
  surface: string
  /** 比卡片再高一层的底（时间轴的整点行、选中态底） */
  surfaceAlt: string
  /** 发丝线（时间刻度、分隔线） */
  hairline: string

  /** 主要文字 */
  text: string
  /** 次要文字 */
  textMuted: string

  /**
   * 强调色，**全屏只有一个**（靛青蓝）。
   * 只出现在「现在时刻线」「主按钮」「选中态」—— 它有语义，不当装饰（§3.2）。
   */
  accent: string
  /** 强调色上的文字 */
  onAccent: string
  /** 强调色的浅底（选中态） */
  accentSoft: string

  /** 四种日程类型的颜色（§3.3，**只用颜色**区分，不做形状区分） */
  typeEvent: string
  typeClass: string
  typeExam: string
  typePreparation: string

  /**
   * 放假 / 调休：用**冷暖对撞**而不是红绿 ——
   * 色弱与暗色模式都能读（§3.5）。
   */
  holidayBg: string
  holidayText: string
  adjustedWorkdayBg: string
  adjustedWorkdayText: string

  /** 警告（数据可能不是最新、重叠提示）—— 用文字 + 这个色，不靠红绿单独承载语义 */
  warning: string
  warningSoft: string
  /** 失败（同步失败、提交失败）。**必须可见**，不许用「暂无数据」顶替 */
  danger: string
  dangerSoft: string
  /** 成功 */
  success: string
  successSoft: string

  /** 弹层遮罩 */
  scrim: string
}

/**
 * 浅色配色 —— 冷调纸白 `#F7F8FA` + 卡片白 `#FFFFFF`（§3.2 取舍二）。
 */
export const lightColors: ThemeColors = {
  background: '#F7F8FA',
  surface: '#FFFFFF',
  surfaceAlt: '#F1F3F7',
  hairline: '#E3E6EC',

  text: '#1B1F26',
  textMuted: '#6B7280',

  accent: '#3A5BA8',
  onAccent: '#FFFFFF',
  accentSoft: '#E8EDF9',

  typeEvent: '#5B6472', // 中性墨灰
  typeClass: '#2F7D6B', // 青绿
  typeExam: '#9E3B32', // 赭红
  typePreparation: '#7A5A94', // 藕紫

  holidayBg: '#FBF1E8', // 极浅暖底
  holidayText: '#8A5A2B',
  adjustedWorkdayBg: '#EAF0F7', // 极浅冷底
  adjustedWorkdayText: '#3F5D80',

  warning: '#96692A',
  warningSoft: '#FBF3E4',
  danger: '#A3392F',
  dangerSoft: '#FBECEA',
  success: '#2F7D6B',
  successSoft: '#E9F4F1',

  scrim: 'rgba(20, 24, 32, 0.45)',
}

/**
 * 暗色配色 —— 第一版就做（§3.6，B2）。
 *
 * 做法**不是简单反色**：背景 `#121417`（不用纯黑，纯黑在 OLED 上滚动有拖影）、
 * 卡片比背景略亮而非靠阴影、类型色保留色相但降饱和提亮度。
 */
export const darkColors: ThemeColors = {
  background: '#121417',
  surface: '#1A1D22',
  surfaceAlt: '#22262D',
  hairline: '#2C313A',

  text: '#E8EAEE',
  textMuted: '#98A0AD',

  accent: '#7E9BE0',
  onAccent: '#11141A',
  accentSoft: '#232B3D',

  // 类型色：色相不变，降饱和、提亮度
  typeEvent: '#9AA3B2',
  typeClass: '#5FB39C',
  typeExam: '#D97A6E',
  typePreparation: '#AE8FC9',

  holidayBg: '#2A2119',
  holidayText: '#D8A76A',
  adjustedWorkdayBg: '#1A2230',
  adjustedWorkdayText: '#8FAED6',

  warning: '#D3A75E',
  warningSoft: '#2A2419',
  danger: '#DB867B',
  dangerSoft: '#2C1E1D',
  success: '#5FB39C',
  successSoft: '#17251F',

  scrim: 'rgba(0, 0, 0, 0.6)',
}

export interface Theme {
  scheme: 'light' | 'dark'
  colors: ThemeColors
  space: typeof SPACE
  radius: typeof RADIUS
  font: typeof FONT
  weight: typeof WEIGHT
}

export const lightTheme: Theme = {
  scheme: 'light',
  colors: lightColors,
  space: SPACE,
  radius: RADIUS,
  font: FONT,
  weight: WEIGHT,
}

export const darkTheme: Theme = {
  scheme: 'dark',
  colors: darkColors,
  space: SPACE,
  radius: RADIUS,
  font: FONT,
  weight: WEIGHT,
}

/**
 * 日程类型 → 颜色。**这是类型与颜色的唯一映射处**。
 *
 * 用 `Record<EventType, string>` 而不是条件表达式：将来往
 * `EVENT_TYPES` 里加一个取值时，这里**编译报错**，不会静默落到某个兜底色。
 */
export function typeColor(type: EventType, colors: ThemeColors): string {
  const map: Record<EventType, string> = {
    event: colors.typeEvent,
    class: colors.typeClass,
    exam: colors.typeExam,
    preparation: colors.typePreparation,
  }
  return map[type]
}

/** 日程类型的中文名。仅用于**有信息量**的场合（无障碍标签、详情），不刷在块上（§3.3 只用颜色） */
export function typeLabel(type: EventType): string {
  const map: Record<EventType, string> = {
    event: '日程',
    class: '课程',
    exam: '考试',
    preparation: '准备',
  }
  return map[type]
}
