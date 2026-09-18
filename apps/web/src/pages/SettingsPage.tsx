import { useState, type ReactNode } from 'react'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import {
  FudanCredentialForm,
  FudanCredentialStatus,
  useFudanCredential,
} from '../components/FudanCredentialForm.js'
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
 * | 账号与安全 | **真实会话状态 + 真能登出**（2026-09-14 接上） | 已完成 |
 * | AI | 显示「未配置」 | P3 接模型 |
 * | 复旦 | 同步状态 + 失败条目 + **凭据录入 / 更换 / 删除**（2026-09-14 提前做掉） | 已完成 |
 * | 提醒 | 显示「未启用」 | P2 接推送 |
 * | 外观 | **真的能切暗色模式**（第一版就做，§3.6） | 已完成 |
 *
 * 不把没实现的东西画成能用的按钮 —— 那是「假装成功」。
 *
 * ## 「账号与安全」这一组原来的那句话已经删掉（2026-09-14）
 *
 * 它原来写的是「P1 期间界面用演示数据运行，没有真实会话。登录与注册在 P4 实现。」
 * 登录界面落地之后这句话**是错的**（不是「还没做」，是「说反了」），
 * 所以换成了真实的会话状态与一个真能用的登出按钮。
 *
 * 判「登出成功了没有」**只看 `snapshot.session`**，不看 `logout()` 的返回值：
 * 数据层成功时会立刻把会话落成 `ready(null)`（`adoptSession(null)`），
 * 失败时**会话原封不动**并往 `writeErrors` 里放一条 `AUTH_ERROR_ID`。
 * 界面上因此不需要在这里再判一次 —— 会话状态本身就是结果。
 */

export function SettingsPage() {
  const { clock, client, sourceKind, storage } = useRuntime()
  const snapshot = useAppSnapshot()
  const [loggingOut, setLoggingOut] = useState(false)
  /**
   * 凭据这一块的状态（三态 + 展开 + 保存 / 删除）。
   *
   * 展开区是那一行的**兄弟块**（方案甲：在「凭据」那一行下面就地展开，
   * 缩进对齐值列），所以「展开了没有」这一个状态必须提到这一层 ——
   * 值列与展开区不是父子关系，见 `FudanCredentialForm` 的说明。
   */
  const credential = useFudanCredential()
  // `clock` 供 SyncStatusLine 与下面的会话行显示时间；这里显式说明用途，避免被当成未使用
  void clock

  return (
    <div className={styles.page}>
      <h1>设置</h1>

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
            <span className="danger-text">
              无法确认登录状态（{snapshot.session.error.message}）。这不等于没登录 ——
              是取会话这个请求本身失败了。
            </span>
          </Row>
        )}

        {snapshot.session.kind === 'ready' && snapshot.session.data === null && (
          <Row label="当前账号">
            <span className="muted">未登录。</span>
          </Row>
        )}

        {snapshot.session.kind === 'ready' && snapshot.session.data !== null && (
          <>
            <Row label="当前账号">
              <span>{snapshot.session.data.username}</span>
            </Row>
            <Row label="登录状态">
              <span className="muted">
                已登录（会话有效）。
                {/*
                  `me` 响应里**没有**过期时刻，所以这里不显示「有效期到某天」——
                  那一列只有 login / register 的响应才有（`loginResponseSchema.expiresAt`）。
                  编一个 30 天的推算值就是在造数据。
                */}
              </span>
            </Row>
            <Row label="登出">
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={loggingOut}
                  onClick={() => {
                    setLoggingOut(true)
                    // 失败不在这里吞掉：数据层会往 `writeErrors` 放一条 AUTH_ERROR_ID，
                    // 外壳顶部的提示条会把它原样显示出来。
                    void client.logout().finally(() => setLoggingOut(false))
                  }}
                >
                  {loggingOut ? '登出中…' : '登出'}
                </button>
                <span className="muted">
                  登出只结束这个浏览器上的会话，服务端数据一条不动；本地的只读缓存也保留。
                </span>
              </div>
            </Row>
          </>
        )}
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
          <FudanCredentialStatus credential={credential} />
        </Row>

        {/*
          ⚠️ **凭据这一块里没有同步按钮**（用户明确决定）：
          「同步」只留上面「同步状态」那一行里已有的那一个，
          所以 `SyncStatusLine` 那一行连一个字都没动。
          凭据区里的动作只有 `保存` / `取消` / `删除凭据`（删除仅已录入时出现）。
        */}
        {credential.open && <FudanCredentialForm credential={credential} />}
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
