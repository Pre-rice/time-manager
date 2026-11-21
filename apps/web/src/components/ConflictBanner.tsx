import type { PendingConflict } from '../data/query/types.js'
import { eventRowSchema, taskRowSchema, goalRowSchema } from '@tm/shared/contracts'
import { z } from 'zod'
import styles from './Banners.module.css'

/**
 * 冲突提示 —— `docs/drafts/客户端主干与鉴权设计.md` §三 **规则 4** 的界面落点。
 *
 * > 规则 4：冲突不静默覆盖。提交时若服务端 `updatedAt` 比本地记录的基线新 →
 * > **提示用户「此条已在别处被修改」并展示两版差异**，由用户选择。
 *
 * 所以这里必须做到三件事，缺一就不算落地：
 *   1. 明确说是**哪一条**
 *   2. 展开能看**两版差异**
 *   3. 给出**两个出口**（保留服务端的 / 用我的覆盖），而不是只有一个「知道了」
 */

export interface ConflictBannerProps {
  conflicts: readonly PendingConflict[]
  /** 保留服务端版本并刷新。 */
  onResolve: (index: number) => void
  /** 用客户端的改动重试，并移除原冲突提示。 */
  onRetry: (index: number) => void
}

export function ConflictBanner({ conflicts, onResolve, onRetry }: ConflictBannerProps) {
  if (conflicts.length === 0) return null

  return (
    <section className={styles.conflictRegion} aria-live="polite">
      {conflicts.map((conflict, index) => (
        <article key={`${conflict.label}-${String(index)}`} className={styles.conflictCard}>
          <header className={styles.conflictHeader}>
            <strong>此条已在别处被修改</strong>
            <span className={styles.conflictLabel}>{conflict.label}</span>
          </header>

          <p className={styles.conflictExplain}>
            服务端的版本比你手上的新，所以<strong>没有</strong>覆盖它。请选择保留哪一版。
          </p>

          <ConflictDiff detail={conflict.detail} />

          <div className={styles.conflictActions}>
            <button type="button" className="btn-quiet" onClick={() => onResolve(index)}>
              保留服务端版本
            </button>
            <button type="button" className="btn-primary" onClick={() => onRetry(index)}>
              用我的覆盖
            </button>
          </div>
        </article>
      ))}
    </section>
  )
}

function ConflictDiff({ detail }: { detail: PendingConflict['detail'] }) {
  if (detail.server === null) {
    return (
      <p className={styles.diffMissing}>
        服务端没有给出可对比的版本内容，因此无法展示差异。这一条只能二选一：
        保留服务端版本，或按你的版本重新提交一次。
      </p>
    )
  }

  const parsed = z.union([eventRowSchema, taskRowSchema, goalRowSchema]).safeParse(detail.server)
  if (!parsed.success) {
    // 不硬读、不猜测形状 —— 如实说这一版无法逐字段对比
    return (
      <p className={styles.diffMissing}>
        服务端返回的版本结构与客户端不一致，无法逐字段对比。原始内容：
        <code className={styles.raw}>{JSON.stringify(detail.server)}</code>
      </p>
    )
  }

  const server = parsed.data
  return (
    <dl className={styles.diff}>
      <div className={styles.diffRow}>
        <dt>标题</dt>
        <dd>{server.title}</dd>
      </div>
      <div className={styles.diffRow}>
        <dt>服务端版本时间</dt>
        <dd className="num">{server.updatedAt}</dd>
      </div>
      {detail.clientUpdatedAt !== null && (
        <div className={styles.diffRow}>
          <dt>你手上的版本时间</dt>
          <dd className="num">{detail.clientUpdatedAt}</dd>
        </div>
      )}
      {detail.fields.length > 0 && (
        <div className={styles.diffRow}>
          <dt>不一致的字段</dt>
          <dd>{detail.fields.join('、')}</dd>
        </div>
      )}
    </dl>
  )
}
