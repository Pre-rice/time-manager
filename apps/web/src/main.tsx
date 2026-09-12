import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { applyTheme, readStoredTheme } from './theme.js'

const container = document.getElementById('root')
if (container === null) {
  // 页面结构与预期不符时立即抛错，不静默什么都不做
  throw new Error('找不到 #root 容器，index.html 与 main.tsx 不匹配')
}

// 主题必须在**挂载之前**施加，否则会先闪一下亮色再变暗。
// 读写主题的逻辑在 `theme.ts` 里只有一份，设置页用的是同一份。
applyTheme(readStoredTheme())

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
