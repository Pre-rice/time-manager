import { useState } from 'react'
import type { SchoolIntakeCard } from '@tm/shared/contracts'
import { FormError } from '../Dialog.js'
import styles from '../../pages/AssistantPage.module.css'

const kinds = { course: '课表', exam: '考试', paper: '论文' }
const modes = { automatic: '直接录入', confirm: '先确认' }

export function AssistantSchoolIntake({
  card,
  superseded,
  onConfirm,
}: {
  card: SchoolIntakeCard
  superseded: boolean
  onConfirm: () => Promise<void>
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const policy = card.type === 'policy'
  const mode = policy ? card.mode : null
  const title = policy
    ? card.before.map(({ kind }) => kinds[kind]).join('、') + '录入方式'
    : kinds[card.kind] + '安排'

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
    <section className={styles.results} aria-label={title}>
      <h3 className={styles.groupHeading}>{title}</h3>
      {policy ? (
        <p className={styles.resultMeta}>
          {typeof mode === 'string'
            ? modes[mode]
            : mode &&
              card.before.map(({ kind }) => `${kinds[kind]}${modes[mode[kind]]}`).join('，')}
        </p>
      ) : (
        <>
          <p className={styles.resultMeta}>{card.semesterName}</p>
          <ul>
            {card.entries.map(({ title: entryTitle, detail, removed }, index) => (
              <li key={index}>
                {entryTitle} · {removed ? '教务已不再列出' : detail}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && <FormError message={error} />}
      <div className={styles.resultActions}>
        {card.appliedAt ? (
          <span role="status">{policy ? '已更改' : '已确认'}</span>
        ) : superseded || (!policy && card.expired) ? (
          <span role="status">方案已失效</span>
        ) : (
          <button
            type="button"
            className="btn-primary"
            disabled={pending}
            onClick={() => void confirm()}
          >
            {pending ? '正在保存…' : policy ? '确认更改' : '确认安排'}
          </button>
        )}
      </div>
    </section>
  )
}
