import { randomUUID } from 'node:crypto'
import type { FeishuAddMode } from '@tm/shared/contracts'
import { APICallError } from 'ai'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { agentTasks } from '../../db/schema.js'
import type { AppDeps } from '../../types.js'
import { describePlan } from '../agent/preview.js'
import { AgentTasksService } from '../agent/tasks.js'
import { AgentWorksService } from '../agent/works.js'
import { CredentialsService } from '../credentials.js'
import { commitItemPlan, loadItemPlan } from '../items/store.js'
import { FeishuApiError, feishuFileSchema } from './api.js'
import { feishuDocumentLinks, readFeishuContent } from './content.js'
import { extractFeishu } from './extract.js'
import { FeishuOAuth } from './oauth.js'

const claimSchema = z.object({
  subscriptionId: z.uuid(),
  userId: z.uuid(),
  groupName: z.string(),
  messageId: z.string(),
  sentAt: z.coerce.date(),
  text: z.string(),
  file: feishuFileSchema.nullable(),
  retryAt: z.string(),
})
type ClaimedMessage = z.infer<typeof claimSchema>

export class FeishuInbox {
  constructor(private readonly deps: AppDeps) {}

  async tick() {
    const until = Date.now() + 30_000
    for (let i = 0; i < 20 && Date.now() < until; i++) {
      const message = await this.claim()
      if (!message) return
      try {
        await this.deliver(message)
      } catch (cause) {
        // 模型报错可能包含发送的正文与凭据，设置页只显示失败阶段与类别。
        const error = cause instanceof APICallError && cause.statusCode
          ? `助手提取飞书通知失败（模型服务 HTTP ${cause.statusCode}）`
          : `助手处理飞书通知失败（${cause instanceof Error ? cause.name : '未知异常'}）`
        await this.recordError(message, error)
      }
    }
  }

  private async recordError({ subscriptionId, messageId, retryAt }: ClaimedMessage, error: string) {
    await this.deps.db.execute(sql`
      update feishu_inbox set last_error = ${error.slice(0, 1000)}, retry_at = now() + interval '15 minutes'
      where subscription_id = ${subscriptionId}::uuid and message_id = ${messageId}
        and processed_at is null and retry_at = ${retryAt}::timestamptz
    `)
  }

  private async claim() {
    const result = await this.deps.db.execute(sql`
      with pending as (
        select i.subscription_id, i.message_id, s.user_id, s.group_name
        from feishu_inbox i join feishu_subscriptions s on s.id = i.subscription_id
        join feishu_authorizations a on a.user_id = s.user_id and a.refresh_expires_at > now()
        where i.processed_at is null and i.sent_at < s.cursor
          and (i.retry_at is null or i.retry_at <= now())
          and exists (select 1 from credentials c where c.user_id = s.user_id and c.kind = 'ai')
        order by i.sent_at, i.subscription_id, i.message_id limit 1 for update of i skip locked
      )
      update feishu_inbox i set retry_at = date_trunc('milliseconds', now()) + interval '5 minutes'
      from pending p where i.subscription_id = p.subscription_id and i.message_id = p.message_id
      returning i.subscription_id as "subscriptionId", p.user_id as "userId", p.group_name as "groupName",
        i.message_id as "messageId", i.sent_at as "sentAt", i.text, i.file, i.retry_at::text as "retryAt"
    `)
    return result.rows[0] ? claimSchema.parse(result.rows[0]) : null
  }

