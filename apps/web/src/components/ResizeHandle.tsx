import { useEffect, useRef, useState } from 'react'
import styles from './ResizeHandle.module.css'

interface Props {
  label: string
  controls: string
  value: number
  min: number
  max: number
  initial: number
  side: 'left' | 'right'
  onChange: (value: number) => void
}

/** 两处分界线共用指针捕获和键盘语义；命中区宽于可见的发丝线。 */
export function ResizeHandle({ label, controls, value, min, max, initial, side, onChange }: Props) {
  const start = useRef<{ x: number; value: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const direction = side === 'left' ? 1 : -1
  const change = (next: number) => onChange(Math.min(max, Math.max(min, next)))
  useEffect(() => {
    if (!dragging) return
    const { userSelect, cursor } = document.body.style
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    return () => {
      document.body.style.userSelect = userSelect
      document.body.style.cursor = cursor
    }
  }, [dragging])

  return (
    <div
      className={styles.handle}
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      title={`${label}：拖动或使用左右方向键，双击复位`}
      data-dragging={dragging}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
        event.currentTarget.setPointerCapture(event.pointerId)
        start.current = { x: event.clientX, value }
        setDragging(true)
      }}
      onPointerMove={(event) => {
        if (start.current === null) return
        change(start.current.value + (event.clientX - start.current.x) * direction)
      }}
      onPointerUp={(event) => {
        start.current = null
        setDragging(false)
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId)
      }}
      onLostPointerCapture={() => {
        start.current = null
        setDragging(false)
      }}
      onPointerCancel={() => {
        start.current = null
        setDragging(false)
      }}
      onDoubleClick={() => change(initial)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 32 : 16
        const next =
          event.key === 'ArrowLeft'
            ? value - step * direction
            : event.key === 'ArrowRight'
              ? value + step * direction
              : event.key === 'Home'
                ? min
                : event.key === 'End'
                  ? max
                  : null
        if (next === null) return
        event.preventDefault()
        change(next)
      }}
    />
  )
}
