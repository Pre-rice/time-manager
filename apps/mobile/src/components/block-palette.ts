import type { Theme } from '../theme/tokens.js'
import { typeColor } from '../theme/tokens.js'
import type { EventOccurrence } from '@tm/shared/contracts'

export { typeLabel } from '../theme/tokens.js'

/**
 * 日程块的配色。
 *
 * 从 `Timeline` 抽出来的理由不是「整洁」，而是**这是类型→颜色的唯一落点**：
 * 时间轴、月视图的小圆点、日程详情面板、待办列表上的关联标记都要用同一套色，
 * 各写一遍必然出现「时间轴上是赭红、详情里是暗红」。
 */
export interface BlockPalette {
  /** 左侧色条（类型色）。「重要」时它会被加粗，颜色不变 */
  bar: string
  /** 块底色 —— 用极浅的**类型色**而不是饱和色块（§3.2 取舍一） */
  surface: string
}

/**
 * 把类型色按比例混进卡片底色，得到「极浅的类型色」。
 *
 * 为什么要混而不是直接用 `surface`：完全同色的块在密集的一天里分不出边界，
 * 而用饱和类型色做底又正是设计**明确否掉**的做法（四个类型各一块饱和色看着就花）。
 * 混一点点既保住秩序感，又让块的边界自己显出来 —— 暗色模式下同样成立。
 */
function tint(typeHex: string, surfaceHex: string, ratio: number): string {
  const parse = (hex: string): [number, number, number] => {
    const v = hex.replace('#', '')
    return [
      Number.parseInt(v.slice(0, 2), 16),
      Number.parseInt(v.slice(2, 4), 16),
      Number.parseInt(v.slice(4, 6), 16),
    ]
  }
  const [tr, tg, tb] = parse(typeHex)
  const [sr, sg, sb] = parse(surfaceHex)
  const mix = (a: number, b: number): number => Math.round(a * ratio + b * (1 - ratio))
  const toHex = (n: number): string => n.toString(16).padStart(2, '0')
  return `#${toHex(mix(tr, sr))}${toHex(mix(tg, sg))}${toHex(mix(tb, sb))}`
}

export function blockPalette(occurrence: EventOccurrence, theme: Theme): BlockPalette {
  const bar = typeColor(occurrence.type, theme.colors)
  return {
    bar,
    // 浅色模式混 8% 就够；暗色模式的底色本来就深，需要多混一点才看得出来
    surface: tint(bar, theme.colors.surface, theme.scheme === 'dark' ? 0.16 : 0.08),
  }
}
