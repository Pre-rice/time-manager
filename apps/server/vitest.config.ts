import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // 全局 cron 租约属于共享数据库资源，文件串行以免互抢；用例内仍可显式验证并发。
    fileParallelism: false,
    // 集成测试访问真实远端 Neon，资料／对话用例实测有37—75次请求，20秒不足。
    // 这里只调整测试等待；模型、工具租约与停止协议各自按业务规则验证。
    testTimeout: 60_000,
  },
})
