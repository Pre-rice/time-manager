import { useMemo, useState } from 'react'
import { SafeAreaView, StyleSheet } from 'react-native'
import { StatusBar } from 'expo-status-bar'
import { ThemeProvider, useTheme } from './src/theme/useTheme.js'
import { SessionProvider } from './src/data/session.js'
import AppShell from './src/AppShell.js'

/**
 * Android 端入口。
 *
 * 只做三件「必须发生在最外层」的事，业务全在 `src/AppShell.tsx`：
 *   1. `SessionProvider` —— 提供「现在几刻」「今天哪一天」「业务时区」
 *      （**全应用只有这一个来源**，各页面不许自己 `new Date()` 算今天）
 *   2. 主题偏好（跟随系统 / 强浅 / 强暗）—— 必须是 `AppShell` 的**父节点**，
 *      否则设置页里的主题切换影响不到它自己（切了之后设置页不跟着变，像没生效）
 *   3. `SafeAreaView` + 状态栏 —— 避开状态栏与手势条，并让底色跟着主题走
 *      （不跟主题的话，暗色模式下顶部会留一条白边）
 *
 * 顺序：Provider 在外，需要读 theme 的那层在内 ——
 * `useTheme()` 必须在 `ThemeProvider` **下面**才拿得到值。
 */
export default function App() {
  const [scheme, setScheme] = useState<'light' | 'dark' | null>(null)
  const themeValue = useMemo(() => ({ scheme, setScheme }), [scheme])

  return (
    <SessionProvider>
      <ThemeProvider value={themeValue}>
        <ThemedFrame>
          <AppShell />
        </ThemedFrame>
      </ThemeProvider>
    </SessionProvider>
  )
}

function ThemedFrame({ children }: { children: React.ReactNode }) {
  const theme = useTheme()
  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.colors.background }]}>
      {children}
      <StatusBar style={theme.scheme === 'dark' ? 'light' : 'dark'} />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
})
