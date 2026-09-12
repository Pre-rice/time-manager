import { useState } from 'react'
import type { EventOccurrence, EventType } from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { weekdayShort } from '../domain/time.js'
import { TYPE_COLOR_VAR, TYPE_LABEL } from '../styles/tokens.js'
import { Dialog, Field, FormError, useSubmitState } from './Dialog.js'
import styles from './Dialog.module.css'

/**
 * 新建 / 修改日程。
 *
 * ## 三条产品决定都体现在这里（`docs/视图与交互设计.md` §4.1）
 *
 * 1. **不提供「准备」类型给用户手动选** —— 准备时段只能由「父 + 加准备时段」
 *    产生。契约本身就要求准备时段必须有父，这样你就造不出孤立的准备日程。
 * 2. **重复规则给 5 个预设 + 自定义里的「按周次」**（D1）—— 核心场景是课表，
 *    「第 3–16 周，每周二 3-4 节」比「每个工作日」更解决真问题。
 * 3. **点今天 = 下一个整点 +1 小时；点别的日子 = 那天 09:00**（§4.1）。
 *
 * ## 刻意不做的事
 *
 * - **不给「加考前准备」一键按钮**（C5，用户已明确）：考试与普通日程的创建流程完全一致。
 * - **不允许改类型**：契约里 `type` 不可通过接口修改。
 */

export interface EventFormProps {
  clock: Clock
  mode: 'create' | 'edit'
  /** 新建时的缺省日期（业务日期串） */
  defaultDate: string
  /** 修改时的原记录 */
  editing?: EventOccurrence
  onSubmit: (values: EventFormValues) => Promise<boolean>
  onClose: () => void
}

export interface EventFormValues {
  title: string
  type: EventType
  isAllDay: boolean
  isImportant: boolean
  /** UTC ISO */
  startAt: string
  durationMin: number
  rrule: string | null
}

