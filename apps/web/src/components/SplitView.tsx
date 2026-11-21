import {
  createContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { ResizeHandle } from './ResizeHandle.js'
import styles from './SplitView.module.css'

export const DockedDetailContext = createContext(false)
const DESKTOP = '(min-width: 1024px)'
const subscribe = (notify: () => void) => {
  const media = window.matchMedia(DESKTOP)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}

/** 桌面把详情嵌入右栏，窄屏由原 Dialog 接管模态与焦点约束。 */
export function SplitView({ children, detail }: { children: ReactNode; detail: ReactNode }) {
  const desktop = useSyncExternalStore(
    subscribe,
    () => window.matchMedia(DESKTOP).matches,
    () => false,
  )
  const ref = useRef<HTMLDivElement>(null)
  const id = useId()
  const [width, setWidth] = useState(0)
  const [preferredWidth, setPreferredWidth] = useState(360)
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    const measure = () => setWidth(element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const max = Math.max(300, Math.min(560, width - 361))
  const detailWidth = Math.max(300, Math.min(max, preferredWidth))
  const split = desktop && detail !== null

  return (
    <div
      ref={ref}
      className={styles.layout}
      data-split-layout
      data-split={split}
      style={
        split ? { gridTemplateColumns: `minmax(0, 1fr) 1px ${String(detailWidth)}px` } : undefined
      }
    >
      <div className={styles.primary} data-split-primary>
        {children}
      </div>
      {split && (
        <ResizeHandle
          label="调整详情宽度"
          controls={id}
          value={detailWidth}
          min={300}
          max={max}
          initial={360}
          side="right"
          onChange={setPreferredWidth}
        />
      )}
      {detail !== null && (
        <div id={id} className={styles.detail} data-split-detail>
          <DockedDetailContext.Provider value={desktop}>{detail}</DockedDetailContext.Provider>
        </div>
      )}
    </div>
  )
}
