/**
 * 设计令牌 —— 全项目**唯一**定义颜色、字号、间距的地方。
 *
 * 依据：`docs/视图与交互设计.md` §三「一张印刷干净的日程纸」。
 * 硬约束（不是风格偏好，改动前先回到文档确认）：
 *
 *   1. **只有一个强调色**（靛青蓝 `--c-accent`）。它只出现在
 *      「现在时刻线」「主按钮」「选中态」三处，有语义、不当装饰。
 *   2. **日程卡不用大色块**。四个类型各一块饱和色看着就花，还会盖住时间轴的秩序感。
 *   3. **只用颜色区分类型，不做形状区分**（用户已明确决定）。
 *   4. 间距只用 4 的倍数，实际只有 4/8/12/16/24/32。
 *   5. 字重只用 400/500/600 —— 中文细体在小字号下发虚、笔画会糊。
 *   6. **不引网络字体**（首屏、离线、包体积三重成本）。
 *   7. 数字用等宽数字，否则 9:00 / 10:00 / 11:00 的宽度不一致会跳。
 *
 * 令牌用 CSS 自定义属性表达（定义在 `styles/global.css`），本文件只导出
 * **非 CSS 能表达**的部分：类型名到颜色的映射、时间轴几何量。
 */

/** 四种日程类型 → CSS 变量名。**只有颜色，没有形状** */
export const TYPE_COLOR_VAR: Record<string, string> = {
  event: 'var(--c-type-event)',
  class: 'var(--c-type-class)',
  exam: 'var(--c-type-exam)',
  preparation: 'var(--c-type-preparation)',
}

/** 类型的显示名 —— 界面上的中文标签 */
export const TYPE_LABEL: Record<string, string> = {
  event: '日程',
  class: '课程',
  exam: '考试',
  preparation: '准备',
}

/** 待办状态 → 显示名 */
export const STATUS_LABEL: Record<string, string> = {
  todo: '待办',
  in_progress: '进行中',
  done: '已完成',
  cancelled: '已取消',
}

/**
 * 时间轴几何量。
 *
 * 每小时 56 px（文档 §3.4）→ 一屏约看 11 小时。
 * 用 TS 常量而不是纯 CSS：布局计算（把时刻换算成像素偏移）需要这个值，
 * 写在两处必然漂移。
 */
export const HOUR_HEIGHT_PX = 56
export const MINUTE_HEIGHT_PX = HOUR_HEIGHT_PX / 60

/**
 * 时间轴的默认可视窗口：06:00–24:00。
 *
 * 为什么不是 00:00–24:00：凌晨那几个小时绝大多数是空的，铺出来只会让人多滚一段。
 * 超出窗口的日程不会被隐藏——见 `Timeline` 的「窗口外」提示，它必须显性可见。
 */
export const TIMELINE_START_HOUR = 6
export const TIMELINE_END_HOUR = 24

/** 间距刻度（4 的倍数，文档 §3.4） */
export const SPACE = [4, 8, 12, 16, 24, 32] as const

/**
 * 「数据可能不是最新」的阈值。
 *
 * 依据：`docs/数据一致性与任务可靠性设计.md` §3.4 —— 超过 N 小时未更新
 * 必须显示「数据可能不是最新」，**不静默**。
 */
export const STALE_AFTER_MS = 6 * 60 * 60 * 1000

/**
 * 视觉方向里的「重要」标记阈值。
 *
 * 这一条用户**尚未答复**（见 `docs/视图与交互设计.md` §七 第 1 项）。
 * 按提案的默认实现：块够高（≥ 32 px，约 34 分钟）时块内显示星标；
 * 太矮时放不下星标，改用左侧加粗色条。用户看到实际效果后再定。
 */
export const IMPORTANT_STAR_MIN_HEIGHT_PX = 32
/** 矮块的重要提示：左侧加粗色条宽度 */
export const IMPORTANT_BAR_WIDTH_PX = 4
