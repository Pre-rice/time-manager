import { randomUUID } from 'node:crypto'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import {
  agentDeviceSchema,
  type AgentDeviceCapabilities,
  type registerAgentDeviceSchema,
} from '@tm/shared/contracts'
import type { z } from 'zod'
import { agentDevices } from '../../db/schema.js'
import { generateSessionToken, hashSessionToken } from '../../lib/session.js'
import { NotFoundError, StateConflictError, UnauthorizedError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'

export interface AgentDeviceIdentity {
  id: string
  userId: string
  credentialHash: string
}

/** 与用户会话哈希分域，设备凭据绝不能成为账号登录凭据。 */
export const hashDeviceCredential = (token: string, secret: string) =>
  hashSessionToken(`agent-device:${token}`, secret)

export function deviceCredentialGuard(identity: AgentDeviceIdentity) {
  return sql`d.id = ${identity.id}::uuid and d.user_id = ${identity.userId}::uuid
    and d.credential_hash = ${identity.credentialHash} and d.revoked_at is null`
}

/** 与事项修订、记忆写入使用同一账号锁；不使用交互式事务。 */
export function executionTransaction(deps: AppDeps, userId: string, statements: SQL[]) {
  return deps.db.batch([
    deps.db.execute(sql`select id from users where id = ${userId}::uuid for update`),
    ...statements.map((statement) => deps.db.execute(statement)),
  ])
}

export class AgentDevicesService {
  constructor(private readonly deps: AppDeps) {}

  async register(userId: string, input: z.infer<typeof registerAgentDeviceSchema>) {
    const token = `tm_runner_${generateSessionToken()}`
    const [row] = await this.deps.db
      .insert(agentDevices)
      .values({
        id: randomUUID(),
        userId,
        ...input,
        credentialHash: await hashDeviceCredential(token, this.deps.env.SESSION_SECRET),
        lastSeenAt: new Date(),
      })
      .returning()
    return { userId, device: this.public(row!), token }
  }

  async registerLocal(
    userId: string,
    sessionId: string,
    { deviceId, credential, name, capabilities }: {
      deviceId: string
      credential: string
      name: string
      capabilities: AgentDeviceCapabilities
    },
  ) {
    const hash = await hashDeviceCredential(credential, this.deps.env.SESSION_SECRET)
    const [, inserted, existing] = await executionTransaction(this.deps, userId, [
      sql`
        insert into agent_devices (id, user_id, name, kind, credential_hash, capabilities)
        select ${deviceId}::uuid, s.user_id, ${name}, 'local', ${hash}, ${JSON.stringify(capabilities)}::jsonb
        from sessions s
        where s.id = ${sessionId}::uuid and s.user_id = ${userId}::uuid and s.revoked_at is null
          and s.expires_at > now()
        on conflict do nothing returning id
      `,
      sql`
        select d.credential_hash, d.revoked_at from agent_devices d
        join sessions s on s.user_id = d.user_id
        where d.id = ${deviceId}::uuid and s.id = ${sessionId}::uuid and d.user_id = ${userId}::uuid
          and s.revoked_at is null and s.expires_at > now()
      `,
    ])
    if (inserted?.rows[0]) return
    const device = existing?.rows[0]
    if (device?.credential_hash === hash && !device.revoked_at) return
    if (device) throw new StateConflictError('此工作目录的设备凭据已撤销或变更', {})
    throw new UnauthorizedError('登录已失效，请重新登录后选择工作目录')
  }

  public(row: typeof agentDevices.$inferSelect) {
    return agentDeviceSchema.parse(JSON.parse(JSON.stringify(row)))
  }

  async list(userId: string) {
    const rows = await this.deps.db
      .select()
      .from(agentDevices)
      .where(eq(agentDevices.userId, userId))
    return rows.map((row) => this.public(row))
  }

  async authenticate(authorization: string | undefined): Promise<AgentDeviceIdentity> {
    const match = /^Bearer (tm_runner_[0-9a-f]{64})$/.exec(authorization ?? '')
    if (!match) throw new UnauthorizedError('缺少或无效的设备凭据')
    const credentialHash = await hashDeviceCredential(match[1]!, this.deps.env.SESSION_SECRET)
    const [device] = await this.deps.db
      .select({ id: agentDevices.id, userId: agentDevices.userId })
      .from(agentDevices)
      .where(and(eq(agentDevices.credentialHash, credentialHash), isNull(agentDevices.revokedAt)))
    if (!device) throw new UnauthorizedError('设备凭据无效或已撤销')
    return { ...device, credentialHash }
  }

  async revoke(userId: string, id: string) {
    const results = await executionTransaction(this.deps, userId, [
      sql`
      with revoked as (
        update agent_devices set revoked_at = coalesce(revoked_at, now())
        where id = ${id}::uuid and user_id = ${userId}::uuid returning id
      ), stopped as (
        update agent_executions set
          status = case when status = 'queued' then 'invalidated' else 'stop_requested' end,
          stop_requested_at = coalesce(stop_requested_at, now()), reason = '设备绑定已撤销'
        where user_id = ${userId}::uuid and device_id in (select id from revoked)
          and status in ('queued','running','stop_requested','unknown') and ended_at is null
        returning id
      ) select id from revoked
    `,
    ])
    if (!results[1]!.rows[0]) throw new NotFoundError('设备', id)
    return { revoked: true as const }
  }
}
