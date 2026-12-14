import { createHash, randomBytes } from 'node:crypto'
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { feishuAuthorizations, feishuOAuthStates } from '../../db/schema.js'
import { decryptJson, encryptJson } from '../../lib/credentialCrypto.js'
import { StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'
import { FeishuApiError, FeishuReadClient, readFeishuJson, requestFeishu } from './api.js'

export const feishuCallbackPath = '/api/v1/feishu/callback'
const authorizeUrl = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize'
const tokenUrl = 'https://accounts.feishu.cn/oauth/v3/token'
const scopes = [
  'offline_access',
  'im:chat:read',
  'im:message:readonly',
  'im:message.group_msg:get_as_user',
  'im:resource',
  'wiki:node:read',
  'docx:document:readonly',
]
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token_expires_in: z.number().int().positive(),
})
const tokenErrorSchema = z.object({
  code: z.number().optional(),
})
// 飞书要求过期、撤销和已使用的刷新凭据重新授权。
const reauthorizationCodes = new Set([20037, 20064, 20073])

const digest = (value: string) => createHash('sha256').update(value).digest('base64url')
const expired = () => new StateConflictError('飞书授权已失效，请重新授权', null)

export class FeishuOAuth {
  constructor(
    private readonly deps: AppDeps,
    private readonly request: typeof fetch = deps.feishuRequest ?? fetch,
  ) {}

  get configured() {
    return Boolean(this.deps.env.FEISHU_APP_ID && this.deps.env.FEISHU_APP_SECRET)
  }

  private get callbackUrl() {
    return new URL(feishuCallbackPath, this.deps.env.PUBLIC_BASE_URL).href
  }

