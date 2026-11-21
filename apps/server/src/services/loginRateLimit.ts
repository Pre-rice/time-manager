import { createHmac } from 'node:crypto'
import ipaddr from 'ipaddr.js'
import { sql } from 'drizzle-orm'
import { loginAttempts } from '../db/schema.js'
import type { AppDeps } from '../types.js'

const WINDOW_SECONDS = 300
const SOURCE_LIMIT = 30
const ACCOUNT_PER_SOURCE_LIMIT = 8

function normalizeAddress(address: string | undefined): string {
  if (address === undefined || !ipaddr.isValid(address)) return 'unknown'
  const parsed = ipaddr.process(address)
  // 同一个 IPv6 /64 下切换地址也消耗同一份额度。
  return parsed.kind() === 'ipv6'
    ? Buffer.from(parsed.toByteArray().slice(0, 8)).toString('hex')
    : parsed.toString()
}

export async function consumeLoginAttempt(
  deps: Pick<AppDeps, 'db' | 'env'>,
  address: string | undefined,
  username: string,
): Promise<number | null> {
  const source = normalizeAddress(address)
  const key = (parts: string[]) =>
    createHmac('sha256', deps.env.SESSION_SECRET).update(JSON.stringify(parts)).digest('hex')
  const sourceKey = key([source])
  const accountKey = key([source, username.trim().toLowerCase()])
  const blockedSource = await consume(deps.db, sourceKey, SOURCE_LIMIT)
  if (blockedSource !== null) return blockedSource
  // 来源超限后不继续写账号计数，限制同一来源能创建的计数记录。
  return consume(deps.db, accountKey, ACCOUNT_PER_SOURCE_LIMIT)
}

async function consume(db: AppDeps['db'], key: string, limit: number): Promise<number | null> {
  const duration = sql`make_interval(secs => ${WINDOW_SECONDS}::double precision)`
  const windowStart = sql`date_bin(${duration}, now(), timestamptz 'epoch')`
  const [row] = await db
    .insert(loginAttempts)
    .values({ key, windowStart, attempts: 1 })
    .onConflictDoUpdate({
      target: loginAttempts.key,
      set: {
        windowStart: sql`greatest(${loginAttempts.windowStart}, excluded.window_start)`,
        attempts: sql`case when ${loginAttempts.windowStart} >= excluded.window_start
          then least(${loginAttempts.attempts} + 1, ${limit + 1})
          else 1 end`,
      },
    })
    .returning({
      attempts: loginAttempts.attempts,
      remainingSeconds: sql<number>`ceil(extract(epoch from
        (${loginAttempts.windowStart} + ${duration} - now())))::int`,
    })
  if (row === undefined) throw new Error('登录限流未返回计数')
  return row.attempts > limit ? Math.min(WINDOW_SECONDS, row.remainingSeconds) : null
}

export async function purgeExpiredLoginAttempts(db: AppDeps['db']) {
  await db.delete(loginAttempts).where(sql`${loginAttempts.windowStart} < now() - interval '1 day'`)
}
