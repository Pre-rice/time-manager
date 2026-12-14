import { expect, it } from 'vitest'
import { testEnvironment } from './testEnvironment.js'

it('只有应用配置时不启用数据库测试，也不复用应用密钥', () => {
  const env = testEnvironment({
    DATABASE_URL: 'postgresql://example.invalid/app',
    DATABASE_DRIVER: 'neon',
    CREDENTIAL_MASTER_KEY: 'application-key',
    SESSION_SECRET: 'application-secret',
    AGENT_STORAGE_ROOT: 'application-files',
  })
  expect(env.DATABASE_URL).toBe('')
  expect(env.CREDENTIAL_MASTER_KEY).not.toBe('application-key')
  expect(env.SESSION_SECRET).not.toBe('application-secret')
  expect(env.AGENT_STORAGE_ROOT).toBeTruthy()
  expect(env.AGENT_STORAGE_ROOT).not.toBe('application-files')
  expect(env.CREDENTIAL_MASTER_KEY).not.toBe(testEnvironment({}).CREDENTIAL_MASTER_KEY)
})

it('测试库单独指定，无法识别驱动时直接失败', () => {
  const url = 'postgresql://localhost/test'
  expect(testEnvironment({ TEST_DATABASE_URL: url })).toMatchObject({
    DATABASE_URL: url,
    DATABASE_DRIVER: 'postgres',
  })
  expect(() => testEnvironment({ TEST_DATABASE_DRIVER: 'other' })).toThrow('TEST_DATABASE_DRIVER')
})
