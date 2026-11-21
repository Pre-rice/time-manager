import type { ReactNode } from 'react'
import type { LoadState, LoadError } from '../data/query/types.js'
import { STALE_AFTER_MS } from '../styles/tokens.js'
import { formatRelative } from '../domain/time.js'
import styles from './DataState.module.css'

/**
 * 数据状态展示 —— **「失败不许渲染成空」的落点**。
 *
 * 旧项目四个页面的数据 Provider 全是 `catch (_) => []`，于是网络故障渲染成
 * 「暂无日程」，用户完全不知道出了事（见 `docs/drafts/数据一致性与任务可靠性设计.md` §1.1）。
 *
 * 这里把三种情况**分开表达**，且每种都有明确出路：
 *
 * | 情况 | 界面 |
 * |---|---|
 * | `ready` + 无错 | 只渲染内容 |
 * | `ready` + 有错 | 内容照常渲染，**但顶上一条「显示的是缓存，刷新失败」** |
 * | `failed` | 不渲染任何「空」状态，只显示错误原文 + 重试 |
 * | `contract-violation` | 明说「客户端可能版本过旧」，并给出刷新动作 |
 */

export interface DataStateProps<T> {
  state: LoadState<T>
  /** 这块数据叫什么（如「今天的日程」），用于错误文案 */
  label: string
  onRetry: () => void
  emptyText: string
  children: (data: T) => ReactNode
  /** 日历和混合事项视图即使没有日程，也要保留月格或待办。 */
  renderEmpty?: boolean
}

export function DataState<T>({
  state,
  label,
  onRetry,
  emptyText,
  children,
  renderEmpty = false,
}: DataStateProps<T>) {
  if (state.kind === 'loading') {
    return <p className={styles.loading}>正在载入{label}…</p>
  }

  if (state.kind === 'contract-violation') {
    return (
      <div className={styles.violation} role="alert">
        <strong>{label}的数据结构与客户端不一致。</strong>
        <p>
          这通常意味着客户端版本过旧（前端代码比服务端旧）。请刷新页面；
          若刷新后仍然如此，说明前后端版本真的不匹配，需要更新客户端。
        </p>
        <p className={styles.message}>{state.message}</p>
        <details className={styles.details}>
          <summary>逐条问题（原始信息）</summary>
          <ul>
            {state.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </details>
        <div className={styles.actions}>
          <button type="button" className="btn-primary" onClick={onRetry}>
            重新载入
          </button>
          <button
            type="button"
            className="btn-quiet"
            onClick={() => {
              window.location.reload()
            }}
          >
            刷新整页
          </button>
        </div>
      </div>
    )
  }

  if (state.kind === 'failed') {
    return (
      <div className={styles.failed} role="alert">
        <strong>没能取到{label}。</strong>
        <p className={styles.message}>{state.error.message}</p>
        {state.error.unauthorized ? (
          <p>会话已失效，需要重新登录。</p>
        ) : (
          <p className={styles.hint}>
            这里<strong>没有</strong>显示成「暂无数据」—— 因为取不到数据和真的没有数据是两件事。
          </p>
        )}
        <details className={styles.details}>
          <summary>原始错误</summary>
          <code>{state.error.raw}</code>
        </details>
        <div className={styles.actions}>
          <button type="button" className="btn-primary" onClick={onRetry}>
            重试
          </button>
        </div>
      </div>
    )
  }

  // kind === 'ready'：有数据。可能同时带着「刷新失败」。
  const hasContent = Array.isArray(state.data) ? state.data.length > 0 : true
  return (
    <>
      {state.error !== null && <StaleNotice error={state.error} cachedAt={state.cachedAt} />}
      {!renderEmpty && !hasContent && state.error === null ? (
        <p className={styles.empty}>{emptyText}</p>
      ) : (
        children(state.data)
      )}
    </>
  )
}

/**
 * 「显示的是缓存 + 刷新失败」。
 *
 * 这一条**不能省**：有缓存可用时界面看起来是正常的，用户不会知道数据其实旧了。
 */
function StaleNotice({ error, cachedAt }: { error: LoadError; cachedAt: string | null }) {
  return (
    <div className={styles.stale} role="status">
      <span>
        <strong>刷新失败，下面显示的是本地缓存。</strong>
        {cachedAt !== null && <>缓存时间：{formatRelative(new Date(cachedAt))}。 </>}
        <span className={styles.message}>{error.message}</span>
      </span>
    </div>
  )
}

/**
 * 数据新鲜度提示 —— `docs/drafts/数据一致性与任务可靠性设计.md` §3.4 要求：
 * 数据超过 N 小时未更新时显示「数据可能不是最新」，**不静默**。
 */
export function FreshnessNotice({ cachedAt, now }: { cachedAt: string | null; now: Date }) {
  if (cachedAt === null) return null
  const age = now.getTime() - new Date(cachedAt).getTime()
  if (age < STALE_AFTER_MS) return null
  return (
    <p className={styles.freshness}>
      数据可能不是最新（上次成功更新：{formatRelative(new Date(cachedAt), now)}）。
    </p>
  )
}
