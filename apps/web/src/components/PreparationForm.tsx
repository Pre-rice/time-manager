import { useState } from 'react'
import type { EventOccurrence } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { Dialog, Field, FormError, useSubmitState } from './Dialog.js'
import styles from './Dialog.module.css'

/**
 * 给一个日程加准备时段。
 *
 * ## 三条已定案的规则都体现在这里
 *
 * 1. **准备时段按它自己的时间排**，不强制贴在父前面（C3）。想「考前一周复习」
 *    就排那天，想「考前一小时抱佛脚」就排在考试前 —— 位置由时间决定，语义才完整。
 * 2. **全天日程也能加准备时段**（C4，用户已明确）。所以这里不检查父是不是全天。
 * 3. **准备时段不能为自己再加准备** —— 调用方不给出这个入口（契约里准备时段
 *    不能有子，因为 `parent_event_id` 只能指向一条非准备记录）。
 *
 * 这个表单**不提供类型选择**：类型固定为 `preparation`，且父引用由调用方带上。
 * 这样你就造不出「孤立的准备日程」—— 那正是旧项目栽的跟头。
 */

export interface PreparationFormProps {
  clock: Clock
  parent: EventOccurrence
  onSubmit: (values: { title: string; startAt: string; durationMin: number }) => Promise<boolean>
  onClose: () => void
}

export function PreparationForm({ clock, parent, onSubmit, onClose }: PreparationFormProps) {
  const parentStart = new Date(parent.startAt)
  const [title, setTitle] = useState(`准备：${parent.title}`)
  // 缺省排在父**前一天**同一时刻 —— 这是最常见的用法，但用户可以随便改
  const [date, setDate] = useState(() => {
    const d = new Date(parentStart.getTime() - 24 * 60 * 60 * 1000)
    return clock.businessDate(d)
  })
  const [time, setTime] = useState(() => clock.formatTime(parentStart))
  const [durationMin, setDurationMin] = useState(60)
  const [error, setError] = useState<string | null>(null)
  const submit = useSubmitState()

  async function handleSubmit(): Promise<void> {
    if (title.trim().length === 0) {
      setError('标题不能为空。')
      return
    }
    setError(null)

    const [h, m] = time.split(':').map(Number)
    if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) {
      setError(`时间格式不对：${time}`)
      return
    }
    if (!Number.isFinite(durationMin) || durationMin <= 0) {
      setError('时长必须大于 0 分钟。')
      return
    }

    let startAt: string
    try {
      startAt = clock.fromBusinessDateTime(date, h * 60 + m).toISOString()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }

    await submit.run(() => onSubmit({ title: title.trim(), startAt, durationMin }))
  }

  return (
    <Dialog
      title={`为《${parent.title}》加准备时段`}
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
      <p className="muted">
        准备时段按<strong>它自己的时间</strong>排，不强制贴在考试前面。想考前一周复习就排那天，
        想考前一小时抱佛脚就排在那天考试前。
      </p>

      <Field label="标题">
        <input
          className="field"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          autoFocus
        />
      </Field>

      <div className={styles.row}>
        <Field label="日期">
          <input
            className="field"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </Field>
        <Field label="开始时间">
          <input
            className="field"
            type="time"
            value={time}
            onChange={(e) => setTime(e.target.value)}
          />
        </Field>
      </div>

      <Field label="时长（分钟）">
        <input
          className="field"
          type="number"
          min={5}
          step={5}
          value={durationMin}
          onChange={(e) => setDurationMin(Number(e.target.value))}
        />
      </Field>

      <FormError message={error ?? submit.error} />
    </Dialog>
  )
}
