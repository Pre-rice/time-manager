import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // 全局 cron 租约属于共享数据库资源，文件串行以免互抢；用例内仍可显式验证并发。
    fileParallelism: false,
    // P0 阶段本包还没有测试文件（测试在 P1 起逐模块补）。
    // 不设 true 的话，vitest 以退出码 1 结束，会让根目录的 `pnpm -r test` 整体失败。
    passWithNoTests: true,
    // 集成测试访问真实远端 Neon，资料／对话用例实测有37—75次请求，20秒不足。
    // 这里只调整测试等待；模型、工具租约与停止协议各自按业务规则验证。
    testTimeout: 60_000,
  },
})
