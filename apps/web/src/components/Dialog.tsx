import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { ConflictBanner } from './ConflictBanner.js'
import { WriteErrorBanner } from './WriteErrorBanner.js'
import { DockedDetailContext } from './SplitView.js'
import styles from './Dialog.module.css'

/**
 * 共用容器：居中表单、右侧模态，或桌面分栏里的非模态详情。
 * 只有模态约束背景与焦点；分栏保留左侧操作和两侧独立滚动。
 */

export interface DialogProps {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode | undefined
  /** 弹窗宽度（px），默认 460；详情与同位编辑按调用方指定。 */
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
  presentation?: 'modal' | 'panel' | undefined
  onBack?: (() => void) | undefined
  backLabel?: string | undefined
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
  presentation = 'modal',
  onBack,
  backLabel = '返回',
}: DialogProps) {
  const docked = useContext(DockedDetailContext) && presentation === 'panel'
  const ref = useRef<HTMLDialogElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useLayoutEffect(() => {
    if (docked) {
      const content = contentRef.current
      const previous = document.activeElement
      content
        ?.querySelector<HTMLElement>('input:not([disabled]), textarea')
        ?.focus({ preventScroll: true })
      const onEscape = (event: KeyboardEvent) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          document.querySelector('dialog[open]') !== null
        )
          return
        event.preventDefault()
        closeRef.current()
      }
      document.addEventListener('keydown', onEscape)
      return () => {
        document.removeEventListener('keydown', onEscape)
        // 焦点已回到左侧时，不因切换日期又抢回旧条目。
        if (
          content?.contains(document.activeElement) &&
          previous instanceof HTMLElement &&
          previous.isConnected
        )
          previous.focus({ preventScroll: true })
      }
    }
    const dialog = ref.current
    if (dialog === null) return
    const previous = document.activeElement
    const overflow = document.body.style.overflow
    dialog.showModal()
    document.body.style.overflow = 'hidden'
    const input = dialog.querySelector<HTMLElement>('input:not([disabled]), textarea')
    ;(input ?? dialog.querySelector<HTMLElement>('[data-dialog-body]'))?.focus({
      preventScroll: true,
    })
    return () => {
      dialog.close()
      document.body.style.overflow = overflow
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true })
    }
  }, [docked])

  const content = (
    <div
      ref={contentRef}
      className={`${styles.dialog} ${presentation === 'panel' ? styles.panel : ''} ${docked ? styles.docked : ''}`}
      style={docked ? undefined : { maxWidth: `${String(width)}px` }}
      role={docked ? 'region' : undefined}
      aria-label={docked ? title : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
        if (event.key === 'Tab' && !docked) {
          // 原生 dialog 会把末尾 Tab 交给浏览器工具栏；在内容内首尾循环。
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button, input, textarea, select, a[href], [tabindex]',
            ),
          ).filter(
            (element) =>
              element.tabIndex >= 0 &&
              !element.matches(':disabled') &&
              element.getClientRects().length > 0,
          )
          const edge = event.shiftKey ? controls[0] : controls.at(-1)
          if (
            document.activeElement === edge ||
            !controls.includes(document.activeElement as HTMLElement)
          ) {
            event.preventDefault()
            ;(event.shiftKey ? controls.at(-1) : controls[0])?.focus()
          }
        }
      }}
    >
      <header className={styles.header}>
        {onBack !== undefined && (
          <button type="button" className="btn-plain" onClick={onBack}>
            {backLabel}
          </button>
        )}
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
        autoFocus={!docked}
        tabIndex={-1}
        data-dialog-body
      >
        <DialogFeedback />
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
  )
  if (docked) return content
  return (
    <dialog
      ref={ref}
      className={`${styles.overlay} ${presentation === 'panel' ? styles.panelOverlay : ''}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        // 只在点遮罩本身时关闭（点内容不应关闭）。
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {content}
    </dialog>
  )
}

/** 原生模态会隔离背景；失败原因和冲突选择也必须在当前容器里可见、可操作。 */
function DialogFeedback() {
  const snapshot = useAppSnapshot()
  const { client } = useRuntime()
  return (
    <>
      <WriteErrorBanner
        errors={snapshot.writeErrors}
        onDismiss={(id) => client.dismissWriteError(id)}
      />
      <ConflictBanner
        conflicts={snapshot.conflicts}
        onResolve={(index) => client.dismissConflict(index)}
        onRetry={(index) => client.resolveConflictWithMine(index)}
      />
    </>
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
