import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // P0 阶段本包还没有测试文件（测试在 P1 起逐模块补）。
    // 不设 true 的话，vitest 以退出码 1 结束，会让根目录的 `pnpm -r test` 整体失败。
    passWithNoTests: true,
    /**
     * 单个用例的超时（毫秒）。
     *
     * ⚠️ **这是测试基础设施，不是「为了让测试过而放宽断言」。**
     *
     * 本包的集成测试连的是**真实的远端 Neon 库**（见 `tests/helpers.ts` 顶部），
     * 一个用例里往往有六七次 HTTP 往返 + 每次两三条 SQL。vitest 默认的 5 秒
     * 是给本地纯计算用例定的 —— 实测碰到过一次既有用例（「地点…」）
     * 在延迟尖峰下 5008ms 超时，而**同一条用例前后几轮都是 1–4 秒通过**，
     * 断言本身没有任何失败。
     *
     * 放宽到 20 秒只是把「网络慢」与「逻辑错」区分开：
     * 真的挂住（比如连接卡死）仍然会失败，只是不再把抖动报成失败。
     */
    testTimeout: 20_000,
  },
})
