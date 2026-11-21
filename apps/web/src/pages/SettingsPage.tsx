import { useState, type ReactNode } from 'react'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import {
  FudanCredentialForm,
  FudanCredentialStatus,
  useFudanCredential,
} from '../components/FudanCredentialForm.js'
import { SyncStatusLine } from '../components/SyncStatusLine.js'
import { AiCredentialForm } from '../components/AiCredentialForm.js'
import { readStoredTheme, storeTheme, type Theme } from '../theme.js'
import styles from './SettingsPage.module.css'

/** 六组单页设置；布局取自用户批准的 2026-10-27 综合 RC。 */
export function SettingsPage() {
  const { clock, client, sourceKind, storage } = useRuntime()
  const snapshot = useAppSnapshot()
  const [loggingOut, setLoggingOut] = useState(false)
  const [syncing, setSyncing] = useState(false)
  // 状态行与原位表单共享同一控制器，不另存凭据字段。
  const credential = useFudanCredential()

  return (
    <div className={styles.page}>
      <header>
        <h1>设置</h1>
        <p className={styles.meta}>账号、同步与使用偏好</p>
      </header>

      {/* ── 账号与安全 ─────────────────────────────────────────────────── */}
      <Section title="账号与安全">
        {/*
          会话四种状态**分开显示**，不合并成一句「未登录」——
          与 `SessionGate` 同一条规则：把服务端故障说成「没登录」，
          用户会去重新登录一遍，而问题根本不在他那边。
        */}
        {snapshot.session.kind === 'loading' && (
          <Row label="当前账号">
            <span className="muted">正在确认登录状态…</span>
          </Row>
        )}

        {snapshot.session.kind === 'contract-violation' && (
          <Row label="当前账号">
            <span className="danger-text">
              会话响应与客户端契约不一致（客户端可能版本过旧）：{snapshot.session.message}
            </span>
          </Row>
        )}

        {snapshot.session.kind === 'failed' && (
          <Row label="当前账号">
            <span className="danger-text">无法确认登录状态：{snapshot.session.error.message}</span>
          </Row>
        )}

        {snapshot.session.kind === 'ready' && snapshot.session.data === null && (
          <Row label="当前账号">
            <span className="muted">未登录</span>
          </Row>
        )}

        {snapshot.session.kind === 'ready' && snapshot.session.data !== null && (
          <>
            <Row label="当前账号">
              <p>{snapshot.session.data.username}</p>
              <p className={styles.meta}>已登录</p>
            </Row>
            <Row label="退出登录">
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={loggingOut}
                  onClick={() => {
                    setLoggingOut(true)
                    // 无论服务端结果都返回登录页；失败原因由数据层保留并在登录页显示。
                    void client.logout().finally(() => setLoggingOut(false))
                  }}
                >
                  {loggingOut ? '退出中…' : '退出登录'}
                </button>
                <span className="muted">退出当前浏览器，日程和待办会保留。</span>
              </div>
            </Row>
          </>
        )}
      </Section>

      {/* ── AI ────────────────────────────────────────────────────────── */}
      <Section title="AI">
        <Row label="日程 agent">
          <AiCredentialForm />
        </Row>
      </Section>

      {/* ── 复旦 ──────────────────────────────────────────────────────── */}
      <Section title="复旦同步">
        <Row label="同步状态">
          <SyncStatusLine
            state={snapshot.sync}
            clock={clock}
            onSync={() => {
              setSyncing(true)
              void client.triggerSync().finally(() => setSyncing(false))
            }}
            syncing={syncing || snapshot.pendingIds.includes('sync')}
            onRetryLoad={() => void client.refreshAll()}
          />
          <p className={styles.meta}>教务课表、考试与 eLearning 作业</p>
        </Row>

        <Row label="复旦凭据">
          <FudanCredentialStatus credential={credential} />
          <p className={styles.meta}>同步时使用，不显示已保存的学号和密码。</p>
          {credential.open && <FudanCredentialForm credential={credential} />}
        </Row>
      </Section>

      {/* ── 提醒 ──────────────────────────────────────────────────────── */}
      <Section title="提醒">
        <Row label="早安与日程">
          <p className={styles.unavailable}>暂不可用</p>
          <p className={styles.meta}>提醒功能开放后可在这里设置。</p>
        </Row>
      </Section>

      {/* ── 外观 ──────────────────────────────────────────────────────── */}
      <Section title="外观">
        <Row label="主题">
          <ThemeSwitch />
        </Row>
      </Section>

      {/* ── 数据与同步（**必须做**，不是锦上添花） ──────────────────────── */}
      <Section title="数据与同步">
        <Row label="数据来源">
          <p>{sourceKind === 'mock' ? '演示数据' : '服务端数据'}</p>
          {sourceKind === 'mock' && <p className={styles.meta}>仅用于预览，刷新页面后会还原。</p>}
        </Row>

        <Row label="本地副本">
          <span>
            {storage.degraded ? (
              <span className="danger-text">{storage.degradedReason}</span>
            ) : (
              '正常'
            )}
          </span>
        </Row>

        {snapshot.anomalies.length > 0 && (
          <Row label="缓存异常记录">
            <ul className={styles.anomalyList}>
              {snapshot.anomalies.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Row>
        )}

        <Row label="重新加载">
          <button
            type="button"
            className="btn-quiet"
            onClick={() => void client.clearCache().then(() => client.refreshAll())}
          >
            清空缓存并重新加载
          </button>
          <p className={styles.meta}>保存在服务端的日程和待办会保留。</p>
        </Row>
      </Section>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-label={title}>
      <h2 className={`section-title ${styles.sectionTitle}`}>{title}</h2>
      <div className={styles.rows}>{children}</div>
    </section>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <div className={styles.rowValue}>{children}</div>
    </div>
  )
}

/**
 * 暗色模式切换（第一版就做，§3.6）。
 *
 * 主题的读写与施加都在 `theme.ts` 里 —— 启动时也要用同一份逻辑
 * （见 `main.tsx`），写在两处必然漂移。
 */
function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(() => readStoredTheme())

  return (
    <div className={styles.actionRow}>
      {(['light', 'dark'] as const).map((option) => (
        <button
          key={option}
          type="button"
          className={theme === option ? 'btn-primary' : 'btn-quiet'}
          aria-pressed={theme === option}
          onClick={() => {
            storeTheme(option)
            setTheme(option)
          }}
        >
          {option === 'light' ? '亮色' : '暗色'}
        </button>
      ))}
    </div>
  )
}
