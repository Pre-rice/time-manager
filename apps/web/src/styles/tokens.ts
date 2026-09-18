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

/**
 * 四种类型各自的**浅色底**（`--c-type-*-wash`）。
 *
 * 用途只有一个：编辑弹窗里「类型」那一行的选中 / 悬停底色。
 * 它**不是**日程卡底色 —— 卡片仍然只用颜色点，不用大色块（§3.2）。
 */
export const TYPE_WASH_VAR: Record<string, string> = {
  event: 'var(--c-type-event-wash)',
  class: 'var(--c-type-class-wash)',
  exam: 'var(--c-type-exam-wash)',
  preparation: 'var(--c-type-preparation-wash)',
}

/** 类型的显示名 —— 界面上的中文标签 */
export const TYPE_LABEL: Record<string, string> = {
  event: '日程',
  class: '课程',
  exam: '考试',
  preparation: '准备',
}

/*
 * 2026-09-13 清掉的死代码（全项目没人引用）：
 *   · `STATUS_LABEL` —— 网页端没有任何地方显示待办状态的文字
 *   · `SPACE` —— 间距刻度只作为**设计规范**写在 `docs/视图与交互设计.md` §3.4，
 *     代码各处直接用数值，这个常量没人引
 *   · `IMPORTANT_STAR_MIN_HEIGHT_PX` / `IMPORTANT_BAR_WIDTH_PX` —— 属于已作废的
 *     竖向时间轴日程块（`EventBlock` 已删）
 *   · `HOUR_HEIGHT_PX` / `MINUTE_HEIGHT_PX` / `TIMELINE_*` —— 与 `domain/layout.ts` 一起删
 */

/**
 * 「数据可能不是最新」的阈值。
 *
 * 依据：`docs/drafts/数据一致性与任务可靠性设计.md` §3.4 —— 超过 N 小时未更新
 * 必须显示「数据可能不是最新」，**不静默**。
 */
export const STALE_AFTER_MS = 6 * 60 * 60 * 1000

/* ── 日视图：横向刻度带 + 事项列表 ────────────────────────────────────────
 *
 * 形态由用户在原型上逐轮定稿（`docs/视图与交互设计.md` §八），这里只放
 * **CSS 表达不了的几何量**（布局计算要用），颜色/字号仍在 `global.css`。
 *
 * 纵向分层（相对刻度带顶部）：
 *   22–34  待办竖线 / 现在线（中心 28 = 日程条中心）
 *   25–31  日程横条（底边与轴的底边重合 → **压在标尺线上**）
 *   30–31  轴（贯穿全天的发丝线）
 *   30–34  每个整数时刻的「尺子式」突出
 *   36–48  刻度数字
 */

/** 刻度带总高（轴就画在它的底边上） */
export const DAY_BAND_HEIGHT_PX = 30

/** 轴的位置 = 刻度带底边 */
export const DAY_AXIS_TOP_PX = DAY_BAND_HEIGHT_PX

/** 日程横条高 */
export const DAY_BAR_HEIGHT_PX = 6

/** 横条上边距：让**底边落在轴的底边**上（= 带高 − 5，轴高 1px） */
export const DAY_BAR_TOP_PX = DAY_BAND_HEIGHT_PX - 5

/** 每个整数时刻的「尺子式」突出长度 */
export const DAY_NOTCH_HEIGHT_PX = 4

/** 待办竖线 / 现在线：宽 = T 横线的厚度 */
export const DAY_RAIL_WIDTH_PX = 3

/** 待办竖线 / 现在线的高度 */
export const DAY_RAIL_HEIGHT_PX = 12

/** 竖线上边距：**垂直中心 = 日程条中心**（条 25–31 → 中心 28 → 竖线 22–34） */
export const DAY_RAIL_TOP_PX = DAY_BAND_HEIGHT_PX - 8

/** 现在线（T 形）的 SVG 盒子：宽 = 横线长度，高 = 竖线高 */
export const DAY_NOW_WIDTH_PX = 7
export const DAY_NOW_HEIGHT_PX = DAY_RAIL_HEIGHT_PX

/** 刻度数字的步长（小时）：每 3 小时一个 → 0/3/…/24 共 9 个 */
export const DAY_LABEL_STEP_HOURS = 3

/** 刻度数字距轴的下方偏移 */
export const DAY_LABEL_TOP_GAP_PX = 6

/**
 * 刻度数字的**行高**。
 *
 * ⚠️ **必须显式给**，不能让它在 11px 字号下继承 body 的 `line-height: 1.6`（= 17.6px）。
 * 之前没给，数字实际占 36 → 52.5，而带高只有 48 —— **数字溢出带外 4.5px**，
 * 直接压到下面的列表上。日历页的间距小，就挤成一坨了。
 */
export const DAY_LABEL_LINE_PX = 16

/**
 * 刻度带**总高** —— 必须把数字算进去。
 * 带高只算到轴是不够的，数字会露到带外面去。
 */
export const DAY_BAND_TOTAL_PX = DAY_AXIS_TOP_PX + DAY_LABEL_TOP_GAP_PX + DAY_LABEL_LINE_PX

/** 用**深灰**的那几个（每 6 小时）；其余数字用浅灰 */
export const DAY_STRONG_HOURS: readonly number[] = [0, 6, 12, 18, 24]

/** 极短日程的横条最小宽度，否则 5 分钟的会在轴上看不见 */
export const DAY_MIN_BAR_WIDTH_PCT = 0.35

/** 事项列表的**固定**行高 —— 展开时下方那一半与它对齐，行距才匀 */
export const DAY_ROW_HEIGHT_PX = 34

/** 展开后下方那一半的高度（比上面那一行略高一点） */
export const DAY_DETAIL_HEIGHT_PX = 40
