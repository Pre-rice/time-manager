import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // P0 阶段本包还没有测试文件（测试在 P1 起逐模块补）。
    // 不设 true 的话，vitest 以退出码 1 结束，会让根目录的 `pnpm -r test` 整体失败。
    passWithNoTests: true,
  },
})
