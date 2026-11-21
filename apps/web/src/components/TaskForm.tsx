import { useState } from 'react'
import type { TaskRow } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { Dialog, emptyToNull, Field, FormError, useSubmitState } from './Dialog.js'
import styles from './Dialog.module.css'

/**
 * 新建 / 修改待办。
 *
 * ## 一条关键的产品决定（`docs/视图与交互设计.md` §4.2）
 *
 * > ① 只敲标题就能存（默认不设 DDL）—— **这是默认路径，最少操作**
 * > ③ **重要标记在列表里长按/右键设，不放进表单**（表单越短，添加越快）
 *
 * 所以这个表单默认只有一个输入框。DDL 是**折叠**的，重要标记**不在表单里**
 * （在列表行上直接切换）。
 */

export interface TaskFormProps {
  presentation?: 'modal' | 'panel' | undefined
  submitLabel?: string
  clock: Clock
  mode: 'create' | 'edit'
  editing?: TaskRow
  onSubmit: (values: TaskFormValues) => Promise<boolean>
  onClose: () => void
}

export interface TaskFormValues {
  title: string
  description: string | null
  /** UTC ISO；`null` = 没有 DDL */
  deadline: string | null
  /** 地点。**可选填**，空输入存 `null`（不是空字符串） */
  location: string | null
}

export function TaskForm({
  clock,
  mode,
  editing,
  onSubmit,
  onClose,
  presentation,
  submitLabel = '保存',
}: TaskFormProps) {
  const [title, setTitle] = useState(editing?.title ?? '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [hasDeadline, setHasDeadline] = useState(editing?.deadline != null)
  const [deadlineDate, setDeadlineDate] = useState(() =>
    editing?.deadline != null
      ? clock.businessDate(new Date(editing.deadline))
      : clock.businessDate(new Date()),
  )
  const [deadlineTime, setDeadlineTime] = useState(() =>
    editing?.deadline != null ? clock.formatTime(new Date(editing.deadline)) : '18:00',
  )
  const [location, setLocation] = useState(editing?.location ?? '')
  const [error, setError] = useState<string | null>(null)
  const submit = useSubmitState()

  async function handleSubmit(): Promise<void> {
    if (title.trim().length === 0) {
      setError('标题不能为空。')
      return
    }
    setError(null)

    let deadline: string | null = null
    if (hasDeadline) {
      const [h, m] = deadlineTime.split(':').map(Number)
      if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) {
        setError(`截止时间格式不对：${deadlineTime}`)
        return
      }
      try {
        deadline = clock.fromBusinessDateTime(deadlineDate, h * 60 + m).toISOString()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        return
      }
    }

    await submit.run(() =>
      onSubmit({
        title: title.trim(),
        description: description.trim().length === 0 ? null : description,
        deadline,
        location: emptyToNull(location),
      }),
    )
  }

  return (
    <Dialog
      presentation={presentation}
      width={presentation === 'panel' ? 416 : 460}
      title={mode === 'create' ? '新建待办' : '修改待办'}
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
            {submit.busy ? '保存中…' : submitLabel}
          </button>
        </>
      }
    >
      {/* 默认路径：只敲标题就能存 */}
      <Field label="要做什么">
        <input
          className="field"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="只敲标题就能存"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSubmit()
          }}
        />
      </Field>

      <div className={styles.checkboxRow}>
        <input
          id="has-deadline"
          type="checkbox"
          checked={hasDeadline}
          onChange={(e) => setHasDeadline(e.target.checked)}
        />
        <label htmlFor="has-deadline">加截止时间</label>
        {!hasDeadline && (
          <span className="muted">（没有截止时间的待办不进日历，只出现在列表里）</span>
        )}
      </div>

      {hasDeadline && (
        <div className={styles.row}>
          <Field label="日期">
            <input
              className="field"
              type="date"
              value={deadlineDate}
              onChange={(e) => setDeadlineDate(e.target.value)}
            />
          </Field>
          <Field label="时间">
            <input
              className="field"
              type="time"
              value={deadlineTime}
              onChange={(e) => setDeadlineTime(e.target.value)}
            />
          </Field>
        </div>
      )}

      {/* 地点：**可选填**，不折进「更多」—— 与日程表单同一条摆放约定：
          排在时间（DDL）之后、备注之前 */}
      <Field label="地点（可空）">
        <input
          className="field"
          value={location}
          onChange={(e) => setLocation(e.target.value)}
          placeholder="如：理科图书馆 B1"
        />
      </Field>

      <Field label="备注（可空）">
        <textarea
          className="field"
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>

      <FormError message={error ?? submit.error} />
    </Dialog>
  )
}
