import { useId, useState, type CSSProperties, type ReactNode } from 'react'
import type { PendingConflict } from '../data/query/types.js'
import type { ViewKey } from '../App.js'
import { ConflictBanner } from './ConflictBanner.js'
import { WriteErrorBanner } from './WriteErrorBanner.js'
import { ResizeHandle } from './ResizeHandle.js'
import styles from './AppShell.module.css'

/**
 * 应用外壳 —— 左侧边栏导航 + 内容区 + 三条必须可见的提示。
 *
 * ## 为什么是「左侧边栏」而不是底部标签
 *
 * `docs/视图与交互设计.md` §1.1 给手机定了底部 4 标签、给桌面定了左侧边栏。
 * Web 与桌面共用构建产物，窄屏 Web 把导航移到顶部横排。
 * Android 另有原生界面，不与这里共用组件。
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
  sourceKind: 'mock' | 'http'
  limitations: readonly string[]
  degradedNotices: readonly string[]
  writeErrors: readonly { id: string; message: string }[]
  conflicts: readonly PendingConflict[]
  onDismissWriteError: (id: string) => void
  onDismissConflict: (index: number) => void
  onRetryConflict: (index: number) => void
  ready: boolean
  children: ReactNode
}

/**
 * 侧边栏的导航项 —— **只有五个主视图**。
 *
 * ⚠️ 「待确认」原来也在这里（带一个条数角标）。用户明确要求它
 * **不要成为一个栏目**，改成今天页最前面一个默认折叠的块，
 * 所以这里不再有它，那个页面也已删除。
 */
const NAV: { key: ViewKey; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: 'calendar', label: '日历' },
  { key: 'tasks', label: '待办' },
  { key: 'goals', label: '目标' },
  { key: 'assistant', label: '助手' },
]

export function AppShell(props: AppShellProps) {
  const { view, onNavigate, sourceKind, children } = props
  const [sidebarWidth, setSidebarWidth] = useState(200)
  const sidebarId = useId()

  return (
    <div
      className={styles.shell}
      data-view={view}
      style={{ '--sidebar-width': `${String(sidebarWidth)}px` } as CSSProperties}
    >
      <aside id={sidebarId} className={styles.sidebar}>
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

      <div className={styles.sidebarDivider}>
        <ResizeHandle
          label="调整导航宽度"
          controls={sidebarId}
          value={sidebarWidth}
          min={144}
          max={280}
          initial={200}
          side="left"
          onChange={setSidebarWidth}
        />
      </div>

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

        <WriteErrorBanner errors={props.writeErrors} onDismiss={props.onDismissWriteError} />

        <ConflictBanner
          conflicts={props.conflicts}
          onResolve={props.onDismissConflict}
          onRetry={props.onRetryConflict}
        />

        <main className={styles.content} data-ready={props.ready ? 'true' : 'false'}>
          {children}
        </main>
      </div>
    </div>
  )
}
