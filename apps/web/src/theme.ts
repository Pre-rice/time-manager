/**
 * 主题（亮色 / 暗色）—— 读写与施加都在这里，**只有这一份**。
 *
 * 为什么单独一个模块：启动时（`main.tsx`，React 还没挂载）与设置页切换时
 * 都要用同一套逻辑。写在两处必然漂移，而漂移的表现是「启动闪一下亮色」。
 */

export type Theme = 'light' | 'dark'

const THEME_KEY = 'tm.theme'

/**
 * 读出用户选择的主题。
 *
 * 没存过时**跟随系统**（`prefers-color-scheme`），而不是硬给亮色 ——
 * 一个安静克制的应用在系统暗色下突然发白是很刺眼的。
 */
export function readStoredTheme(): Theme {
  if (typeof window === 'undefined') return 'light'

  const stored = window.localStorage.getItem(THEME_KEY)
  if (stored === 'light' || stored === 'dark') return stored

  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function storeTheme(theme: Theme): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(THEME_KEY, theme)
  applyTheme(theme)
}

/**
 * 把主题施加到 `<html>` 上。
 *
 * 用 `data-theme` 属性而不是 class：属性的语义更清楚，
 * 且 CSS 里 `[data-theme='dark']` 一眼能看出这是在切主题。
 */
export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset['theme'] = theme
}