  private async deliver(message: ClaimedMessage) {
    const { subscriptionId, userId, groupName, messageId, retryAt } = message
    const credential = await new CredentialsService(this.deps).getAiPayload(userId)
    if (!credential) return
    let text: string | null
    try {
      text = await readFeishuContent(
        async () => (await new FeishuOAuth(this.deps).reader(userId)).client,
        { id: messageId, text: message.text, ...(message.file ? { file: message.file } : {}) },
      )
    } catch (cause) {
      const error = cause instanceof FeishuApiError
        ? `${cause.message}（飞书错误码 ${cause.code ?? '无'}，日志号 ${cause.logId ?? '无'}）`
        : cause instanceof Error ? cause.message : '飞书正文读取失败'
      await this.recordError(message, error)
      return
    }
    const { commands, question, questionEvidence, past } = text === null
      ? { commands: [], question: null, questionEvidence: null, past: false }
      : await extractFeishu(this.deps, credential.apiKey, { ...message, text })
    const authorization = sql`a.user_id = ${userId}::uuid and a.refresh_expires_at > now()`
    const subscription = await this.deps.db.execute<{ mode: FeishuAddMode }>(sql`
      select s.mode from feishu_subscriptions s
      join feishu_authorizations a on a.user_id = s.user_id
      where s.id = ${subscriptionId}::uuid and ${authorization}
    `)
    const mode = subscription.rows[0]?.mode
    if (!mode) return
    const automatic = mode === 'automatic' && commands.length > 0 && !past
    const row = sql`i.subscription_id = ${subscriptionId}::uuid and i.message_id = ${messageId}
      and i.processed_at is null and i.retry_at = ${retryAt}::timestamptz`
    // 按解除授权的级联顺序加锁，确保检查和保存之间授权不会被撤回或标记失效。
    const lock = sql`
      with authorized as materialized (
        select user_id from feishu_authorizations where user_id = ${userId}::uuid for share
      ), subscribed as materialized (
        select s.id from feishu_subscriptions s join authorized a on a.user_id = s.user_id
        where s.id = ${subscriptionId}::uuid for update of s
      )
      select i.message_id from subscribed s join feishu_inbox i on i.subscription_id = s.id
      where ${row} for update of i
    `
    const eligible = sql`${row} and exists (
      select 1 from feishu_subscriptions s join feishu_authorizations a on a.user_id = s.user_id
      where s.id = i.subscription_id and ${authorization} and s.mode = ${mode} and i.sent_at < s.cursor
    )`
    const claim = sql`update feishu_inbox i set processed_at = now(), retry_at = null,
      text = '', file = null, last_error = null
      where ${eligible} returning i.message_id`
    if (commands.length === 0 && !question) {
      await this.deps.db.batch([this.deps.db.execute(lock), this.deps.db.execute(claim)])
      return
    }

    const id = randomUUID()
    const conversation = await new AgentWorksService(this.deps).main(userId)
    const { plan, snapshot } = await loadItemPlan(this.deps, userId)
    for (const command of commands) plan.apply(command, 'feishu')
    const preview = commands.length ? describePlan(plan) : null
    const outcome = automatic
      ? '已按这个群的规则添加下方安排。'
      : commands.length
        ? past
          ? '这条通知含有已经开始或截止的安排，请先核对时间。'
          : '我从这条通知整理了下方安排。'
        : null
    const group = groupName.replace(/[\r\n`]/g, ' ')
    const original = [
      message.file ? `附件：${message.file.name}` : message.text,
      questionEvidence && !message.text.includes(questionEvidence) ? questionEvidence : null,
    ]
      .filter(Boolean)
      .join('\n')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n')
    const links = feishuDocumentLinks(message.text)
    const sources = links
      .map((url, index) => `[打开飞书原文${links.length > 1 ? ` ${index + 1}` : ''}](${url})`)
      .join(' · ')
    const reply = [`来自飞书群 \`${group}\`。`, outcome, question, sources, original]
      .filter(Boolean)
      .join('\n\n')
    const summary = [`飞书群「${group}」的通知`, outcome, question].filter(Boolean).join(' ')
    const messages = [{ requestId: id, role: 'assistant' as const, text: reply }]
    if (automatic) {
      await commitItemPlan(this.deps, userId, snapshot, plan, {
        lock,
        guard: sql`exists (select 1 from feishu_inbox i where ${eligible})`,
        tail: [
          this.deps.db
            .insert(agentTasks)
            .values({
              id,
              userId,
              conversationId: conversation.id,
              status: 'verification_pending',
              mode: 'execute',
              source: 'feishu',
              summary,
              messages,
              plan: commands,
              preview,
              committedAt: sql`now()`,
              changes: plan.changes(),
            })
            .getSQL(),
          claim,
        ],
      })
      await new AgentTasksService(this.deps).get(userId, id)
      return
    }
    await this.deps.db.batch([
      this.deps.db.execute(lock),
      this.deps.db.execute(sql`
        with processed as (${claim})
        insert into agent_tasks (id, user_id, conversation_id, status, mode, source, summary, messages, plan, preview)
        select ${id}::uuid, ${userId}::uuid, ${conversation.id}::uuid, ${commands.length ? 'preview' : 'needs_input'},
          'preview', 'feishu', ${summary}, ${JSON.stringify(messages)}::jsonb, ${preview ? JSON.stringify(commands) : null}::jsonb,
          ${preview ? JSON.stringify(preview) : null}::jsonb
        from processed
      `),
    ])
  }
}
