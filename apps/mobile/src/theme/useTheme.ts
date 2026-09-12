import { createContext, useContext, useMemo } from 'react'
import { useColorScheme } from 'react-native'
import { darkTheme, lightTheme, type Theme } from './tokens.js'

/**
 * 主题上下文。
 *
 * 为什么用 context 而不是让每个组件自己 `useColorScheme()`：
 *   - 设置页将来要能**手动**选「跟随系统 / 始终浅色 / 始终深色」（外观组），
 *     手动选择必须能覆盖系统值，所以主题得有一个可被覆写的来源；
 *   - 每个组件各调一次 `useColorScheme()` 会让「风格」这种全局状态散落在几十处。
 */
/**
 * 主题选择的读写接口。
 *
 * 为什么 context 里放的是「状态 + 设置函数」而不是只放状态：
 * 设置页要能切换，而切换必须影响**整棵树** —— 让每个页面各自
 * `useState` 一份主题选择必然会漂移（改了一页、另一页没变）。
 */
export interface ThemeOverride {
  /** `null` = 跟随系统 */
  scheme: 'light' | 'dark' | null
  /** 切换主题偏好（设置页「外观」组用） */
  setScheme: (scheme: 'light' | 'dark' | null) => void
}

const ThemeContext = createContext<ThemeOverride>({
  scheme: null,
  setScheme: () => {
    // Provider 缺失时的空实现。`useTheme()` 仍会按系统值渲染，不会崩；
    // 但设置页的切换会静默无效 —— 所以 `AppShell` 必须包 Provider，
    // 这一点由 `AppShell.test.tsx` 覆盖。
  },
})

export const ThemeProvider = ThemeContext.Provider

/** 读取设置页的选择（`null` = 跟随系统） */
export function useThemeOverride(): ThemeOverride {
  return useContext(ThemeContext)
}

/**
 * 取当前主题。
 *
 * ⚠️ 不用 `useMemo` 之外的缓存：主题对象是模块级常量，
 * 切换时只是换一个引用，不会每次渲染重建。
 */
export function useTheme(): Theme {
  const override = useContext(ThemeContext)
  const system = useColorScheme()

  return useMemo(() => {
    const effective = override.scheme ?? (system === 'dark' ? 'dark' : 'light')
    return effective === 'dark' ? darkTheme : lightTheme
  }, [override.scheme, system])
}
