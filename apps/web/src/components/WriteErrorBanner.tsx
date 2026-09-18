import styles from './Banners.module.css'

/**
 * 写操作失败提示 —— `docs/drafts/客户端主干与鉴权设计.md` §三 **规则 6** 的落点。
 *
 * > 规则 6：失败回滚要可见。乐观更新失败时**撤销界面上的乐观结果**，
 * > 并明确提示失败原因（不是静默回退）。
 *
 * 「撤销」由 `queryClient` 做（回滚快照），这里负责**可见 + 有原因**。
 * 旧项目的反面正是「静默回退」：界面上的改动自己变回去了，用户不知道发生了什么。
 */

export interface WriteErrorBannerProps {
  errors: readonly { id: string; message: string }[]
  onDismiss: (id: string) => void
}

export function WriteErrorBanner({ errors, onDismiss }: WriteErrorBannerProps) {
  if (errors.length === 0) return null

  return (
    <section className={styles.errorRegion} aria-live="assertive">
      {errors.map((error) => (
        <div key={error.id} className={styles.errorCard} role="alert">
          <div className={styles.errorText}>
            <strong>这次改动没保存成功，界面上的改动已撤回。</strong>
            <span className={styles.errorReason}>{error.message}</span>
          </div>
          <button type="button" className="btn-plain" onClick={() => onDismiss(error.id)}>
            知道了
          </button>
        </div>
      ))}
    </section>
  )
}
