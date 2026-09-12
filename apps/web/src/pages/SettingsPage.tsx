import { useState, type ReactNode } from 'react'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { SyncStatusLine } from '../components/SyncStatusLine.js'
import { readStoredTheme, storeTheme, type Theme } from '../theme.js'
import styles from './SettingsPage.module.css'

/**
 * 设置页 —— 五组：账号与安全 / AI / 复旦 / 提醒 / 外观。
 *
 * ## P1 的诚实状态
 *
 * 这里**大部分是真的只读展示**，因为对应的服务端能力分属 P3/P4：
 *
 * | 组 | P1 能做到的 | 什么时候能真配 |
 * |---|---|---|
 * | 账号与安全 | 显示会话状态、登出（返回 501 时如实报错） | P4 实现登录 |
 * | AI | 显示「未配置」 | P3 接模型 |
 * | 复旦 | 显示同步状态与失败条目（**这部分是真的**） | P3 录凭据 |
 * | 提醒 | 显示「未启用」 | P2 接推送 |
 * | 外观 | **真的能切暗色模式**（第一版就做，§3.6） | 已完成 |
 *
 * 不把没实现的东西画成能用的按钮 —— 那是「假装成功」。
 */

export function SettingsPage() {
  const { clock, client, sourceKind, storage } = useRuntime()
  const snapshot = useAppSnapshot()
  // `clock` 供 SyncStatusLine 显示时间；这里显式说明用途，避免被当成未使用
  void clock

  return (
    <div className={styles.page}>
      <h1>设置</h1>

      {/* ── 账号与安全 ─────────────────────────────────────────────────── */}
      <Section title="账号与安全">
        <Row label="登录状态">
          <span className="muted">
            P1 期间界面用演示数据运行，没有真实会话。登录与注册在 P4 实现。
          </span>
        </Row>
      </Section>

      {/* ── AI ────────────────────────────────────────────────────────── */}
      <Section title="AI">
        <Row label="模型配置">
          <span className="muted">
            未配置。AI 提取在 P3 接入（服务端调用，每个用户各自的 api_key）。
          </span>
        </Row>
      </Section>

      {/* ── 复旦 ──────────────────────────────────────────────────────── */}
      <Section title="复旦同步">
        <Row label="数据来源">
          <span>
            {sourceKind === 'mock' ? (
              <span className="danger-text">
                演示数据（未连接服务端）。把网址加上 <code>?source=http</code> 可切到真接口。
              </span>
            ) : (
              '真实接口'
            )}
          </span>
        </Row>

        <Row label="同步状态">
          <SyncStatusLine
            state={snapshot.sync}
            clock={clock}
            onSync={() => void client.triggerSync()}
            syncing={snapshot.pendingIds.includes('sync')}
            onRetryLoad={() => void client.refreshAll()}
          />
        </Row>

        <Row label="凭据">
          <span className="muted">未录入。凭据加密存储、只进不出，在 P3 实现录入界面。</span>
        </Row>
      </Section>

      {/* ── 提醒 ──────────────────────────────────────────────────────── */}
      <Section title="提醒">
        <Row label="早安推送">
          <span className="muted">
            未启用。链路是「服务端凌晨 04:00 生成 → 推送下发 → 手机本地通知 07:00 弹出」（P2）。
          </span>
        </Row>
        <Row label="日程提醒">
          <span className="muted">未启用。手机端本地通知在 P1-D 实现。</span>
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
        <Row label="本地缓存">
          <span>
            {storage.degraded ? (
              <span className="danger-text">{storage.degradedReason}</span>
            ) : (
              '正常（IndexedDB）'
            )}
          </span>
        </Row>

        <Row label="缓存策略">
          <span className="muted">
            只读缓存 + 乐观更新。缓存带 <code>schemaVersion</code>，与当前版本不一致时
            <strong>整份丢弃</strong>并重新拉取（不硬读旧结构）。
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

        <Row label="清空本地缓存">
          <div className={styles.actionRow}>
            <button
              type="button"
              className="btn-quiet"
              onClick={() => void client.clearCache().then(() => client.refreshAll())}
            >
              清空并重新拉取
            </button>
            <span className="muted">清掉的只是本地副本，服务端数据不受影响。</span>
          </div>
        </Row>
      </Section>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <h2 className="section-title">{title}</h2>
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