export function EventForm({
  clock,
  mode,
  defaultDate,
  editing,
  onSubmit,
  onClose,
}: EventFormProps) {
  const initial = useInitialValues(clock, defaultDate, editing)
  const [title, setTitle] = useState(initial.title)
  const [type, setType] = useState<EventType>(initial.type)
  const [isAllDay, setIsAllDay] = useState(initial.isAllDay)
  const [isImportant, setIsImportant] = useState(initial.isImportant)
  const [date, setDate] = useState(initial.date)
  const [startTime, setStartTime] = useState(initial.startTime)
  const [durationMin, setDurationMin] = useState(initial.durationMin)
  const [repeat, setRepeat] = useState<RepeatKind>(initial.repeat)
  const [weekFrom, setWeekFrom] = useState(1)
  const [weekTo, setWeekTo] = useState(16)
  const [error, setError] = useState<string | null>(null)
  const submit = useSubmitState()

  async function handleSubmit(): Promise<void> {
    if (title.trim().length === 0) {
      setError('标题不能为空。')
      return
    }
    setError(null)

    let startAt: string
    let minutes: number
    try {
      startAt = isAllDay
        ? clock.fromBusinessDateTime(date, 0).toISOString()
        : clock.fromBusinessDateTime(date, parseTime(startTime)).toISOString()
      minutes = isAllDay ? 1440 : durationMin
    } catch (cause) {
      // 该日钟面时刻不存在（DST 跳变）时如实报错，**不替用户猜一个时刻**
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }

    const rrule = buildRrule(repeat, date, weekFrom, weekTo)

    await submit.run(() =>
      onSubmit({ title: title.trim(), type, isAllDay, isImportant, startAt, durationMin: minutes, rrule }),
    )
  }

  return (
    <Dialog
      title={mode === 'create' ? '新建日程' : '修改日程'}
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
      <Field label="标题">
        <input
          className="field"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="做什么"
          autoFocus
        />
      </Field>

      {/* 类型只有三个：**没有「准备」** —— 准备时段只能由父日程创建 */}
      <Field label="类型">
        <div className={styles.choiceGroup}>
          {(['event', 'class', 'exam'] as const).map((t) => (
            <button
              key={t}
              type="button"
              className={t === type ? styles.choiceActive : styles.choice}
              onClick={() => setType(t)}
              disabled={mode === 'edit'}
              title={mode === 'edit' ? '类型不可修改（改了会造出没有父的准备时段）' : undefined}
            >
              <span className={styles.choiceType}>
                <span className={styles.typeDot} style={{ background: TYPE_COLOR_VAR[t] }} />
                {TYPE_LABEL[t]}
              </span>
            </button>
          ))}
        </div>
      </Field>

      <div className={styles.checkboxRow}>
        <input
          id="all-day"
          type="checkbox"
          checked={isAllDay}
          onChange={(e) => setIsAllDay(e.target.checked)}
        />
        <label htmlFor="all-day">全天</label>
        {isAllDay && <span className="muted">（全天的时长固定为一整天）</span>}
      </div>

      <div className={styles.checkboxRow}>
        <input
          id="important"
          type="checkbox"
          checked={isImportant}
          onChange={(e) => setIsImportant(e.target.checked)}
        />
        <label htmlFor="important">重点</label>
      </div>

      <Field label="日期">
        <input
          className="field"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
      </Field>

      {!isAllDay && (
        <div className={styles.row}>
          <Field label="开始时间">
            <input
              className="field"
              type="time"
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </Field>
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
        </div>
      )}

      {/* 重复：5 个预设 + 「按周次」 */}
      <Field
        label="重复"
        hint="选「按周次」可以表达课表的「第 3–16 周」，周次不连续时用顿号分开（如 1-8、10-16）"
      >
        <div className={styles.choiceGroup}>
          {REPEAT_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              className={option.key === repeat ? styles.choiceActive : styles.choice}
              onClick={() => setRepeat(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </Field>

      {repeat === 'weeks' && (
        <div className={styles.row}>
          <Field label="从第几周">
            <input
              className="field"
              type="number"
              min={1}
              max={30}
              value={weekFrom}
              onChange={(e) => setWeekFrom(Number(e.target.value))}
            />
          </Field>
          <Field label="到第几周">
            <input
              className="field"
              type="number"
              min={1}
              max={30}
              value={weekTo}
              onChange={(e) => setWeekTo(Number(e.target.value))}
            />
          </Field>
        </div>
      )}

      {repeat === 'weeks' && (
        <p className="muted">
          按日期 {weekdayShort(date)} 每周重复，共 {Math.max(0, weekTo - weekFrom + 1)} 次。
          <br />
          ⚠️ 目前只能在连续周次内重复。若某几周停课（周次不连续），请在保存后逐条删除那几周
          —— 这一版的表单还不支持直接填「1-8、10-16」。
        </p>
      )}

      <FormError message={error ?? submit.error} />
    </Dialog>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

type RepeatKind = 'none' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'weeks'

const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

const REPEAT_OPTIONS: { key: RepeatKind; label: string }[] = [
  { key: 'none', label: '不重复' },
  { key: 'daily', label: '每天' },
  { key: 'weekly', label: '每周' },
  { key: 'biweekly', label: '每两周' },
  { key: 'monthly', label: '每月' },
  { key: 'weeks', label: '按周次' },
]

/**
 * 生成 RRULE。
 *
 * ⚠️ **只写规则部分，不写 `DTSTART`** —— 这是 P1 冻结的契约
 * （`DTSTART` 与 `startAt`/`tzid` 是同一件事的两种表示，存两份必然漂移）。
 * 展开时由 `@tm/shared/recurrence` 现场拼 `DTSTART`。
 *
 * @param isoDate 业务日期串。**必须用业务日期算星期**，不能用 `Date` 对象的
 *                `getUTCDay()` —— 业务日期的星期与运行环境时区、与 UTC 都可能差一天。
 */
export function buildRrule(
  kind: RepeatKind,
  isoDate: string,
  weekFrom: number,
  weekTo: number,
): string | null {
  switch (kind) {
    case 'none':
      return null
    case 'daily':
      return 'FREQ=DAILY'
    case 'weekly':
      return `FREQ=WEEKLY;BYDAY=${weekdayCodeFor(isoDate)}`
    case 'biweekly':
      return `FREQ=WEEKLY;INTERVAL=2;BYDAY=${weekdayCodeFor(isoDate)}`
    case 'monthly':
      return 'FREQ=MONTHLY'
    case 'weeks':
      return weeksRrule(isoDate, weekFrom, weekTo)
  }
}

/**
 * 「按周次」→ RRULE。首发在第 `weekFrom` 周，覆盖到第 `weekTo` 周，共 `weekTo - weekFrom + 1` 次。
 *
 * 例：第 3–16 周、周二 → `FREQ=WEEKLY;BYDAY=TU;COUNT=14`
 */
export function weeksRrule(isoDate: string, weekFrom: number, weekTo: number): string {
  const count = weekTo - weekFrom + 1
  if (count <= 0) {
    throw new Error(`周次区间不成立：第 ${String(weekFrom)}–${String(weekTo)} 周`)
  }
  return `FREQ=WEEKLY;BYDAY=${weekdayCodeFor(isoDate)};COUNT=${String(count)}`
}

/**
 * 从**业务日期串**取星期码 —— 用日期串而不是 `Date` 对象：
 * 业务日期的星期与运行环境时区无关，日期串是最可靠的来源。
 */
export function weekdayCodeFor(isoDate: string): string {
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay()
  return WEEKDAY_CODES[dow] ?? 'MO'
}

function parseTime(value: string): number {
  const [h, m] = value.split(':').map(Number)
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) {
    throw new Error(`时间格式不对：${value}`)
  }
  return h * 60 + m
}

function useInitialValues(
  clock: Clock,
  defaultDate: string,
  editing: EventOccurrence | undefined,
): {
  title: string
  type: EventType
  isAllDay: boolean
  isImportant: boolean
  date: string
  startTime: string
  durationMin: number
  repeat: RepeatKind
} {
  if (editing !== undefined) {
    const start = new Date(editing.startAt)
    const wall = clock.zone.toBusinessDateTime(start)
    return {
      title: editing.title,
      // 准备时段不会走到这个表单（详情页没有「修改类型」入口，且加准备时段走另一个表单）
      type: editing.type === 'preparation' ? 'event' : editing.type,
      isAllDay: editing.isAllDay,
      isImportant: editing.isImportant,
      date: clock.businessDate(start),
      startTime: `${String(wall.hour).padStart(2, '0')}:${String(wall.minute).padStart(2, '0')}`,
      durationMin: editing.durationMin,
      repeat: 'none',
    }
  }

  // 新建的缺省时间：点别的日子 = 那天 09:00；
  // 「点今天 = 下一个整点」由调用方把 defaultDate 设为今天并用 nextHourStartTime 传入
  return {
    title: '',
    type: 'event',
    isAllDay: false,
    isImportant: false,
    date: defaultDate,
    startTime: '09:00',
    durationMin: 60,
    repeat: 'none',
  }
}

/**
 * 「点今天 = 下一个整点 +1 小时」的缺省时刻（§4.1）。
 *
 * 导出是为了让「今天」页在打开新建表单时先用它设初值 ——
 * 这条规则属于产品行为，写在组件里而不是调用方，避免两处各写一遍。
 */
export function nextHourWindow(now: Date, clock: Clock): { startTime: string; durationMin: number } {
  const wall = clock.zone.toBusinessDateTime(now)
  const nextHour = wall.hour + 1
  if (nextHour >= 24) return { startTime: '23:00', durationMin: 60 }
  return { startTime: `${String(nextHour).padStart(2, '0')}:00`, durationMin: 60 }
}
