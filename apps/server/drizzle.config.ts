import { defineConfig } from 'drizzle-kit'

/**
 * Drizzle Kit 配置（**仅用于迁移与 introspection**，不参与运行时查询）。
 *
 * 迁移是**唯一**的建表/改表途径（见 ARCHITECTURE.md 数据节）：
 * 禁止 create_all 式的启动时自动建表，禁止部署脚本里的裸 SQL。
 * schema.ts 是唯一事实源。
 *
 * ── 两个必须分开的连接 ────────────────────────────────────────────────────
 *   - **运行时查询**：`DATABASE_URL` —— Neon **pooler** 连接串（主机名带
 *     `-pooler`），配合 `neon-http` 驱动，为 Serverless 设计。
 *   - **迁移**：`DATABASE_URL_MIGRATE` —— **直连**（主机名不带 `-pooler`）。
 *     pooler 是 PgBouncer 事务池，不支持会话级特性，DDL 在其下可能失败。
 *
 * ── 为什么 migration 走 `pg` 驱动而不是 Neon 驱动 ──────────────────────────
 * 实测踩到：drizzle-kit 会检测到 Neon 并自动选用 `@neondatabase/serverless`，
 * 而该驱动做迁移需要 WebSocket 通道 — 实测表现为**卡在 applying migrations 不动**，
 * 且**一张表都没建出来**（不是部分成功，是根本没执行）。
 *
 * 因为 `driver: 'pg'` 在 0.31 的 config schema 下不被接受（invalid_union），
 * 改为**在 pg 驱动所需条件下让 drizzle-kit 自然选 pg**：
 * 用直连串（非 pooler）+ `sslmode=require`。`pg` 已加入 devDependencies。
 */
const migrationUrl = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL

if (!migrationUrl) {
  // 不静默退化：没有连接串就是配置错误，直接失败
  throw new Error('缺少 DATABASE_URL_MIGRATE（或 DATABASE_URL），无法执行迁移')
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dbCredentials: { url: migrationUrl },
  strict: true,
  verbose: true,
})
