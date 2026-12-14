import { and, eq, sql, type SQL } from 'drizzle-orm'
import {
  feishuSettingsSchema,
  feishuSubscriptionSchema,
  type AgentFeishuChange,
  type FeishuAddMode,
} from '@tm/shared/contracts'
import {
  credentials,
  feishuAuthorizations,
  feishuOAuthStates,
  feishuSubscriptions,
} from '../../db/schema.js'
import { NotFoundError, StateConflictError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { FeishuOAuth } from './oauth.js'

export class FeishuSubscriptions {
  constructor(
    private readonly deps: AppDeps,
    private readonly oauth = new FeishuOAuth(deps),
  ) {}

  async settings(userId: string) {
    const [[auth], subscriptions] = await Promise.all([
      this.deps.db
        .select({ expiresAt: feishuAuthorizations.refreshExpiresAt })
        .from(feishuAuthorizations)
        .where(eq(feishuAuthorizations.userId, userId)),
      this.deps.db
        .select({
          groupId: feishuSubscriptions.groupId,
          groupName: feishuSubscriptions.groupName,
          mode: feishuSubscriptions.mode,
          lastError: sql<string | null>`coalesce(${feishuSubscriptions.lastError}, (
            select i.last_error from feishu_inbox i
            where i.subscription_id = ${feishuSubscriptions.id} and i.processed_at is null
              and i.last_error is not null
            order by i.sent_at desc limit 1
          ), case when not exists (
            select 1 from ${credentials} c where c.user_id = ${feishuSubscriptions.userId}
              and c.kind = 'ai'
          ) and exists (
            select 1 from feishu_inbox i where i.subscription_id = ${feishuSubscriptions.id}
              and i.processed_at is null and i.sent_at < ${feishuSubscriptions.cursor}
          ) then '在设置里配置 AI 密钥后，助手会继续处理已收到的飞书通知。' end)`,
        })
        .from(feishuSubscriptions)
        .where(eq(feishuSubscriptions.userId, userId))
        .orderBy(feishuSubscriptions.groupName),
    ])
    return feishuSettingsSchema.parse({
      configured: this.oauth.configured,
      authorization: !auth
        ? 'disconnected'
        : auth.expiresAt <= new Date()
          ? 'expired'
          : 'connected',
      subscriptions,
    })
  }

  async groups(userId: string, pageToken?: string) {
    const { client } = await this.oauth.reader(userId)
    return client.listGroups(pageToken)
  }

  async subscribe(userId: string, groupId: string, mode: FeishuAddMode) {
    // 已订阅群改规则只需本地数据库，飞书暂时不可用时也能改。
    const [existing] = await this.setMode(userId, groupId, mode)
    if (existing) return feishuSubscriptionSchema.parse(existing)

    const { group, authorizationId } = await this.findGroup(userId, groupId)
    const result = await this.deps.db.execute(this.insert(userId, authorizationId, group, mode))
    const subscribed = result.rows[0]
    if (!subscribed)
      throw new StateConflictError('飞书授权已变更或失效，请检查授权后重新选择群', null)
    return feishuSubscriptionSchema.parse(subscribed)
  }

  async current(userId: string, groupId: string) {
    const [row] = await this.deps.db
      .select()
      .from(feishuSubscriptions)
      .where(this.belongsTo(userId, groupId))
    return row ?? null
  }

  async findGroup(userId: string, groupId: string) {
    const { client, authorizationId } = await this.oauth.reader(userId)
    let pageToken: string | undefined
    const visited = new Set<string>()
    do {
      const page = await client.listGroups(pageToken)
      const group = page.items.find(({ id }) => id === groupId)
      if (group) return { group, authorizationId }
      pageToken = page.nextPageToken ?? undefined
      if (pageToken && visited.has(pageToken)) throw new Error('飞书群列表分页位置重复')
      if (pageToken) visited.add(pageToken)
    } while (pageToken)
    throw new NotFoundError('飞书群', groupId)
  }

  async unsubscribe(userId: string, groupId: string) {
    await this.remove(userId, groupId)
  }

  /** 订阅写入与助理的确认回执在同一条 SQL 内执行。 */
  async confirmedChange(userId: string, change: AgentFeishuChange, guard: SQL): Promise<SQL> {
    const { groupId, groupName, before, mode } = change
    if (!before && mode) {
      const { group, authorizationId } = await this.findGroup(userId, groupId)
      if (group.name !== groupName)
        throw new StateConflictError('飞书群名称已变更，请让助理重新核对', null)
      return this.insert(userId, authorizationId, group, mode, guard)
    }
    if (!before) throw new StateConflictError('缺少当前订阅，请让助理重新核对', null)
    const expected = and(
      guard,
      eq(feishuSubscriptions.id, before.id),
      eq(feishuSubscriptions.mode, before.mode),
      eq(feishuSubscriptions.groupName, groupName),
    )
    return mode
      ? this.setMode(userId, groupId, mode, expected).getSQL()
      : this.remove(userId, groupId, expected).getSQL()
  }

  async disconnect(userId: string) {
    await this.deps.db.batch([
      this.deps.db.delete(feishuOAuthStates).where(eq(feishuOAuthStates.userId, userId)),
      this.deps.db.delete(feishuAuthorizations).where(eq(feishuAuthorizations.userId, userId)),
    ])
  }

  private insert(
    userId: string,
    authorizationId: string,
    group: { id: string; name: string },
    mode: FeishuAddMode,
    guard?: SQL,
  ) {
    return sql`
      insert into feishu_subscriptions (user_id, group_id, group_name, mode, cursor)
      select user_id, ${group.id}, ${group.name}, ${mode}, date_trunc('milliseconds', clock_timestamp())
      from (
        select user_id from feishu_authorizations
        where user_id = ${userId} and id = ${authorizationId}
          and refresh_expires_at > clock_timestamp()
          ${guard ? sql`and ${guard}` : sql.empty()}
        for share
      ) auth
      on conflict (user_id, group_id) do ${guard ? sql`nothing` : sql`update set mode = excluded.mode`}
      returning group_id as "groupId", group_name as "groupName", mode, last_error as "lastError"
    `
  }

  private setMode(userId: string, groupId: string, mode: FeishuAddMode, guard?: SQL) {
    return this.deps.db
      .update(feishuSubscriptions)
      .set({ mode })
      .where(and(this.belongsTo(userId, groupId), guard))
      .returning()
  }

  private remove(userId: string, groupId: string, guard?: SQL) {
    return this.deps.db
      .delete(feishuSubscriptions)
      .where(and(this.belongsTo(userId, groupId), guard))
      .returning({ id: feishuSubscriptions.id })
  }

  private belongsTo(userId: string, groupId: string) {
    return and(eq(feishuSubscriptions.userId, userId), eq(feishuSubscriptions.groupId, groupId))
  }
}
