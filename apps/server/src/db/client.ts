import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import * as schema from './schema.js'

/**
 * 数据库客户端 —— 全项目**唯一**创建连接的地方。
 *
 * 用 `neon-http` 驱动：HTTP 查询而非 TCP 长连接，为 Serverless 而生，
 * 绕开连接池问题（见 ARCHITECTURE.md 数据节）。
 *
 * 可移植性约定：换数据库只改这个文件。要把 Neon 换成别的 Postgres，
 * 只需把这里的驱动换成 `drizzle-orm/node-postgres` 之类，业务代码不动。
 *
 * ⚠️ 已知代价：`neon-http` **不支持交互式事务**。需要事务时有两个选择：
 *   1. 用 `db.batch([...])`（HTTP 驱动支持的非交互式批量）
 *   2. 换成 `neon-serverless`（WebSocket）驱动，改这个文件一行
 * 本项目把「唯一约束 + UPSERT」作为并发正确性的主要保障（见 ARCHITECTURE.md），
 * 对交互式事务的依赖很低，故先用 neon-http。
 *
 * ⛔ **上面那句「改这个文件一行」是错的 —— 2026-09-18 实测推翻了它。**
 * 换成 WebSocket 驱动之后，`apps/server/src/services/events.ts` 里两处
 * `db.batch([...])`（软删级联、例外行 upsert）**立刻全崩**：`this.db.batch is not a function`，
 * 13 个集成用例当场失败。实测：只有 `drizzle-orm/neon-http` 的 session 有 `batch`；
 * `neon-serverless` 与 `node-postgres` 都没有。
 * 所以**「换驱动」不是一行的事**：要么动核心写入路径，要么碰 drizzle 的私有 API
 * （`query._prepare()` / `mapResult`）—— 后者的形状差别正是 `mapResult` 要处理的。
 * 结论：本文件**保持 neon-http 不动**；要让集成测试跑到本机 Postgres 上，
 * 得先把这件事定下来（见 `docs/PROGRESS.md` 的待办）。
 *
 * （顺带记一条**已验证**的路，免得下次重新试：Neon 官方的 `wsproxy` 确实能让
 * WebSocket 驱动连上本机 Postgres —— 卡点只在 `batch` 这一个方法上。）
 */
export type Database = ReturnType<typeof createDb>

export function createDb(connectionString: string) {
  if (!connectionString) {
    // 不静默退化、不用默认值顶替 —— 没有连接串就是配置错误
    throw new Error('createDb 需要非空的连接串（通常来自 env.DATABASE_URL）')
  }
  const client = neon(connectionString)
  return drizzle(client, { schema })
}
