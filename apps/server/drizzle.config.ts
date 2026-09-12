import { defineConfig } from 'drizzle-kit'

/**
 * Drizzle Kit 配置。
 *
 * 迁移是**唯一的**建表/改表途径（见 ARCHITECTURE.md 数据节）：
 * 禁止 create_all 式的启动时自动建表，禁止部署脚本里的裸 SQL。
 * schema.ts 是唯一事实源。
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '',
  },
  strict: true,
  verbose: true,
})
