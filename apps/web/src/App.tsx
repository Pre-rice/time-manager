import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { RuntimeProvider, useAppSnapshot, useRuntime, useStartup } from './app/runtime.js'
import { AppShell } from './components/AppShell.js'
import { DataState } from './components/DataState.js'
import { SessionGate } from './components/SessionGate.js'
import { messageOf } from './data/query/types.js'
import { CalendarPage } from './pages/CalendarPage.js'
import { GoalsPage } from './pages/GoalsPage.js'
import { SettingsPage } from './pages/SettingsPage.js'
import { TasksPage } from './pages/TasksPage.js'
import { TodayPage } from './pages/TodayPage.js'
import './styles/global.css'

const AssistantPage = lazy(async () => {
  try {
    const { AssistantPage } = await import('./pages/AssistantPage.js')
    return { default: AssistantPage }
  } catch (cause) {
    const raw = messageOf(cause)
    return {
      default: () => (
        <DataState
          state={{
            kind: 'failed',
            error: { message: '助手页面资源加载失败', raw, unauthorized: false },
          }}
          label="助手页面"
          onRetry={() => window.location.reload()}
          emptyText=""
        >
          {() => null}
        </DataState>
      ),
    }
  }
})

/**
 * 应用根 —— 只负责装配：运行时容器 + **会话门控** + 外壳 + 当前视图。
 *
 * **导航状态放在这里，不引路由库**：平级视图用 hash 保留刷新位置，
 * 助手刷新后直接回读历史，不重新发送要求；业务数据仍由服务端负责。
 *
 * ## 「待确认」为什么不在导航里（2026-09-13 用户决定）
 *
 * 它原来是一个独立栏目（左侧栏一项 + 一整页）。用户要求改成
 * **今天页最前面的一个默认折叠的块** —— 理由很实在：
 * 待确认的事就是「今天要处理的事」，把它放进今天页的顺序里才对；
 * 而一个常驻的独立栏目，在没有待确认条目时纯属占地方。
 *
 * 所以 `ViewKey` 里没有 `'pending'`。按 2026-10-29 用户选择的甲，真实能力
 * 接入前暂不挂载 `PendingSection`；恢复时沿用今天页最前、默认折叠与真实条数。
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

export type ViewKey = 'today' | 'calendar' | 'tasks' | 'goals' | 'assistant' | 'settings'

const VIEWS: ViewKey[] = ['today', 'calendar', 'tasks', 'goals', 'assistant', 'settings']
const currentView = (): ViewKey =>
  VIEWS.find((view) => `#${view}` === window.location.hash) ?? 'today'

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
  const snapshot = useAppSnapshot()
  const previousAccount = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (snapshot.session.kind !== 'ready') return
    const account = snapshot.session.data?.id ?? null
    if (previousAccount.current !== undefined && previousAccount.current !== account) {
      const url = new URL(window.location.href)
      url.searchParams.delete('conversation')
      window.history.replaceState(window.history.state, '', url)
    }
    previousAccount.current = account
  }, [snapshot.session])
  const [view, setView] = useState<ViewKey>(currentView)
  useEffect(() => {
    const readView = () => setView(currentView())
    window.addEventListener('hashchange', readView)
    return () => window.removeEventListener('hashchange', readView)
  }, [])
  const navigate = (next: ViewKey) => {
    window.history.replaceState(null, '', `#${next}`)
    setView(next)
  }

  return (
    <SessionGate>
      <AuthedShell view={view} onNavigate={navigate} ready={ready} />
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
  const accountId = snapshot.session.kind === 'ready' ? snapshot.session.data?.id : undefined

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
      onRetryConflict={(index) => client.resolveConflictWithMine(index)}
      ready={ready}
    >
      {view === 'today' && <TodayPage onNavigate={onNavigate} />}
      {view === 'calendar' && <CalendarPage />}
      {view === 'tasks' && <TasksPage />}
      {view === 'goals' && <GoalsPage />}
      {view === 'settings' && <SettingsPage />}
      {view === 'assistant' && accountId && (
        <Suspense
          fallback={
            <DataState state={{ kind: 'loading' }} label="助手" onRetry={() => {}} emptyText="">
              {() => null}
            </DataState>
          }
        >
          <AssistantPage
            key={accountId}
            accountId={accountId}
            onSettings={() => onNavigate('settings')}
          />
        </Suspense>
      )}
    </AppShell>
  )
}
