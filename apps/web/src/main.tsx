import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'

const container = document.getElementById('root')
if (container === null) {
  // 页面结构与预期不符时立即抛错，不静默什么都不做
  throw new Error('找不到 #root 容器，index.html 与 main.tsx 不匹配')
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
