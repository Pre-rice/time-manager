import type { ReactNode } from 'react'
import type { PendingConflict } from '../data/queryClient.js'
import type { ViewKey } from '../App.js'
import { ConflictBanner } from './ConflictBanner.js'
import { WriteErrorBanner } from './WriteErrorBanner.js'
import styles from './AppShell.module.css'

/**
 * 应用外壳 —— 左侧边栏导航 + 内容区 + 三条必须可见的提示。
 *
 * ## 为什么是「左侧边栏」而不是底部标签
 *
 * `docs/视图与交互设计.md` §1.1 给手机定了底部 4 标签、给桌面定了左侧边栏。
 * P1-C 只有 Web 与桌面（同一个构建产物），所以先做侧边栏；
 * **手机端是 P1-D 的另一份 UI**（已定案「移动端 UI 单独实现一份」），
 * 到时候在那边做底部标签，不必让这一份去适配窄屏。
 *
 * ## 三条必须可见的提示（都不是锦上添花）
 *
 * | 提示 | 为什么不能省 |
 * |---|---|
 * | 演示数据标识 | 让人以为看到的是真实抓取结果 = 假装成功 |
 * | 写失败提示 | 乐观更新失败必须**可见并说明原因**（§三 规则 6） |
 * | 冲突提示 | 冲突必须交回用户决定，不得静默覆盖（§三 规则 4） |
 */

export interface AppShellProps {
  view: ViewKey
  onNavigate: (view: ViewKey) => void
  pendingCount: number
  sourceKind: 'mock' | 'http'
  limitations: readonly string[]
  degradedNotices: readonly string[]
  writeErrors: readonly { id: string; message: string }[]
  conflicts: readonly PendingConflict[]
  onDismissWriteError: (id: string) => void
  onDismissConflict: (index: number) => void
  ready: boolean
  children: ReactNode
}

const NAV: { key: ViewKey; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: 'calendar', label: '日历' },
  { key: 'tasks', label: '待办' },
  { key: 'goals', label: '目标' },
]

export function AppShell(props: AppShellProps) {
  const { view, onNavigate, pendingCount, sourceKind, children } = props

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar}>
        <div className={styles.brand}>Time Manager</div>

        <nav className={styles.nav} aria-label="主导航">
          {NAV.map((item) => (
            <button
              key={item.key}
              type="button"
              className={item.key === view ? styles.navItemActive : styles.navItem}
              aria-current={item.key === view ? 'page' : undefined}
              onClick={() => onNavigate(item.key)}
            >
              {item.label}
            </button>
          ))}

          <button
            type="button"
            className={view === 'pending' ? styles.navItemActive : styles.navItem}
            aria-current={view === 'pending' ? 'page' : undefined}
            onClick={() => onNavigate('pending')}
          >
            待确认
            {/* 角标只显示真实数量；为 0 时不显示，不做「0」这种噪音 */}
            {pendingCount > 0 && <span className="badge-count">{pendingCount}</span>}
          </button>
        </nav>

        <div className={styles.sidebarFooter}>
          <button
            type="button"
            className={view === 'settings' ? styles.navItemActive : styles.navItem}
            aria-current={view === 'settings' ? 'page' : undefined}
            onClick={() => onNavigate('settings')}
          >
            设置
          </button>
        </div>
      </aside>

      <div className={styles.main}>
        {sourceKind === 'mock' && (
          <div className={styles.demoBanner} role="status">
            <strong>演示数据</strong>
            <ul>
              {props.limitations.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}

        {props.degradedNotices.map((notice) => (
          <div key={notice} className={styles.noticeBanner} role="status">
            {notice}
          </div>
        ))}

        <WriteErrorBanner
          errors={props.writeErrors}
          onDismiss={props.onDismissWriteError}
        />

        <ConflictBanner conflicts={props.conflicts} onResolve={props.onDismissConflict} />

        <main className={styles.content} data-ready={props.ready ? 'true' : 'false'}>
          {children}
        </main>
      </div>
    </div>
  )
}
