import { useState } from 'react'
import type { Clock } from '../domain/time.js'
import { Dialog, FormError } from './Dialog.js'
import styles from './AiExtract.module.css'

/**
 * AI 提取确认界面。
 *
 * ## 三条**用户原话**级别的约束（`docs/视图与交互设计.md` §4.3）
 *
 * 1. **必须逐条确认，不做「一键全部添加」** —— 这是用户的原话，按原话执行。
 *    所以在日程这一类上**没有**批量按钮；待办可以批量（D4 已定案）。
 * 2. **失败不是死路**：失败时展示模型吐出来的**原始内容** + 「重试」+「手动录入」，
 *    且**把用户输入的原话带过去**，不让用户重敲一遍。
 * 3. **AI 没识别出的时间显示为空并高亮**，不替它填猜测值。
 *
 * ## P1 的状态
 *
 * 提取本身**还没接真模型**（那是 P3）。这里展示的是**假数据**，且界面明确标注。
 * 之所以现在就把确认界面做出来：它是「AI 提取」这条链路上唯一需要用户决策的环节，
 * 交互定不下来，P3 接模型时就要返工。
 */

export interface AiExtractPanelProps {
  clock: Clock
  /** 用户输入的原文（失败时要带过去，不让用户重敲） */
  rawText: string
  onClose: () => void
  /** 确认添加若干条（逐条确认后调用） */
  onConfirm: (items: ConfirmedItem[]) => Promise<boolean>
}

export type ConfirmedItem =
  | { kind: 'event'; title: string; startAt: string | null; durationMin: number | null }
  | { kind: 'task'; title: string; deadline: string | null }

type Phase =
  | { kind: 'analysing' }
  | { kind: 'failed'; raw: string; message: string }
  | { kind: 'ready'; items: DraftItem[] }

interface DraftItem {
  id: string
  /** 用户可以在这两者之间切换（§4.3：每张卡片可切换日程/待办） */
  kind: 'event' | 'task'
  title: string
  /** 字符串形式，直接绑输入框。空串表示「AI 没识别出时间」——**要显示为空并高亮** */
  date: string
  time: string
  durationMin: string
  /** AI 是否给出了时间。没给就高亮，不替它填 */
  timeMissing: boolean
  /** 逐条确认的勾选状态 */
  accepted: boolean
}

