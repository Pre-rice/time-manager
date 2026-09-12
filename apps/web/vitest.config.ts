import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // P0 阶段 Web 端还没有组件测试（P1-C 起补）。不设 true 时
    // vitest 会以退出码 1 结束，让根目录的 `pnpm -r test` 整体失败。
    passWithNoTests: true,
  },
})
