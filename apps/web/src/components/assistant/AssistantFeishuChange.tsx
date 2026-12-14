import { useState } from 'react'
import type { AgentFeishuChange } from '@tm/shared/contracts'
import { FormError } from '../Dialog.js'
import styles from '../../pages/AssistantPage.module.css'

const modeLabels = { confirm: '先确认', automatic: '直接添加' } as const

export function AssistantFeishuChange({
  change,
  expired,
  onConfirm,
}: {
  change: AgentFeishuChange
  expired: boolean
  onConfirm: () => Promise<void>
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const action = !change.mode ? '移除订阅' : change.before ? '更改添加方式' : '订阅群'
  const mode = change.mode ? modeLabels[change.mode] : null
  async function confirm() {
    setPending(true)
    setError(null)
    try {
      await onConfirm()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }
  return (
    <section className={styles.results} aria-label={`飞书 · ${action}`}>
      <h3 className={styles.groupHeading}>{change.groupName}</h3>
      <p className={styles.resultMeta}>
        {change.before && mode
          ? `${modeLabels[change.before.mode]} → ${mode}`
          : (mode ?? '移除飞书订阅')}
      </p>
      {error && <FormError message={error} />}
      <div className={styles.resultActions}>
        {change.appliedAt ? (
          <span role="status">{!mode ? '已移除' : change.before ? '已更改' : '已订阅'}</span>
        ) : expired ? (
          <span role="status">方案已失效</span>
        ) : (
          <button
            type="button"
            className="btn-primary"
            disabled={pending}
            onClick={() => void confirm()}
          >
            {pending ? '正在保存…' : change.before && mode ? '确认更改' : action}
          </button>
        )}
      </div>
    </section>
  )
}