export function AiExtractPanel({ clock, rawText, onClose, onConfirm }: AiExtractPanelProps) {
  const [phase, setPhase] = useState<Phase>(() => ({
    kind: 'ready',
    items: DEMO_ITEMS(clock),
  }))
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const accepted = phase.kind === 'ready' ? phase.items.filter((i) => i.accepted) : []

  async function confirm(): Promise<void> {
    if (phase.kind !== 'ready') return
    setSubmitting(true)
    setError(null)

    const items: ConfirmedItem[] = []
    for (const item of accepted) {
      try {
        if (item.kind === 'task') {
          const deadline = parseWallClock(clock, item.date, item.time)
          items.push({ kind: 'task', title: item.title, deadline })
        } else {
          const startAt = parseWallClock(clock, item.date, item.time)
          items.push({
            kind: 'event',
            title: item.title,
            startAt,
            durationMin: item.durationMin.length === 0 ? null : Number(item.durationMin),
          })
        }
      } catch (cause) {
        setError(
          `「${item.title}」的时间填得不对：${cause instanceof Error ? cause.message : String(cause)}`,
        )
        setSubmitting(false)
        return
      }
    }

    try {
      const ok = await onConfirm(items)
      if (!ok) setError('提交没有成功，具体原因见页面顶部提示。')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog title="AI 提取结果（演示数据）" onClose={onClose}>
      <p className={styles.notice}>
        ⚠️ 这一版的提取结果<strong>是写死的演示数据</strong>，还没有接真实模型（那是 P3）。
        确认界面本身是真的，接上模型后只需要换数据来源。
      </p>

      {phase.kind === 'analysing' && <p className="muted">正在分析…</p>}

      {phase.kind === 'failed' && (
        <div className={styles.failure} role="alert">
          <strong>提取失败</strong>
          <p className={styles.failureMessage}>{phase.message}</p>
          <details open>
            <summary>模型吐出来的原始内容</summary>
            {/* 原始内容原样展示，**不概括、不改写** */}
            <pre className={styles.raw}>{phase.raw}</pre>
          </details>
          <div className={styles.failureActions}>
            <button
              type="button"
              className="btn-primary"
              onClick={() => setPhase({ kind: 'analysing' })}
            >
              重试
            </button>
            <button
              type="button"
              className="btn-quiet"
              onClick={() => setPhase({ kind: 'ready', items: [] })}
            >
              手动录入
            </button>
          </div>
          <p className="muted">
            手动录入时下面会带着你刚才输入的原话，不用重敲一遍：
            <br />
            <q>{rawText}</q>
          </p>
        </div>
      )}

      {phase.kind === 'ready' && (
        <>
          <p className={styles.hint}>
            共识别出 {phase.items.length} 条。<strong>逐条</strong>确认，不做一键全部添加。
            没识别出时间的条目<strong>留空并高亮</strong>，需要你自己填。
          </p>

          <ul className={styles.list}>
            {phase.items.map((item) => (
              <li key={item.id} className={styles.item}>
                <div className={styles.itemHead}>
                  <input
                    type="checkbox"
                    checked={item.accepted}
                    onChange={(e) =>
                      setPhase({
                        kind: 'ready',
                        items: phase.items.map((i) =>
                          i.id === item.id ? { ...i, accepted: e.target.checked } : i,
                        ),
                      })
                    }
                    aria-label={`接受「${item.title}」`}
                  />
                  <input
                    className="field"
                    value={item.title}
                    onChange={(e) =>
                      setPhase({
                        kind: 'ready',
                        items: phase.items.map((i) =>
                          i.id === item.id ? { ...i, title: e.target.value } : i,
                        ),
                      })
                    }
                  />
                  {/* 日程 / 待办 可切换 */}
                  <div className={styles.kindSwitch}>
                    {(['event', 'task'] as const).map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        className={item.kind === kind ? styles.kindActive : styles.kind}
                        onClick={() =>
                          setPhase({
                            kind: 'ready',
                            items: phase.items.map((i) => (i.id === item.id ? { ...i, kind } : i)),
                          })
                        }
                      >
                        {kind === 'event' ? '日程' : '待办'}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={styles.itemFields}>
                  <label className={styles.smallField}>
                    <span>日期</span>
                    <input
                      className={item.timeMissing ? styles.missingInput : 'field'}
                      type="date"
                      value={item.date}
                      onChange={(e) =>
                        setPhase({
                          kind: 'ready',
                          items: phase.items.map((i) =>
                            i.id === item.id
                              ? { ...i, date: e.target.value, timeMissing: false }
                              : i,
                          ),
                        })
                      }
                    />
                  </label>
                  <label className={styles.smallField}>
                    <span>时间</span>
                    <input
                      className={item.timeMissing ? styles.missingInput : 'field'}
                      type="time"
                      value={item.time}
                      onChange={(e) =>
                        setPhase({
                          kind: 'ready',
                          items: phase.items.map((i) =>
                            i.id === item.id
                              ? { ...i, time: e.target.value, timeMissing: false }
                              : i,
                          ),
                        })
                      }
                    />
                  </label>
                  {item.kind === 'event' && (
                    <label className={styles.smallField}>
                      <span>时长（分钟）</span>
                      <input
                        className="field"
                        type="number"
                        min={5}
                        step={5}
                        value={item.durationMin}
                        onChange={(e) =>
                          setPhase({
                            kind: 'ready',
                            items: phase.items.map((i) =>
                              i.id === item.id ? { ...i, durationMin: e.target.value } : i,
                            ),
                          })
                        }
                      />
                    </label>
                  )}
                </div>

                {item.timeMissing && (
                  <p className={styles.missingHint}>
                    模型没给出时间。<strong>没有</strong>替它猜一个 —— 请自己填，或取消勾选这一条。
                  </p>
                )}
              </li>
            ))}
          </ul>

          <FormError message={error} />

          <div className={styles.actions}>
            <span className="muted">已勾选 {accepted.length} 条</span>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void confirm()}
              disabled={submitting || accepted.length === 0}
            >
              {submitting ? '添加中…' : `确认添加 ${String(accepted.length)} 条`}
            </button>
          </div>
        </>
      )}
    </Dialog>
  )
}

function parseWallClock(clock: Clock, date: string, time: string): string | null {
  if (date.length === 0 || time.length === 0) return null
  const [h, m] = time.split(':').map(Number)
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) {
    throw new Error(`时间格式不对：${time}`)
  }
  return clock.fromBusinessDateTime(date, h * 60 + m).toISOString()
}

/**
 * 演示用的提取结果 —— **刻意包含一条没有时间的**，好让「留空并高亮」这条规则
 * 在演示时真的能被看到（否则那段界面永远走不到）。
 */
function DEMO_ITEMS(clock: Clock): DraftItem[] {
  const today = clock.businessDate(new Date())
  const tomorrow = new Date(clock.fromBusinessDateTime(today, 12 * 60).getTime() + 86_400_000)
  return [
    {
      id: 'ai-1',
      kind: 'event',
      title: '和小李开会讨论项目（演示）',
      date: today,
      time: '15:00',
      durationMin: '60',
      timeMissing: false,
      accepted: true,
    },
    {
      id: 'ai-2',
      kind: 'task',
      title: '买牛奶（演示）',
      date: '',
      time: '',
      durationMin: '',
      // AI 没识别出时间 —— 显示为空并高亮，**不替它填**
      timeMissing: true,
      accepted: true,
    },
    {
      id: 'ai-3',
      kind: 'event',
      title: '交报告（演示·只给了日期）',
      date: clock.businessDate(tomorrow),
      time: '',
      durationMin: '',
      timeMissing: true,
      accepted: false,
    },
  ]
}
