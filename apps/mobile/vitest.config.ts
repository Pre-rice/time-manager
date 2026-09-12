// 基础的 Node 测试环境配置。
// mobile 的组件测试需要 RN 的测试环境（jest-expo / react-native preset），
// 那属于 P1-D 的范围；P0 只验证「类型与服务端契约连通」这类纯类型断言。
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // P0 只有类型连通性测试；组件测试在 P1-D 补。
    passWithNoTests: true,
    environment: 'node',
  },
})