  async begin(userId: string, sessionId: string) {
    const app = this.app()
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const values = {
      sessionId,
      stateHash: digest(state),
      verifier,
      expiresAt: new Date(Date.now() + 10 * 60_000),
    }
    await this.deps.db
      .insert(feishuOAuthStates)
      .values({ userId, ...values })
      .onConflictDoUpdate({ target: feishuOAuthStates.userId, set: values })

    const url = new URL(authorizeUrl)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: app.client_id,
      redirect_uri: this.callbackUrl,
      scope: scopes.join(' '),
      state,
      code_challenge: digest(verifier),
      code_challenge_method: 'S256',
    }).toString()
    return { url: url.href }
  }

  async complete(
    userId: string,
    sessionId: string,
    input: { state: string; code?: string | undefined; error?: string | undefined },
  ) {
    const stateHash = digest(input.state)
    const state = and(
      eq(feishuOAuthStates.userId, userId),
      eq(feishuOAuthStates.sessionId, sessionId),
      eq(feishuOAuthStates.stateHash, stateHash),
      gt(feishuOAuthStates.expiresAt, new Date()),
    )
    const [pending] = await this.deps.db.select().from(feishuOAuthStates).where(state)
    if (!pending) throw new ValidationError('飞书授权请求已失效，请重新发起', null)
    if (input.error) {
      const [removed] = await this.deps.db.delete(feishuOAuthStates).where(state).returning()
      if (!removed) throw new ValidationError('飞书授权请求已失效，请重新发起', null)
      return input.error === 'access_denied' ? 'cancelled' : 'failed'
    }
    if (!input.code) {
      await this.deps.db.delete(feishuOAuthStates).where(state)
      throw new ValidationError('飞书授权未完成', { error: 'missing_code' })
    }
    const tokens = await this.exchange({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: this.callbackUrl,
      code_verifier: pending.verifier,
    })
    const { openId } = await new FeishuReadClient(tokens.access_token, this.request).getIdentity()
    const values = this.encode(tokens)
    // 授权撤回、重复回调或新的授权请求到达后，旧回调不能恢复绑定。
    const result = await this.deps.db.execute(sql`
      with consumed as (
        delete from feishu_oauth_states
        where user_id = ${userId} and session_id = ${sessionId}
          and state_hash = ${stateHash} and expires_at > now()
          and exists (select 1 from sessions s where s.id = feishu_oauth_states.session_id
            and s.user_id = ${userId} and s.revoked_at is null and s.expires_at > now())
        returning user_id
      )
      insert into feishu_authorizations
        (user_id, open_id, encrypted_payload, access_expires_at, refresh_expires_at)
      select user_id, ${openId}, ${values.encryptedPayload},
        ${values.accessExpiresAt.toISOString()}, ${values.refreshExpiresAt.toISOString()} from consumed
      on conflict (user_id) do update set
        encrypted_payload = excluded.encrypted_payload,
        access_expires_at = excluded.access_expires_at,
        refresh_expires_at = excluded.refresh_expires_at,
        refresh_lease_until = null
      where feishu_authorizations.open_id = excluded.open_id
      returning id
    `)
    if (result.rows.length === 0) {
      throw new StateConflictError('授权请求已失效，或当前已绑定另一个飞书账号', null)
    }
    return 'connected'
  }

  async reader(userId: string) {
    const { authorizationId, accessToken } = await this.access(userId)
    return {
      authorizationId,
      client: new FeishuReadClient(accessToken, this.request, async (rejectedToken) => {
        const next = await this.access(userId, { authorizationId, rejectedToken })
        return next.accessToken
      }),
    }
  }

  private async access(
    userId: string,
    rejected?: { authorizationId: string; rejectedToken: string },
  ) {
    const table = feishuAuthorizations
    const [auth] = await this.deps.db.select().from(table).where(eq(table.userId, userId))
    if (!auth) throw new StateConflictError('请先授权飞书账号', null)
    if (rejected && rejected.authorizationId !== auth.id) {
      throw new StateConflictError('飞书授权已变更，请重试', null)
    }
    const now = new Date()
    if (auth.refreshExpiresAt <= now) throw expired()
    const credentials = decryptJson<'feishu'>(
      this.deps.env.CREDENTIAL_MASTER_KEY,
      auth.encryptedPayload,
    )
    if (
      auth.accessExpiresAt.getTime() > now.getTime() + 60_000 &&
      rejected?.rejectedToken !== credentials.accessToken
    ) {
      return { authorizationId: auth.id, accessToken: credentials.accessToken }
    }

    // 飞书刷新凭证只可使用一次，并行查询共用一个刷新资格。
    const leaseUntil = new Date(now.getTime() + 60_000)
    const current = and(
      eq(table.userId, userId),
      eq(table.id, auth.id),
      eq(table.encryptedPayload, auth.encryptedPayload),
    )
    const [claimed] = await this.deps.db
      .update(table)
      .set({ refreshLeaseUntil: leaseUntil })
      .where(and(current, or(isNull(table.refreshLeaseUntil), lte(table.refreshLeaseUntil, now))))
      .returning({ id: table.id })
    if (!claimed) {
      throw new StateConflictError('飞书授权正在刷新，请稍后重试', null)
    }
    const owned = and(current, eq(table.refreshLeaseUntil, leaseUntil))
    let completed = false
    let requiresAuthorization = false
    try {
      const tokens = await this.exchange({
        grant_type: 'refresh_token',
        refresh_token: credentials.refreshToken,
      })
      const [updated] = await this.deps.db
        .update(table)
        .set({ ...this.encode(tokens), refreshLeaseUntil: null })
        .where(owned)
        .returning({ id: table.id })
      if (!updated) throw new StateConflictError('飞书授权已变更，请重试', null)
      completed = true
      return { authorizationId: updated.id, accessToken: tokens.access_token }
    } catch (cause) {
      requiresAuthorization =
        cause instanceof FeishuApiError &&
        cause.code !== null &&
        reauthorizationCodes.has(cause.code)
      throw cause
    } finally {
      if (!completed) {
        await this.deps.db
          .update(table)
          .set({
            refreshLeaseUntil: null,
            ...(requiresAuthorization ? { refreshExpiresAt: now } : {}),
          })
          .where(owned)
      }
    }
  }

  private app() {
    const { FEISHU_APP_ID, FEISHU_APP_SECRET } = this.deps.env
    if (!FEISHU_APP_ID || !FEISHU_APP_SECRET) {
      throw new StateConflictError('服务端尚未配置飞书应用', null)
    }
    return { client_id: FEISHU_APP_ID, client_secret: FEISHU_APP_SECRET }
  }

  private async exchange(input: Record<string, string>) {
    const form = new URLSearchParams({ ...this.app(), ...input })
    const response = await requestFeishu(this.request, tokenUrl, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    })
    const body = await readFeishuJson(response)
    const result = tokenSchema.safeParse(body)
    if (response.ok && result.success) return result.data
    const upstream = tokenErrorSchema.safeParse(body)
    const code = upstream.data?.code ?? null
    // 凭据交换的正文可能含敏感信息，只公开状态、错误码及飞书日志号。
    throw new FeishuApiError(
      response.ok ? '飞书未返回完整的持续授权凭据' : '飞书授权凭据交换失败',
      response.status,
      code,
      response.headers.get('x-tt-logid'),
    )
  }

  private encode(tokens: z.output<typeof tokenSchema>) {
    const now = Date.now()
    return {
      encryptedPayload: encryptJson<'feishu'>(this.deps.env.CREDENTIAL_MASTER_KEY, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
      }),
      accessExpiresAt: new Date(now + tokens.expires_in * 1000),
      refreshExpiresAt: new Date(now + tokens.refresh_token_expires_in * 1000),
    }
  }
}
