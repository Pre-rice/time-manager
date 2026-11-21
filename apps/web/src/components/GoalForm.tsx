import { useId, useState } from 'react'
import type { GoalRow } from '@tm/shared/contracts'
import { parseGoalCount } from '../domain/goals.js'
import { Dialog, emptyToNull, Field, FormError, useSubmitState } from './Dialog.js'
import styles from './GoalForm.module.css'

/**
 * 新建 / 修改长期目标。
 *
 * 计量默认关闭；没有目标值时不虚构独立完成状态。编辑草稿不随后台刷新替换。
 */

export interface GoalFormProps {
  mode: 'create' | 'edit'
  editing?: GoalRow
  pending?: boolean
  submitLabel?: string
  onSubmit: (values: GoalFormValues) => Promise<boolean>
  onClose: () => void
}

export interface GoalFormValues {
  title: string
  description: string | null
  targetValue: number | null
  currentValue: number
  unit: string | null
}

export function GoalForm({
  mode,
  editing,
  pending = false,
  onSubmit,
  onClose,
  submitLabel = '保存',
}: GoalFormProps) {
  const formId = useId()
  const [title, setTitle] = useState(editing?.title ?? '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [hasTarget, setHasTarget] = useState((editing?.targetValue ?? 0) > 0)
  const [targetValue, setTargetValue] = useState(String(editing?.targetValue ?? 10))
  const [currentValue, setCurrentValue] = useState(String(editing?.currentValue ?? 0))
  const [unit, setUnit] = useState(editing?.unit ?? '')
  const [error, setError] = useState<string | null>(null)
  const submit = useSubmitState()
  const busy = submit.busy || pending

  async function handleSubmit(): Promise<void> {
    if (busy) return
    if (title.trim().length === 0) {
      setError('标题不能为空。')
      return
    }
    let target: number | null
    let current: number
    try {
      target = hasTarget ? parseGoalCount(targetValue, '目标值', 1) : null
      current = hasTarget ? parseGoalCount(currentValue, '当前值') : (editing?.currentValue ?? 0)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    setError(null)
    await submit.run(() =>
      onSubmit({
        title: title.trim(),
        description: emptyToNull(description),
        targetValue: target,
        currentValue: current,
        unit: emptyToNull(unit),
      }),
    )
  }

  return (
    <Dialog
      presentation="panel"
      width={416}
      heading="label"
      title={mode === 'create' ? '新建目标' : '修改目标'}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <button type="button" className="btn-quiet" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form={formId} className="btn-primary" disabled={busy}>
            {busy ? '保存中…' : submitLabel}
          </button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void handleSubmit()
        }}
        onChange={() => {
          setError(null)
          submit.reset()
        }}
      >
        <Field label="目标">
          <input
            className="field"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：本学期读完 20 本书"
            autoFocus
            maxLength={500}
            disabled={busy}
          />
        </Field>

        <Field label="说明">
          <textarea
            className="field"
            rows={3}
            maxLength={20_000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            disabled={busy}
          />
        </Field>

        <label className={styles.measure}>
          <input
            type="checkbox"
            checked={hasTarget}
            onChange={(e) => setHasTarget(e.target.checked)}
            disabled={busy}
          />
          <span>按数值衡量</span>
        </label>

        {hasTarget && (
          <>
            <Field label="目标值">
              <input
                className="field"
                type="number"
                min={1}
                max={2_147_483_647}
                step={1}
                value={targetValue}
                onChange={(e) => setTargetValue(e.target.value)}
                disabled={busy}
              />
            </Field>
            <Field label="当前值">
              <input
                className="field"
                type="number"
                min={0}
                max={2_147_483_647}
                step={1}
                value={currentValue}
                onChange={(e) => setCurrentValue(e.target.value)}
                disabled={busy}
              />
            </Field>
            <Field label="单位">
              <input
                className="field"
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="本 / 道 / 次"
                maxLength={32}
                disabled={busy}
              />
            </Field>
          </>
        )}

        <FormError message={error ?? submit.error} />
      </form>
    </Dialog>
  )
}
