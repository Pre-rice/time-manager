import { useState } from 'react'
import styles from './PendingPage.module.css'

/**
 * 「待确认」页 —— 飞书消息的第一落点。
 *
 * ## 界面上统一叫「待确认」，不叫「飞书待确认区」（D3 已按推荐定案）
 *
 * 理由：飞书不会是唯一来源 —— 将来 AI 提取的失败条目也会落这里。
 * 叫「飞书××」会把一个通用的收纳区绑死在一个来源上。
 *
 * ## P1 的状态：**整页是假数据**
 *
 * `pending_items` 表已在 P0 建好（`docs/契约基线.md` §1.10），但飞书接入是 P3。
 * 这里把交互做出来（逐条三选一、忽略的保留在「已处理」折叠区不删），
 * 数据明说是演示数据。
 */

type Decision = 'pending' | 'confirmed' | 'rejected'

interface DemoItem {
  id: string
  /** 来源原文 —— 用户据此判断，**不能只给 AI 的结论** */
  rawText: string
  summary: string
  kind: 'event' | 'task'
  /** AI 提取的时刻；`null` = 没识别出来 */
  when: string | null
  decision: Decision
}

const DEMO: DemoItem[] = [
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

export function PendingPage() {
  const [items, setItems] = useState<DemoItem[]>(DEMO)
  const [showHandled, setShowHandled] = useState(false)

  const pending = items.filter((i) => i.decision === 'pending')
  const handled = items.filter((i) => i.decision !== 'pending')

  function decide(id: string, decision: Decision): void {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, decision } : item)))
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>待确认</h1>
        {pending.length > 0 && <span className="badge-count">{pending.length}</span>}
      </header>

      <p className={styles.notice}>
        ⚠️ 这一页目前是<strong>演示数据</strong>。飞书机器人与 AI 提取在 P3 接入；
        `pending_items` 表已经在 P0 建好。界面上统一叫「待确认」而不是「飞书待确认区」，
        因为飞书不会是唯一来源。
      </p>

      {pending.length === 0 ? (
        <p className="muted">没有待确认的条目。</p>
      ) : (
        <ul className={styles.list}>
          {pending.map((item) => (
            <li key={item.id} className={styles.item}>
              <div className={styles.itemBody}>
                <p className={styles.raw}>
                  <span className={styles.rawLabel}>来源原文</span>
                  <q>{item.rawText}</q>
                </p>

                <dl className={styles.extract}>
                  <div className={styles.extractRow}>
                    <dt>AI 识别</dt>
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
                        // 没识别出来就**显示为空并高亮**，不替它填
                        <span className={styles.missing}>未识别出时间</span>
                      ) : (
                        item.when
                      )}
                    </dd>
                  </div>
                </dl>
              </div>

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

      {/* 忽略的**保留在「已处理」折叠区，不删** —— 这样「这条为什么没进我的列表」可回溯 */}
      {handled.length > 0 && (
        <section className={styles.handled}>
          <button type="button" className="btn-plain" onClick={() => setShowHandled((v) => !v)}>
            {showHandled ? '收起' : `已处理（${String(handled.length)}）`}
          </button>
          {showHandled && (
            <ul className={styles.handledList}>
              {handled.map((item) => (
                <li key={item.id}>
                  <span className="tag">{item.decision === 'confirmed' ? '已添加' : '已忽略'}</span>
                  <span>{item.summary}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}
