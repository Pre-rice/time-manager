import { useState } from 'react'
import { RuntimeProvider, useAppSnapshot, useRuntime, useStartup } from './app/runtime.js'
import { AppShell } from './components/AppShell.js'
import { CalendarPage } from './pages/CalendarPage.js'
import { GoalsPage } from './pages/GoalsPage.js'
import { SettingsPage } from './pages/SettingsPage.js'
import { TasksPage } from './pages/TasksPage.js'
import { TodayPage } from './pages/TodayPage.js'
import './styles/global.css'

/**
 * 应用根 —— 只负责装配：运行时容器 + 外壳 + 当前视图。
 *
 * **导航状态放在这里，不引路由库**：P1 的五个主视图是平级的，没有任何嵌套或
 * 深链需求。引 react-router 会带来一个真实成本（URL 设计、SPA 部署时的 fallback
 * 配置、Web 与桌面端 `tauri://` 协议下的路径差异），而收益为零。
 * 等真需要深链时再引，那时有明确需求可依。
 *
 * ## 「待确认」为什么不在导航里（2026-09-13 用户决定）
 *
 * 它原来是一个独立栏目（左侧栏一项 + 一整页）。用户要求改成
 * **今天页最前面的一个默认折叠的块** —— 理由很实在：
 * 待确认的事就是「今天要处理的事」，把它放进今天页的顺序里才对；
 * 而一个常驻的独立栏目，在没有待确认条目时纯属占地方。
 *
 * 所以 `ViewKey` 里没有 `'pending'`，那个页面已删除，改成
 * `components/PendingSection`（由今天页渲染，自带折叠与条数）。
 */

export type ViewKey = 'today' | 'calendar' | 'tasks' | 'goals' | 'settings'

export function App() {
  return (
    <RuntimeProvider>
      <AppRoot />
    </RuntimeProvider>
  )
}

function AppRoot() {
  const { ready } = useStartup()
  const snapshot = useAppSnapshot()
  const { sourceKind, limitations, storage, client } = useRuntime()
  const [view, setView] = useState<ViewKey>('today')

  return (
    <AppShell
      view={view}
      onNavigate={setView}
      sourceKind={sourceKind}
      limitations={limitations}
      degradedNotices={[
        ...(storage.degraded && storage.degradedReason !== null ? [storage.degradedReason] : []),
        ...snapshot.anomalies,
      ]}
      writeErrors={snapshot.writeErrors}
      conflicts={snapshot.conflicts}
      onDismissWriteError={(id) => client.dismissWriteError(id)}
      onDismissConflict={(index) => client.dismissConflict(index)}
      ready={ready}
    >
      {view === 'today' && <TodayPage onNavigate={setView} />}
      {view === 'calendar' && <CalendarPage />}
      {view === 'tasks' && <TasksPage />}
      {view === 'goals' && <GoalsPage />}
      {view === 'settings' && <SettingsPage />}
    </AppShell>
  )
}
