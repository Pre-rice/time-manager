import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '../src/db/client.js'
import { sessions, users } from '../src/db/schema.js'
import { createBusinessTimeZone } from '@tm/shared'
import { generateSessionToken, hashSessionToken } from '../src/lib/session.js'
import type { AppDeps, ElearningFetchFn } from '../src/types.js'
import type { Env } from '../src/env.js'

/**
 * 集成测试夹具 —— **连真实 Neon 数据库**，不用假 db。
 *
 * ## 为什么这次不用假 db（与 P0 的 D10 相反）
 *
 * P0 的 D10 定的是「用假 db，不引入 testcontainers」，那是为了验健康检查这类
 * 不碰库的东西。P1-B 要验的恰恰是**数据库层的行为**：
 *
 *   - 准备时段的双向存在性（`ck_events_parent_required`）
 *   - 时间成对（`ck_events_time_pair`）
 *   - **两段式区间查询的边界**（跨窗口边界的长日程、重复日程第 2 次以后的发生）
 *   - 租户隔离（`user_id` 条件漏了必须表现为「查不到」而不是「查到别人的」）
 *   - 乐观更新的 409 冲突检测
 *
 * 这些用假 db 验等于自己实现一遍 SQL 再断言自己 —— **证明不了任何事**。
 * 旧项目 0 个测试的代价已经付过一次了。
 *
 * ## 隔离方式
 *
 * 每个测试**自己建一个临时用户**（随机 username），所有数据挂在他名下，
 * 测完删用户 → 外键 `on delete cascade` 把数据一并清掉。
 * 不用事务回滚：`neon-http` 不支持交互式事务（见 `src/db/client.ts` 注释）。
 *
 * ## 连接串从哪来
 *
 * 与 `scripts/db-cli.mjs` 同源：仓库根的 `.env`。vitest 不认 `--env-file`，
 * 所以这里用 Node 24 原生的 `process.loadEnvFile()`（不引入 dotenv）。
 *
 * **读不到就跳过，而且必须是显式可见的跳过** —— 静默变成「通过」是铁律禁止的。
 */

/** 仓库根的 `.env`（从 apps/server/tests 往上三级） */
const ENV_FILE = new URL('../../../.env', import.meta.url)

function loadEnv(): void {
  try {
    process.loadEnvFile(ENV_FILE)
  } catch {
    // 文件不存在时留空 —— 下面的 hasDatabase 会处理
  }
}

loadEnv()

/**
 * 测试用的环境变量。**从真实 `.env` 取能取的，其余用明确标注的测试值** ——
 * 不是「随便填一个默认值」，而是这些值在本测试里确实无关（如 `PUBLIC_BASE_URL`）。
 */
export const testEnv: Env = Object.freeze({
  NODE_ENV: 'test',
  DATABASE_URL: process.env['DATABASE_URL'] ?? '',
  SESSION_SECRET: process.env['SESSION_SECRET'] ?? 'test-session-secret-not-for-production-use',
  CREDENTIAL_MASTER_KEY:
    process.env['CREDENTIAL_MASTER_KEY'] ?? 'test-credential-key-not-for-production-use',
  APP_TIMEZONE: process.env['APP_TIMEZONE'] ?? 'Asia/Shanghai',
  PUBLIC_BASE_URL: process.env['PUBLIC_BASE_URL'] ?? 'http://localhost:3000',
  WEB_BASE_URL: process.env['WEB_BASE_URL'] ?? 'http://localhost:5173',
})

/** 数据库可用吗？没有连接串就跑不了集成测试 */
export const hasDatabase = testEnv.DATABASE_URL.length > 0

/**
 * 给 `describe.skipIf` / `it.skipIf` 用的原因。
 * **没有连接串时必须让跳过原因可见**，不能让「没跑」看起来像「跑过了」。
 */
export const SKIP_REASON =
  '缺少 DATABASE_URL（仓库根 .env 不存在或未填）。集成测试未执行 —— 这不是通过。'

/** 全测试共用一个客户端（HTTP 驱动，无长连接，开销很低） */
export const testDb: Database = hasDatabase
  ? createDb(testEnv.DATABASE_URL)
  : (undefined as unknown as Database)

/** 业务时区换算器 —— 测试里算「业务日边界」要用，与生产同一份实现 */
export const testTz = createBusinessTimeZone(testEnv.APP_TIMEZONE)

/**
 * 收后台任务的容器。
 *
 * `POST /sync/fudan` 的契约是「**已被接受**，不是已完成」—— 真抓取在后台跑。
 * 那在测试里就带来一个问题：断言「抓完之后库里有什么」时，后台任务可能还没跑完，
 * 于是用例变成**看运气**（跑得快就绿，跑得慢就红）。
 *
 * 所以测试用的依赖容器把后台任务收进这里，用例显式 `await flushBackground()`
 * 再断言 —— 「后台」这件事在实现里保留，在测试里变成确定的。
 * （生产路径不传 `background`，由路由层就地 fire-and-forget。）
 */
