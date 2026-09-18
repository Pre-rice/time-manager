import { useState, type ReactNode } from 'react'
import styles from './Dialog.module.css'

/**
 * 一个最小的模态对话框。
 *
 * 为什么自己写而不是引组件库：`docs/视图与交互设计.md` §三 明确要避开
 * 「Material 默认样式」，组件库会把视觉方向按回去。而对话框要的东西很少：
 * 遮罩、Esc 关闭、点遮罩关闭、焦点进入、`role="dialog"`。
 *
 * ⚠️ 已如实说明的**未做项**：完整的焦点陷阱（focus trap）没有实现 ——
 * Tab 仍可能走到遮罩后的内容上。这对桌面端是真实的可达性缺口，
 * 已记入 P1-C 报告的「没做到的」一节，不假装做了。
 */

export interface DialogProps {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode | undefined
  /**
   * 弹窗宽度（px）。**缺省 460**。
   *
   * 日程弹窗要 **560** —— 「重复」那一行永远并排三个框，460 装不下
   * （实测：三个框最紧的一帧需要 465px，加内边距后 560 是下限）。
   * 所以宽度不能写死在样式里。
   */
  width?: number
  /**
   * 抬头的字号：`'title'`（17px 黑字，缺省）｜`'label'`（12px 灰字）。
   *
   * 日程弹窗用后者 —— 抬头只说明「这是在编辑什么」，正文第一行才是标题，
   * 两者同为 17px 会分不清哪个是标题（原型 `edit-event-rc3.html`）。
   */
  heading?: 'title' | 'label'
  /**
   * 右上角是否显示「关闭」按钮。日程弹窗**不显示** ——
   * 底部的「取消」就是关闭，两个关闭入口只会让人犹豫点哪个。
   */
  showClose?: boolean
  /** 抬头那一行右侧的内容（日程弹窗用：「重复日程 · 每周一 · 共 10 次」+ 模式开关） */
  headingAside?: ReactNode | undefined
  /** 正文的附加类名（日程弹窗的行距由每行 34px 的行高决定，不用 gap） */
  bodyClassName?: string | undefined
  /** 底部的附加类名（日程弹窗要「左边删除、右边取消/保存」） */
  footerClassName?: string | undefined
}

export function Dialog({
  title,
  onClose,
  children,
  footer,
  width = 460,
  heading = 'title',
  showClose = true,
  headingAside,
  bodyClassName,
  footerClassName,
}: DialogProps) {
  return (
    <div
      className={styles.overlay}
      role="presentation"
      onClick={(event) => {
        // 只在点遮罩本身时关闭（点内容不应关闭）
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className={styles.dialog}
        style={{ maxWidth: `${String(width)}px` }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose()
        }}
      >
        <header className={styles.header}>
          <h2 className={heading === 'label' ? styles.titleLabel : styles.title}>{title}</h2>
          {headingAside !== undefined && <div className={styles.headingAside}>{headingAside}</div>}
          {showClose && (
            <button type="button" className="btn-plain" onClick={onClose} aria-label="关闭">
              关闭
            </button>
          )}
        </header>

        {/* 自动聚焦第一个可交互元素：Esc 才能立刻生效 */}
        <div
          className={bodyClassName === undefined ? styles.body : `${styles.body} ${bodyClassName}`}
          autoFocus
          tabIndex={-1}
        >
          {children}
        </div>

        {footer !== undefined && (
          <footer
            className={
              footerClassName === undefined ? styles.footer : `${styles.footer} ${footerClassName}`
            }
          >
            {footer}
          </footer>
        )}
      </div>
    </div>
  )
}

/** 表单里的一行（标签 + 控件 + 可选的说明/错误） */
export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string
  hint?: string
  error?: string
  children: ReactNode
}) {
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
      {hint !== undefined && <span className={styles.fieldHint}>{hint}</span>}
      {error !== undefined && <span className={styles.fieldError}>{error}</span>}
    </label>
  )
}

/**
 * 表单级错误提示。
 *
 * **不做「静默补默认值」**：字段不合契约就明确说哪里不对，
 * 这与服务端 `zValidator` 的 400 + 逐条 issue 是同一条纪律的两端。
 */
export function FormError({ message }: { message: string | null }) {
  if (message === null) return null
  return (
    <p className={styles.formError} role="alert">
      {message}
    </p>
  )
}

/**
 * 可空文本字段的出参约定：**空输入一律给 `null`，不给空字符串**。
 *
 * 空串与 `null` 在数据库里是两个值，在界面上却没有区别 ——
 * 详情面板判的是「非 null 就显示一行」，存了空串就会渲染出一行空的「地点」。
 * 收敛在表单出口一处，下游（详情、列表、缓存）不必各自 `trim()` 判空。
 */
export function emptyToNull(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

/** 提交中的禁用与文案 */
export function useSubmitState(): {
  busy: boolean
  error: string | null
  run: (action: () => Promise<boolean>) => Promise<void>
  reset: () => void
} {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return {
    busy,
    error,
    reset: () => setError(null),
    async run(action) {
      setBusy(true)
      setError(null)
      try {
        const ok = await action()
        if (!ok) {
          // 数据层已经把「为什么」放进 writeErrors / conflicts 了。
          // 这里不重复编一句含糊的原因，只说明「没成功，看上面的提示」。
          setError('这次提交没有成功。具体原因见页面顶部的提示。')
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setBusy(false)
      }
    },
  }
}
