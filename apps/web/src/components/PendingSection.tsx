import { useState } from 'react'
import styles from './PendingSection.module.css'

/**
 * 「待确认」折叠区 —— **今天页最前面的一块**，不是一个独立栏目。
 *
 * ## 用户的原话
 *
 * > 待确认不要成为一个栏目，而要直接展示在「今天」的最前面，默认折叠，
 * > 可以点击展开并确认。
 *
 * 所以：从主导航里去掉独立页，改成今天页顶部一个**默认折叠**的条。
 * 有内容时它在最上面（那是最需要立刻处理的事），没有内容时**整块不出现** ——
 * 一块总是显示「没有待确认条目」的常驻区域只会占地方。
 *
 * ## 折叠 ≠ 隐藏
 *
 * 折叠标题上带**条数**，所以即使不展开也知道有几条等着。这是「可见性」
 * 与「不打扰」之间的折中：它不占视线，但藏不住。
 *
 * ## P1 的状态：**整块是假数据**
 *
 * `pending_items` 表已建好（见 `apps/server/src/db/schema.ts`），但飞书接入属 P3。
 * 这里把交互做出来（逐条二选一、忽略的保留在「已处理」折叠区不删），
 * 数据明说是演示数据 —— 那行提示就在块内，不藏。
 */

type Decision = 'pending' | 'confirmed' | 'rejected'

interface PendingItem {
  id: string
  /** 来源原文 —— 用户据此判断，**不能只给 AI 的结论** */
  rawText: string
  summary: string
  kind: 'event' | 'task'
  /** AI 提取的时刻；`null` = 没识别出来 */
  when: string | null
  decision: Decision
}

const DEMO: PendingItem[] = [
  {
    id: 'p1',
    rawText: '周五下午三点和小李在六教碰一下项目的事，大概一小时',
    summary: '和小李碰项目（演示）',
    kind: 'event',
    when: '周五 15:00（1 小时）',
    decision: 'pending',
  },
  {
    id: 'p2',
    rawText: '记得买牛奶',
    summary: '买牛奶（演示）',
    kind: 'task',
    when: null,
    decision: 'pending',
  },
  {
    id: 'p3',
    rawText: '下周三之前把报告交上去',
    summary: '交报告（演示）',
    kind: 'task',
    when: '下周三',
    decision: 'pending',
  },
]

export function PendingSection() {
  const [items, setItems] = useState<PendingItem[]>(DEMO)
  const [open, setOpen] = useState(false)
  const [showHandled, setShowHandled] = useState(false)

  const pending = items.filter((i) => i.decision === 'pending')
  const handled = items.filter((i) => i.decision !== 'pending')

  // 没有待确认的东西时**整块不出现** —— 一块常驻的「没有待确认条目」只是占地方
  if (items.length === 0) return null

  function decide(id: string, decision: Decision): void {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, decision } : item)))
  }

  return (
    <section className={styles.section} data-open={open} aria-label="待确认">
      <button
        type="button"
        className={styles.head}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {/* 同一个字形 + CSS 旋转：换成 `▾` 是换字符，**不会有过渡** */}
        <span className={styles.caret} aria-hidden="true">
          ▸
        </span>
        <span className={styles.headLabel}>待确认</span>
        {pending.length > 0 && <span className="badge-count">{pending.length}</span>}
        <span className={styles.headHint}>
          {pending.length === 0 ? '都已处理' : '点开逐条确认'}
        </span>
      </button>

      {open && (
        <div className={styles.body}>
          <p className={styles.notice}>
            演示数据。飞书机器人与 AI 提取在 P3 接入（`pending_items` 表已在 P0 建好）。
          </p>
          {pending.length === 0 ? (
            <p className="muted">没有待确认的条目。</p>
          ) : (
            <ul className={styles.list}>
              {pending.map((item) => (
                <li key={item.id} className={styles.item}>
                  {/* 来源原文放在最上面：用户要据此判断，只给 AI 的结论是不够的 */}
                  <p className={styles.raw}>
                    <span className={styles.rawLabel}>来源原文</span>
                    <q>{item.rawText}</q>
                  </p>

                  <dl className={styles.extract}>
                    <div className={styles.extractRow}>
                      <dt>识别为</dt>
                      <dd>{item.summary}</dd>
                    </div>
                    <div className={styles.extractRow}>
                      <dt>类型</dt>
                      <dd>{item.kind === 'event' ? '日程' : '待办'}</dd>
                    </div>
                    <div className={styles.extractRow}>
                      <dt>时间</dt>
                      <dd>
                        {item.when === null ? (
                          // 没识别出来就**显示为空并高亮**，不替它填猜测值
                          <span className={styles.missing}>未识别出时间</span>
                        ) : (
                          item.when
                        )}
                      </dd>
                    </div>
                  </dl>

                  <div className={styles.actions}>
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => decide(item.id, 'confirmed')}
                    >
                      确认添加
                    </button>
                    <button
                      type="button"
                      className="btn-quiet"
                      onClick={() => decide(item.id, 'rejected')}
                    >
                      忽略
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {/* 忽略的**保留在「已处理」里，不删** —— 这样「为什么这条没进我的列表」可回溯 */}
          {handled.length > 0 && (
            <div className={styles.handled}>
              <button type="button" className="btn-plain" onClick={() => setShowHandled((v) => !v)}>
                {showHandled ? '收起' : `已处理（${String(handled.length)}）`}
              </button>
              {showHandled && (
                <ul className={styles.handledList}>
                  {handled.map((item) => (
                    <li key={item.id}>
                      <span className="tag">
                        {item.decision === 'confirmed' ? '已添加' : '已忽略'}
                      </span>
                      <span>{item.summary}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
