import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBusinessTimeZone } from '@tm/shared'
import { createDb } from '../src/db/client.js'
import type { Env } from '../src/env.js'
import type { AppDeps } from '../src/types.js'

// 测试不继承日常数据库、会话、加密密钥或外部服务配置。
export function testEnvironment(source: NodeJS.ProcessEnv): Env {
  const driver = source['TEST_DATABASE_DRIVER'] ?? 'postgres'
  if (driver !== 'postgres' && driver !== 'neon') {
    throw new Error('TEST_DATABASE_DRIVER 必须为 postgres 或 neon')
  }
  return Object.freeze({
    NODE_ENV: 'test',
    DATABASE_DRIVER: driver,
    DATABASE_URL: source['TEST_DATABASE_URL']?.trim() ?? '',
    SESSION_SECRET: randomBytes(32).toString('hex'),
    CREDENTIAL_MASTER_KEY: randomBytes(32).toString('hex'),
    AGENT_STORAGE_ROOT: join(tmpdir(), 'tm-test-' + randomUUID()),
    APP_TIMEZONE: 'Asia/Shanghai',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    WEB_BASE_URL: 'http://localhost:5173',
  })
}

export function createTestDeps(): AppDeps {
  const env = testEnvironment(process.env)
  if (!env.DATABASE_URL) throw new Error('缺少 TEST_DATABASE_URL，请指定独立测试库')
  return {
    db: createDb(env.DATABASE_URL, env.DATABASE_DRIVER),
    env,
    tz: createBusinessTimeZone(env.APP_TIMEZONE),
  }
}
