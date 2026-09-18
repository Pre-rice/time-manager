import { useState } from 'react'
import type { GoalRow } from '@tm/shared/contracts'
import { Dialog, Field, FormError, useSubmitState } from './Dialog.js'
import styles from './Dialog.module.css'

/**
 * 新建 / 修改长期目标。
 *
 * 目标只有三样东西：标题、目标值、当前值（`apps/server/src/db/schema.ts` 的 `goals`）。
 * `targetValue` 为空表示「不按数值衡量」—— 只想记一件事做没做。
 */

export interface GoalFormProps {
  mode: 'create' | 'edit'
  editing?: GoalRow
  onSubmit: (values: GoalFormValues) => Promise<boolean>
  onClose: () => void
}

export interface GoalFormValues {
  title: string
  targetValue: number | null
  currentValue: number
  unit: string | null
}

export function GoalForm({ mode, editing, onSubmit, onClose }: GoalFormProps) {
  const [title, setTitle] = useState(editing?.title ?? '')
  const [hasTarget, setHasTarget] = useState(editing?.targetValue != null)
  const [targetValue, setTargetValue] = useState(editing?.targetValue ?? 10)
  const [currentValue, setCurrentValue] = useState(editing?.currentValue ?? 0)
  const [unit, setUnit] = useState(editing?.unit ?? '')
  const [error, setError] = useState<string | null>(null)
  const submit = useSubmitState()

  async function handleSubmit(): Promise<void> {
    if (title.trim().length === 0) {
      setError('标题不能为空。')
      return
    }
    setError(null)
    await submit.run(() =>
      onSubmit({
        title: title.trim(),
        targetValue: hasTarget ? targetValue : null,
        currentValue,
        unit: unit.trim().length === 0 ? null : unit.trim(),
      }),
    )
  }

  return (
    <Dialog
      title={mode === 'create' ? '新建目标' : '修改目标'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-quiet" onClick={onClose} disabled={submit.busy}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleSubmit()}
            disabled={submit.busy}
          >
            {submit.busy ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      <Field label="目标">
        <input
          className="field"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="例如：本学期读完 20 本书"
          autoFocus
        />
      </Field>

      <div className={styles.checkboxRow}>
        <input
          id="has-target"
          type="checkbox"
          checked={hasTarget}
          onChange={(e) => setHasTarget(e.target.checked)}
        />
        <label htmlFor="has-target">按数值衡量</label>
        {!hasTarget && <span className="muted">（不填数值就只是记一件事做没做）</span>}
      </div>

      {hasTarget && (
        <div className={styles.row}>
          <Field label="目标值">
            <input
              className="field"
              type="number"
              min={1}
              value={targetValue}
              onChange={(e) => setTargetValue(Number(e.target.value))}
            />
          </Field>
          <Field label="当前值">
            <input
              className="field"
              type="number"
              min={0}
              value={currentValue}
              onChange={(e) => setCurrentValue(Number(e.target.value))}
            />
          </Field>
          <Field label="单位">
            <input
              className="field"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              placeholder="本 / 道 / 次"
            />
          </Field>
        </div>
      )}

      <FormError message={error ?? submit.error} />
    </Dialog>
  )
}
