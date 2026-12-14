import { and, eq, getTableColumns, gt, sql, type SQL } from 'drizzle-orm'
import { feishuAuthorizations, feishuSubscriptions } from '../../db/schema.js'
import { StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { JobsService, lockRunningJob } from '../jobs.js'
import { FeishuApiError, type FeishuReadClient } from './api.js'
import { FeishuOAuth } from './oauth.js'

type Subscription = typeof feishuSubscriptions.$inferSelect & { authorizationId: string }

export class FeishuPoll {
  private readonly jobs: JobsService

  constructor(
    private readonly deps: AppDeps,
    private readonly oauth = new FeishuOAuth(deps),
  ) {
    this.jobs = new JobsService(deps)
  }

  async tick() {
    if (!this.oauth.configured) return null
    const subscriptions = await this.deps.db
      .select({
        ...getTableColumns(feishuSubscriptions),
        authorizationId: feishuAuthorizations.id,
      })
      .from(feishuSubscriptions)
      .innerJoin(feishuAuthorizations, eq(feishuSubscriptions.userId, feishuAuthorizations.userId))
      .where(gt(feishuAuthorizations.refreshExpiresAt, new Date()))
      .orderBy(feishuSubscriptions.userId, feishuSubscriptions.groupId)
    if (subscriptions.length === 0) return null
    const lease = await this.jobs.acquire(null, 'feishu_poll', 'cron')
    if (lease.alreadyRunning) return null
    // 分页请求不占锁。暂存、推进游标和记录失败时，重新锁定本次运行。
    const activeLease = lockRunningJob(lease.run.id)

    const stats = { groups: subscriptions.length, succeeded: 0, failed: 0, ignored: 0, messages: 0 }
    const cutoff = Math.floor(Date.now() / 1000)
    let currentUser: string | undefined
    let reader: Awaited<ReturnType<FeishuOAuth['reader']>> | null = null
    let authorizationError: unknown
    for (const group of subscriptions) {
      try {
        if (group.userId !== currentUser) {
          currentUser = group.userId
          reader = null
          try {
            reader = await this.oauth.reader(group.userId)
          } catch (cause) {
            authorizationError = cause
          }
        }
        if (!reader) throw authorizationError
        const count =
          reader.authorizationId === group.authorizationId
            ? await this.read(group, reader.client, cutoff, activeLease)
            : null
        if (count === null) stats.ignored++
        else {
          stats.succeeded++
          stats.messages += count
        }
      } catch (cause) {
        const message =
          cause instanceof FeishuApiError
            ? `${cause.message}（HTTP ${cause.status ?? '无'}，飞书错误码 ${cause.code ?? '无'}，日志号 ${cause.logId ?? '无'}）`
            : cause instanceof StateConflictError
              ? cause.message
              : cause instanceof Error
                ? `${cause.name}: ${cause.message}`
                : '飞书同步遇到未知异常'
        const [updated] = await this.deps.db
          .update(feishuSubscriptions)
          .set({ lastError: message.slice(0, 1000) })
          .where(and(this.snapshot(group), activeLease))
          .returning({ id: feishuSubscriptions.id })
        if (!updated) {
          stats.ignored++
          continue
        }
        stats.failed++
        await this.jobs.recordFailure(lease.run.id, {
          source: 'feishu',
          stage: 'fetch',
          itemRef: group.groupId,
          expected: '订阅群的消息分页完整返回',
          actual: message,
          message: '飞书订阅群同步失败',
        })
      }
    }
    return this.jobs.finish(
      lease.run.id,
      stats.failed === 0 ? 'success' : stats.succeeded > 0 ? 'partial' : 'failed',
      { stats },
    )
  }

  private async read(
    group: Subscription,
    client: FeishuReadClient,
    cutoff: number,
    activeLease: SQL,
  ) {
    const lower = group.cursor.getTime()
    if (lower >= cutoff * 1000) return null
    // 与保存结果共用授权检查，且先锁定授权，再锁定订阅。
    const activeAuthorization = sql`exists (
      select 1 from feishu_authorizations
      where user_id = ${group.userId}::uuid and id = ${group.authorizationId}::uuid
        and refresh_expires_at > now() for share
    )`
    const activeWindow = and(this.snapshot(group), activeLease, activeAuthorization)
    let pageToken: string | undefined
    const visited = new Set<string>()
    let stored = 0
    do {
      const [active] = await this.deps.db
        .select({ id: feishuSubscriptions.id })
        .from(feishuSubscriptions)
        .where(activeWindow)
      if (!active) return null
      const page = await client.listMessages({
        groupId: group.groupId,
        startMs: lower,
        endMs: cutoff * 1000,
        ...(pageToken ? { pageToken } : {}),
      })
      const lockGroup = sql`
        select id from feishu_subscriptions
        where ${activeWindow} for update
      `
      const insertPage = this.deps.db.execute(sql`
        with active as (${lockGroup}), added as (
          insert into feishu_inbox (subscription_id, message_id, sent_at, text, file)
          select active.id, msg.id, to_timestamp(msg.ms / 1000.0), msg.text, msg.file
          from active cross join jsonb_to_recordset(${JSON.stringify(
            page.items.map((message) => ({
              id: message.id,
              ms: message.createdAtMs,
              text: message.text,
              file: message.file ?? null,
            })),
          )}::jsonb) as msg(id text, ms bigint, text text, file jsonb)
          on conflict do nothing returning 1
        )
        select (select count(*)::int from added) as count from active
      `)
      // 首次成功取页时替换失败轮次的暂存记录，保留已通过完整窗口的待处理通知。
      // 清理和写入同事务，避免撤回或更正后的消息携带上一轮的正文。
      const saved = pageToken
        ? await insertPage
        : (
            await this.deps.db.batch([
              this.deps.db.execute(sql`
                with active as (${lockGroup})
                delete from feishu_inbox i using active
                where i.subscription_id = active.id and i.processed_at is null
                  and i.sent_at >= ${group.cursor.toISOString()} and i.sent_at < to_timestamp(${cutoff})
              `),
              insertPage,
            ])
          )[1]
      const row = saved.rows[0]
      if (!row) return null
      stored += Number(row.count)
      pageToken = page.nextPageToken ?? undefined
      if (pageToken && visited.has(pageToken)) throw new Error('飞书群消息分页位置重复')
      if (pageToken) visited.add(pageToken)
    } while (pageToken)

    const [updated] = await this.deps.db
      .update(feishuSubscriptions)
      .set({ cursor: new Date(cutoff * 1000), lastError: null })
      .where(activeWindow)
      .returning({ id: feishuSubscriptions.id })
    return updated ? stored : null
  }

  private snapshot(group: Subscription) {
    return and(eq(feishuSubscriptions.id, group.id), eq(feishuSubscriptions.cursor, group.cursor))
  }
}
