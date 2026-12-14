import type { ReactNode } from 'react'
import styles from './SettingsPage.module.css'

export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-label={title}>
      <h2 className={`section-title ${styles.sectionTitle}`}>{title}</h2>
      <div className={styles.rows}>{children}</div>
    </section>
  )
}

export function SettingsRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <div className={styles.rowValue}>{children}</div>
    </div>
  )
}
