import { describe, expect, it } from 'vitest'
import { parseEnv } from '../src/env.js'

const valid = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  SESSION_SECRET: 'session-test-'.repeat(4),
  CREDENTIAL_MASTER_KEY: 'credential-test-'.repeat(4),
  PUBLIC_BASE_URL: 'http://localhost:3000',
  WEB_BASE_URL: 'http://localhost:5173',
}

describe('每日调度配置', () => {
  it('资料根目录必须是绝对路径；未配置时由资料服务选择用户数据目录', () => {
    expect(parseEnv(valid).AGENT_STORAGE_ROOT).toBeUndefined()
    expect(() => parseEnv({ ...valid, AGENT_STORAGE_ROOT: './artifacts' })).toThrow('绝对路径')
    expect(() => parseEnv({ ...valid, AGENT_STORAGE_ROOT: '' })).toThrow('绝对路径')
  })
  it('开发环境可不启用每日调度，生产缺少独立密钥则拒绝启动', () => {
    expect(parseEnv(valid).CRON_SECRET).toBeUndefined()
    expect(() => parseEnv({ ...valid, NODE_ENV: 'production' })).toThrow(
      'CRON_SECRET: 生产环境必须配置独立的每日调度密钥',
    )
  })

  it('空密钥与短密钥报字段错误，错误中不回显密钥', () => {
    for (const CRON_SECRET of ['', 'private-test-secret']) {
      expect(() => parseEnv({ ...valid, CRON_SECRET })).toThrow('CRON_SECRET 至少 32 个字符')
      try {
        parseEnv({ ...valid, CRON_SECRET })
      } catch (cause) {
        if (CRON_SECRET) expect(String(cause)).not.toContain(CRON_SECRET)
      }
    }
  })

  it('生产接受独立调度密钥，其他安全配置保持校验', () => {
    const source = { ...valid, NODE_ENV: 'production', CRON_SECRET: 'cron-test-'.repeat(5) }
    expect(parseEnv(source).CRON_SECRET).toBe(source.CRON_SECRET)
    expect(() => parseEnv({ ...source, SESSION_SECRET: '' })).toThrow('SESSION_SECRET')
  })
})