const pendingBackground = new Set<Promise<unknown>>()

/** 与 `AppDeps.background` 同形：收下任务，并在它结束时从集合里摘掉 */
export function collectBackground(task: Promise<unknown>): void {
  pendingBackground.add(task)
  void task.finally(() => pendingBackground.delete(task)).catch(() => {
    // 任务的失败已经由被测代码自己记进 job_runs / ingest_failures；
    // 这里只是收集器的收尾，不能让它变成一条 unhandled rejection。
  })
}

/**
 * 等当前所有后台任务结束。
 *
 * 循环而不是只 `await` 一次：任务自己也可能再派发后台任务
 * （本轮用不到，但只 `await` 一次的话那种情况会静默漏掉）。
 */
export async function flushBackground(): Promise<void> {
  while (pendingBackground.size > 0) {
    await Promise.allSettled([...pendingBackground])
  }
}

/**
 * 测试用依赖容器。
 *
 * @param db 默认用共享的真实库客户端
 * @param overrides 覆盖任意字段（如注入假的抓取函数 `fudanFetch`）
 */
export function makeTestDeps(db: Database = testDb, overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    db,
    env: testEnv,
    tz: testTz,
    background: collectBackground,
    elearningFetch: stubElearningFetch,
    ...overrides,
  }
}

/**
 * 默认的假 eLearning 抓取函数。
 *
 * ⚠️ **这个默认值不是可选的**：不注入就会去连复旦的认证与 Canvas，
 * 而单元测试不该碰网络（慢、会失败、还会真的登录你的账号）。
 *
 * 默认返回「这个学期存在、一条作业都没有」——
 * 既不连网，也不会给既有用例平添失败条目。
 */
export const stubElearningFetch: ElearningFetchFn = async () => {
  const term = {
    id: 'stub-term',
    name: '（测试占位学期）',
    startAt: new Date('2026-09-01T00:00:00Z'),
    endAt: new Date('2027-01-31T00:00:00Z'),
  }
  return { term, availableTerms: [term], courses: [], assignments: [] }
}

/**
 * 临时用户 + 它的会话 token。
 *
 * 会话是**真实入库**的（`sessions` 表），所以请求会走完整的鉴权中间件路径 ——
 * 假造一个 `userId` 塞进 context 会绕过 `requireAuth`，
 * 而「鉴权中间件是否真的生效」本身就是要验的东西之一。
 */
export interface TestActor {
  userId: string
  /** 放进 `Authorization: Bearer` 的值 */
  token: string
  /** 直接可用的请求头 */
  headers: Record<string, string>
}

/**
 * 建一个临时用户并签发一个真实会话。
 *
 * username 带随机后缀：并发跑测试时不会撞 `uq_users_username` 唯一索引。
 */
export async function createTestActor(db: Database = testDb): Promise<TestActor> {
  const username = `__test_${randomUUID()}`
  const inserted = await db
    .insert(users)
    .values({
      username,
      // 测试用户不登录，密码哈希只是占位 —— 明确写出来，不是一个假装真实的哈希
      passwordHash: 'integration-test-placeholder-not-a-real-hash',
    })
    .returning({ id: users.id })

  const created = inserted[0]
  if (created === undefined) throw new Error('插入测试用户后没有返回 id')

  const token = generateSessionToken()
  const tokenHash = await hashSessionToken(token, testEnv.SESSION_SECRET)
  const now = new Date()

  await db.insert(sessions).values({
    userId: created.id,
    tokenHash,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    lastUsedAt: now,
  })

  return {
    userId: created.id,
    token,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
  }
}

/**
 * 删掉临时用户。外键 `on delete cascade` 会带走他名下所有数据。
 *
 * 收尾必须调用 —— 否则真实数据库里会积累测试垃圾，
 * 而这是**共享的开发库**，不是一次性容器。
 */
export async function deleteTestActor(actor: TestActor, db: Database = testDb): Promise<void> {
  await db.delete(users).where(eq(users.id, actor.userId))
}

/** 断言某个从库里读出来的时刻等于给定的 UTC ISO 串 */
export function expectIso(actual: string | null, expectedIso: string): void {
  if (actual === null) throw new Error(`期望 ${expectedIso}，实际是 null`)
  if (new Date(actual).toISOString() !== new Date(expectedIso).toISOString()) {
    throw new Error(`期望 ${expectedIso}，实际是 ${actual}`)
  }
}
