/**
 * 任务执行记录与失败条目 —— **失败可见性**的落点。
 *
 * ## 为什么必须有这一层
 *
 * Vercel Hobby 的 cron：**失败不重试、best effort 投递、运行日志只留 1 小时**。
 * 没有持久化的执行记录，「抓取连续失败一周而用户毫无察觉」是必然结果
 * （见 `ARCHITECTURE.md` 安全与数据完整性约定）。
 *
 * ## 幂等锁为什么要「带租约」
 *
 * 唯一索引 `uq_job_runs_running` 保证同一 `(kind, user_id)` 同时只有一条 `running`。
 * 但 `waitUntil` 崩溃时**不会有人来把状态改回去**，于是那行永远停在 `running`，
 * 从此再也拿不到锁 —— 系统静默瘫痪。所以租约到期（`started_at` 超过 10 分钟）
 * 必须能被新请求接管。
 *
 * ## 铁律在这一层的落地
 *
 * - `acquire` 返回 `alreadyRunning: true` 时**不静默排队、也不假装开始**，
 *   调用方要把它原样告诉用户（`docs/drafts/数据一致性与任务可靠性设计.md` §5.4）
 * - `recordFailure` **强制 4 KB 截断并同时写 `actual_full_length`** ——
 *   截断必须留痕，否则「看起来像完整内容」比不存更糟
 * - `finish` 只要该次运行有失败条目，状态就**不能是 `success`**（规则 4）
 */
