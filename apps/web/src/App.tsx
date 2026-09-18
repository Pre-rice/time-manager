import { useState } from 'react'
import { RuntimeProvider, useAppSnapshot, useRuntime, useStartup } from './app/runtime.js'
import { AppShell } from './components/AppShell.js'
import { SessionGate } from './components/SessionGate.js'
import { CalendarPage } from './pages/CalendarPage.js'
import { GoalsPage } from './pages/GoalsPage.js'
import { SettingsPage } from './pages/SettingsPage.js'
import { TasksPage } from './pages/TasksPage.js'
import { TodayPage } from './pages/TodayPage.js'
import './styles/global.css'

/**
 * 应用根 —— 只负责装配：运行时容器 + **会话门控** + 外壳 + 当前视图。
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
 *
 * ## 会话门控为什么放在这一层，而不是 `app/runtime.tsx` 里
 *
 * `runtime.tsx` 是**装配依赖**的地方（时钟、存储、数据源、查询客户端），
 * 它连「界面上有哪几个视图」都不知道，也不该知道 —— 启动失败那一屏是它唯一的
 * 界面，因为那时连 router 都还不存在。而「未登录 → 显示登录页 / 服务端坏了 →
 * 显示错误 + 重试」是一条**界面路由**，与 `view` 的切换是同一类事。
 *
 * 放在 `AppRoot` 里还有一个实际好处：`useStartup`（首次 `client.start()`）
 * 必须跑在门控**之外**，否则未登录时 `start()` 永远不会被调用，
 * 会话查询也就永远停在 `loading`，界面卡在载入态进不去登录页。
 * 见 `SessionGate` 里那张四种状态的映射表。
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
  // 启动必须在门控之外（理由见上面的组件注释）：它调一次 `client.start()`，
  // 而会话查询就是那一次里跑起来的。放进门控里会死锁在 `loading`。
  const { ready } = useStartup()
  const [view, setView] = useState<ViewKey>('today')

  return (
    <SessionGate>
      <AuthedShell view={view} onNavigate={setView} ready={ready} />
    </SessionGate>
  )
}

/**
 * **已登录**的那一份外壳。
 *
 * 拆成独立组件是为了让 `useAppSnapshot` / `useRuntime` 只在真有会话时被调用 ——
 * 会话还没确认（`loading`）或服务端坏了（`failed`）时，那一侧根本不该去渲染
 * 外壳里的降级提示、写失败、冲突这些东西。
 *
 * `view` 状态留在 `AppRoot`：登出再登录回来时仍然停在原来那一页，
 * 而不是被弹回「今天」—— 与改动前的行为一致。
 */
function AuthedShell({
  view,
  onNavigate,
  ready,
}: {
  view: ViewKey
  onNavigate: (view: ViewKey) => void
  /** 首次加载是否已经跑完（`useStartup` 在 `AppRoot` 里调，见那里的注释） */
  ready: boolean
}) {
  const snapshot = useAppSnapshot()
  const { sourceKind, limitations, storage, client } = useRuntime()

  return (
    <AppShell
      view={view}
      onNavigate={onNavigate}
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
      {view === 'today' && <TodayPage onNavigate={onNavigate} />}
      {view === 'calendar' && <CalendarPage />}
      {view === 'tasks' && <TasksPage />}
      {view === 'goals' && <GoalsPage />}
      {view === 'settings' && <SettingsPage />}
    </AppShell>
  )
}