import { and, desc, eq, isNull, lt, ne, notInArray, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { ingestFailures, jobRuns } from '../db/schema.js'
import type {
  Failure,
  FailureSource,
  FailureStage,
  JobKind,
  JobRun,
  JobStatus,
} from '@tm/shared/contracts'
import { StateConflictError } from '../lib/errors.js'
import type { AppDeps } from '../types.js'
import type { Database } from '../db/client.js'

/** 租约时长：超过它仍停在 `running` 的运行视为已崩溃，可被接管 */
export const LEASE_MS = 10 * 60 * 1000
const ELEARNING_DISPATCH_LEASE_MS = 60 * 60 * 1000
const ELEARNING_REFRESH_INTERVAL_MS = 15 * 60 * 1000

/** 只在副作用所在的事务内使用。已被回收的运行无法再取得写入资格。 */
export function lockRunningJob(runId: string) {
  return sql`exists (
    select 1 from job_runs where id = ${runId}::uuid and status = 'running' for update
  )`
}

export class RunningJobEnded extends Error {}

function requireRunningJob(runId: string) {
  return sql`select 1 / (case when ${lockRunningJob(runId)} then 1 else 0 end) as active_lease`
}

/** 运行检查和写入共用事务，回收旧运行后拒绝其余写入。 */
export async function writeForRunningJob<T extends BatchItem<'pg'>>(
  db: Database,
  runId: string,
  write: T,
  ...effects: BatchItem<'pg'>[]
): Promise<T['_']['result']> {
  try {
    const [, result] = await db.batch([db.execute(requireRunningJob(runId)), write, ...effects] as const)
    return result
  } catch (cause) {
    if (hasPostgresErrorCode(cause, '22012')) {
      const [run] = await db
        .select({ status: jobRuns.status })
        .from(jobRuns)
        .where(eq(jobRuns.id, runId))
      if (run && run.status !== 'running') throw new RunningJobEnded('同步运行已结束')
    }
    throw cause
  }
}

/** `actual` 的截断上限（4 KB）—— 与 `docs/drafts/数据一致性与任务可靠性设计.md` §1.4 一致 */
export const ACTUAL_MAX_BYTES = 4 * 1024

export type SchoolSyncScope = 'full' | 'elearning' | 'academic'

function syncScope(detail: unknown): SchoolSyncScope {
  const scope = (detail as { scope?: unknown } | null)?.scope
  return scope === 'elearning' || scope === 'academic' ? scope : 'full'
}

/** 拿到锁的结果 */
export interface LeaseResult {
  run: JobRun
  /** 已有同 kind 的运行在跑（**不是**这次拿到的）—— 调用方必须把它告诉用户 */
  alreadyRunning: boolean
  scope: SchoolSyncScope
}

/** 一次运行的统计。形状由各任务自定，落进 `job_runs.stats` */
export type RunStats = Record<string, number>

/** 作业清单、课程规则发现和不可见标记只跟随 eLearning 的完整结果发布。 */
export type ElearningSyncResult =
  | { status: 'failed' }
  | {
      status: 'success'
      userId: string
      statements: SQL[]
      markedMissing: number
      nonBlockingFailureIds: readonly string[]
    }

export class JobsService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  /**
   * 抢一次运行的锁。
   *
   * 顺序（三步都不能省）：
   *   1. **先回收过期租约** —— 把 `running` 但租约已过的行标成 `failed`。
   *      不先做这步，崩溃留下的行会永久占住唯一索引。
   *   2. 尝试插入 `running` 行。成功即拿到锁。
   *   3. 插入撞唯一索引（23505）说明确实有活着的运行在跑 → 返回它，
   *      且 `alreadyRunning: true`。**不静默排队。**
   *
   * 为什么用「插入撞唯一索引」而不是「先查后插」：后者在并发下有竞态窗口，
   * 定时抓取与手动同步同时到达正是旧项目的竞态来源。
   */
  async acquire(
    userId: string | null,
    kind: JobKind,
    trigger: 'cron' | 'manual',
    scope: SchoolSyncScope = 'full',
  ): Promise<LeaseResult> {
    await this.reapExpiredLeases(userId, kind)

    try {
      const inserted = await this.db
        .insert(jobRuns)
        .values({
          userId,
          kind,
          trigger,
          status: 'running',
          ...(userId !== null && kind === 'daily_sync' ? { detail: { scope } } : {}),
        })
        .returning()

      const row = inserted[0]
      if (row === undefined) throw new Error('acquire：returning() 没有返回行（这不该发生）')
      return { run: toJobRun(row), alreadyRunning: false, scope: syncScope(row.detail) }
    } catch (cause) {
      if (!hasPostgresErrorCode(cause, '23505')) throw cause

      // 撞了唯一索引 = 有活着的 running。把它查出来原样返回。
      const existing = await this.db
        .select()
        .from(jobRuns)
        .where(and(matchUser(userId), eq(jobRuns.kind, kind), eq(jobRuns.status, 'running')))
        .limit(1)

      const row = existing[0]
      if (row === undefined) {
        // 撞了唯一索引却查不到 running 行：说明刚才那次 reap 与本查询之间状态变了。
        // 不猜、不静默重试 —— 静默重试会掩盖真实问题。
        throw new StateConflictError(
          `任务 ${kind} 的唯一索引冲突，但查不到对应的 running 记录（并发状态异常）`,
          { userId, kind },
        )
      }
      return { run: toJobRun(row), alreadyRunning: true, scope: syncScope(row.detail) }
    }
  }

  /**
   * 回收**租约已过期**的 `running` 行：标为 `failed` 并留下原因。
   *
   * 为什么不删掉：删了就看不出「有一次运行失踪了」。
   * 标成 `failed` + `error_summary` 才能让人在同步状态里看见它。
   */
  async reapExpiredLeases(userId: string | null, kind: JobKind): Promise<void> {
    const leaseMs = kind === 'elearning_dispatch' ? ELEARNING_DISPATCH_LEASE_MS : LEASE_MS
    const deadline = new Date(Date.now() - leaseMs)
    await this.db
      .update(jobRuns)
      .set({
        status: 'failed',
        finishedAt: new Date(),
        errorSummary: `运行超过租约（${leaseMs / 60_000} 分钟）仍未结束，判定为崩溃并回收`,
      })
      .where(
        and(
          matchUser(userId),
          eq(jobRuns.kind, kind),
          eq(jobRuns.status, 'running'),
          lt(jobRuns.startedAt, deadline),
        ),
      )
  }

  /** 在同一个账号锁内检查学校凭据、最近尝试和正在运行的租约。 */
  async acquireElearningRefresh(userId: string, trigger: 'cron' | 'manual') {
    await this.reapExpiredLeases(userId, 'daily_sync')
    const [, inserted] = await this.db.batch([
      this.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
      this.db.execute<{ id: string }>(sql`
        insert into job_runs (user_id, kind, trigger, detail)
        select c.user_id, 'daily_sync', ${trigger}, '{"scope":"elearning"}'::jsonb
        from credentials c
        where c.user_id = ${userId}::uuid and c.kind = 'fudan'
          and not exists (
            select 1 from job_runs r
            where r.user_id = c.user_id and r.kind = 'daily_sync'
              and (r.status = 'running' or (
                coalesce(r.finished_at, r.started_at) >= now() - ${ELEARNING_REFRESH_INTERVAL_MS} * interval '1 millisecond'
                and r.started_at >= c.updated_at
                and (r.detail->>'scope' = 'elearning' or r.detail->>'requestedScope' = 'elearning'
                  or r.detail->'sources'->'elearning' is not null)
              ))
          )
        on conflict do nothing returning id
      `),
    ])
    return inserted.rows[0]?.id ?? null
  }

  /**
   * 结束一次运行。
   *
   * ⚠️ **规则 4 的落地**：调用方报 `success` 但这一轮存在失败条目时，
   * 这里**强制降级为 `partial`** 并把原因写进 `error_summary`。
   * 「部分失败不等于成功」不能只靠调用方自觉 —— 它是铁律，放在这里才是结构性的。
   *
   * @param stats 结构化统计，如 `{ coursesCreated: 3, failures: 1 }`
   */
  async finish(
    runId: string,
    status: Exclude<JobStatus, 'running'>,
    options: {
      stats?: RunStats
      errorSummary?: string
      elearning?: ElearningSyncResult
    } = {},
  ): Promise<JobRun> {
    const failureCount = await this.countFailures(runId)

    let finalStatus: Exclude<JobStatus, 'running'> = status
    let errorSummary: string | null = options.errorSummary ?? null

    if (failureCount > 0 && status === 'success') {
      finalStatus = 'partial'
      const downgrade =
        `本轮有 ${failureCount} 条失败条目，状态由 success 降级为 partial` +
        '（部分失败不等于成功）'
      errorSummary = errorSummary === null ? downgrade : `${errorSummary}；${downgrade}`
    }

    const elearning = options.elearning
    const effects =
      status === 'success' &&
      elearning?.status === 'success' &&
      (failureCount === 0 ||
        (await this.countFailures(runId, 'fudan_elearning', elearning.nonBlockingFailureIds)) === 0)
        ? elearning
        : undefined
    const stats = options.stats
    const update = this.db
      .update(jobRuns)
      .set({
        status: finalStatus,
        finishedAt: new Date(),
        errorSummary,
        stats:
          stats && effects
            ? { ...stats, markedMissing: (stats['markedMissing'] ?? 0) + effects.markedMissing }
            : (stats ?? null),
        ...(elearning && {
          detail: sql`coalesce(${jobRuns.detail}, '{}'::jsonb) ||
            jsonb_build_object('sources', coalesce(${jobRuns.detail}->'sources', '{}'::jsonb) ||
            jsonb_build_object('elearning', jsonb_build_object('status', ${effects ? 'success' : 'failed'}::text)))`,
        }),
      })
      .where(and(eq(jobRuns.id, runId), eq(jobRuns.status, 'running')))
      .returning()

    // 清单来源和发现共用事务，教务、用户改动冲突和独立的详情失败仍计入整轮结果。
    let updated
    try {
      updated = effects
        ? (
            await this.db.batch([
              this.db.execute(sql`select id from users where id=${effects.userId}::uuid for update`),
              // 持有运行记录直到发布完成。若已被接管，断言使后续发布语句都不会执行。
              this.db.execute(requireRunningJob(runId)),
              update,
              ...effects.statements.map((statement) => this.db.execute(statement)),
            ])
          )[2]
        : await update
    } catch (cause) {
      if (!hasPostgresErrorCode(cause, '22012')) throw cause
      const settled = await this.settled(runId)
      if (!settled) throw cause
      return toJobRun(settled)
    }

    const row = updated[0] ?? (await this.settled(runId))
    if (row === undefined) throw new Error(`finish：找不到运行 ${runId}（这不该发生）`)
    return toJobRun(row)
  }

  private async settled(runId: string) {
    const [row] = await this.db
      .select()
      .from(jobRuns)
      .where(and(eq(jobRuns.id, runId), ne(jobRuns.status, 'running')))
    return row
  }

  /**
   * 记一条失败条目。
   *
   * **4 KB 截断是强制的**：数据库约束（`ck_failures_truncation_labeled`）
   * 只能保证「要么没截断、要么标了长度」，**截断本身必须在应用层做对**。
   * 所以 `actual` 一律经过 `truncateToBytes()`，调用方**无法**绕过它写进原始全文。
   *
   * @param actual 实际内容片段（原始响应体 / 出错位置上下文）。超长会被截断并标注长度
   * @returns 落库后的失败条目（含 `actualFullLength`，界面据此显示「已截断」）
   */
  async recordFailure(
    runId: string,
    failure: {
      source: FailureSource
      stage: FailureStage
      message: string
      itemRef?: string | null
      expected?: string | null
      actual?: string | null
    },
    runningOnly = false,
  ): Promise<Failure> {
    const truncated = truncateToBytes(failure.actual ?? null, ACTUAL_MAX_BYTES)

    const insert = this.db
      .insert(ingestFailures)
      .values({
        jobRunId: runId,
        source: failure.source,
        stage: failure.stage,
        itemRef: failure.itemRef ?? null,
        expected: failure.expected ?? null,
        actual: truncated.text,
        // 有值即表示被截断过 —— 没截断时保持 null，不写一个等于长度的冗余值
        actualFullLength: truncated.fullLength,
        message: failure.message,
      })
      .returning()

    const inserted = runningOnly ? await writeForRunningJob(this.db, runId, insert) : await insert
    const row = inserted[0]
    if (row === undefined) throw new Error('recordFailure：returning() 没有返回行（这不该发生）')
    return toFailure(row)
  }

  /** 某次运行的失败条数 */
  async countFailures(
    runId: string,
    source?: FailureSource,
    excludeIds: readonly string[] = [],
  ): Promise<number> {
    const rows = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(ingestFailures)
      .where(
        and(
          eq(ingestFailures.jobRunId, runId),
          source === undefined ? undefined : eq(ingestFailures.source, source),
          excludeIds.length === 0 ? undefined : notInArray(ingestFailures.id, [...excludeIds]),
        ),
      )
    return rows[0]?.count ?? 0
  }

  async readSyncRun(userId: string, runId: string) {
    const [run] = await this.db
      .select()
      .from(jobRuns)
      .where(and(eq(jobRuns.userId, userId), eq(jobRuns.kind, 'daily_sync'), eq(jobRuns.id, runId)))
    if (!run) return null
    const detail = run.detail as {
      scope?: unknown
      sources?: { elearning?: { status?: unknown } }
    } | null
    const elearningStatus = detail?.sources?.elearning?.status
    // 旧全量运行只有整轮成功可以证明作业已刷新，部分失败需要来源成功记录。
    const legacySuccess =
      run.status === 'success' && detail?.scope === undefined && elearningStatus === undefined
    return {
      ...toJobRun(run),
      scope: syncScope(detail),
      semesterDiscoveryPending: run.status === 'success' && Boolean(
        (run.stats as RunStats | null)?.awaitingSemester ||
        (run.stats as RunStats | null)?.semesterDiscoveryDeferred,
      ),
      elearningSucceeded:
        (run.status === 'success' || run.status === 'partial') &&
        (elearningStatus === 'success' || legacySuccess),
    }
  }

  async expandSyncScope(runId: string) {
    await this.db
      .update(jobRuns)
      .set({
        detail: sql`coalesce(${jobRuns.detail}, '{}'::jsonb) ||
          '{"scope":"full","requestedScope":"elearning"}'::jsonb`,
      })
      .where(and(eq(jobRuns.id, runId), eq(jobRuns.status, 'running')))
  }

  /** 持有账号的同步租约时，为凌晨和作业查新共用一次学期发现。 */
  async claimSemesterDiscovery(userId: string, runId: string, date: string) {
    const updated = await this.db.execute(sql`
      update job_runs as active
      set detail = coalesce(active.detail, '{}'::jsonb) ||
        jsonb_build_object('semesterDiscoveryOn', ${date}::text)
      from credentials c
      where active.id = ${runId}::uuid and active.user_id = ${userId}::uuid
        and active.kind = 'daily_sync' and active.status = 'running'
        and c.user_id = active.user_id and c.kind = 'fudan'
        and not exists (
          select 1 from job_runs prior where prior.user_id = active.user_id
            and prior.kind = 'daily_sync' and prior.id <> active.id
            and prior.started_at >= c.updated_at
            and prior.detail->>'semesterDiscoveryOn' = ${date}
        )
      returning active.id
    `)
    return updated.rows.length > 0
  }

  async syncFailureReasons(runId: string, source?: FailureSource) {
    const reasons = await this.db
      .select({
        source: ingestFailures.source,
        stage: ingestFailures.stage,
        message: ingestFailures.message,
      })
      .from(ingestFailures)
      .where(
        and(
          eq(ingestFailures.jobRunId, runId),
          source === undefined ? undefined : eq(ingestFailures.source, source),
        ),
      )
      .orderBy(desc(ingestFailures.createdAt), desc(ingestFailures.id))
      .limit(3)
    return reasons.map((reason) => ({ ...reason, message: reason.message.slice(0, 500) }))
  }

  /**
   * 指定范围的同步状态，设置页默认读取全量。客户端据此回答三个问题：
   * 「数据是什么时候的」「上次同步成功了吗」「失败原因是什么」。
   *
   * `lastRun` 取**最近一次**（含失败与正在进行）；`failures` 只取该次的，
   * 因为用户要看的是「这次为什么没成」，不是历年失败堆积。
   */
  async status(userId: string, scope: SchoolSyncScope = 'full'): Promise<{
    lastRun: JobRun | null
    failures: Failure[]
    running: boolean
  }> {
    // 响应后的任务若被平台中断，状态轮询本身也应回收租约，否则按钮会永久显示同步中。
    await this.reapExpiredLeases(userId, 'daily_sync')
    const runs = await this.db
      .select()
      .from(jobRuns)
      .where(
        and(
          eq(jobRuns.userId, userId),
          eq(jobRuns.kind, 'daily_sync'),
          sql`coalesce(${jobRuns.detail}->>'scope', 'full') = ${scope}`,
        ),
      )
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(1)

    const last = runs[0]
    if (last === undefined) return { lastRun: null, failures: [], running: false }

    const failures = await this.db
      .select()
      .from(ingestFailures)
      .where(eq(ingestFailures.jobRunId, last.id))
      .orderBy(desc(ingestFailures.createdAt), desc(ingestFailures.id))

    return {
      lastRun: toJobRun(last),
      failures: failures.map(toFailure),
      running: last.status === 'running',
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数辅助
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 按**字节**截断（不是字符）。
 *
 * 为什么按字节：`actual` 装的是外部响应体的片段，可能含多字节 UTF-8
 * （中文课名、HTML 里的中文），而「4 KB」是字节量。
 * 按字符截断会让实际存进去的字节数随内容浮动，上限就不再是上限。
 *
 * 截断点上若正好切开一个多字节字符，**退回到该字符之前**，
 * 避免存进半个字符（那会变成乱码，比截断更糟）。
 *
 * @returns `fullLength` **非 null 即表示截断过**（原始字节数）
 */
export function truncateToBytes(
  input: string | null,
  maxBytes: number,
): { text: string | null; fullLength: number | null } {
  if (input === null) return { text: null, fullLength: null }

  const bytes = new TextEncoder().encode(input)
  if (bytes.length <= maxBytes) return { text: input, fullLength: null }

  // 先按字节切，再退到合法的 UTF-8 边界（连续字节的最高两位是 10）
  let end = maxBytes
  while (end > 0 && ((bytes[end] ?? 0) & 0b1100_0000) === 0b1000_0000) end--

  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
  return { text, fullLength: bytes.length }
}

/**
 * 读取 Postgres 错误码，支持多层驱动包装。
 *
 * drizzle 会把驱动错误包进 `DrizzleQueryError`，真正的 `code` 在 `cause` 上
 * （已实测：`DrizzleQueryError.cause` = `NeonDbError`，其 `code` 是 `'23505'`）。
 * 所以必须**逐层向下找 code**，只看最外层会漏掉。
 */
export function hasPostgresErrorCode(cause: unknown, code: string): boolean {
  let current: unknown = cause
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    if ('code' in current && current.code === code) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/** `user_id` 匹配条件。`null` = 全局任务，用 `IS NULL` 而不是 `= null` */
function matchUser(userId: string | null) {
  return userId === null ? isNull(jobRuns.userId) : eq(jobRuns.userId, userId)
}

/**
 * ⚠️ 这两个映射函数**故意留在这里**而不是放进 `services/mappers.ts`：
 * 放过去会形成 `jobs.ts ↔ mappers.ts` 的循环 import
 * （mappers 需要 `typeof jobRuns.$inferSelect`，jobs 需要 mapper）。
 * 循环 import 在 ESM 下不报错，但初始化顺序会变得难以推理 —— 不值得。
 */
function toJobRun(row: typeof jobRuns.$inferSelect): JobRun {
  return {
    id: row.id,
    kind: row.kind as JobKind,
    trigger: row.trigger as 'cron' | 'manual',
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
    status: row.status as JobStatus,
    stats: row.stats,
    errorSummary: row.errorSummary,
  }
}

function toFailure(row: typeof ingestFailures.$inferSelect): Failure {
  return {
    id: row.id,
    source: row.source as FailureSource,
    stage: row.stage as FailureStage,
    itemRef: row.itemRef,
    expected: row.expected,
    actual: row.actual,
    actualFullLength: row.actualFullLength,
    message: row.message,
    createdAt: row.createdAt.toISOString(),
  }
}
