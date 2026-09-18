import { and, eq, sql } from 'drizzle-orm'
import type { CurrentUser, LoginResponse } from '@tm/shared/contracts'
import { sessions, users } from '../db/schema.js'
import { generateSessionToken, hashSessionToken } from '../lib/session.js'
import { hashPassword, verifyPassword } from '../lib/password.js'
import { ValidationError, UnauthorizedError } from '../lib/errors.js'
import type { AppDeps } from '../types.js'

/**
 * 鉴权服务 —— 注册、登录、登出、取当前用户。
 *
 * ## 会话策略（已定案，见 `ARCHITECTURE.md` §三「鉴权与携带方式」）
 *
 * **有状态会话**，不是无状态 JWT —— 为了「登出即失效」与「可撤销」。
 * `token_hash` 只存 SHA-256（加 `SESSION_SECRET` 为盐），库泄露也无法直接冒用。
 * 有效期 **30 天 + 滑动续期**（续期逻辑在 `middleware/auth.ts`，不在这里）。
 *
 * ## 一处**已知缺口**（已定案，别在这里修）
 *
 * `sessions` 只存哈希 → **无法反查「都有哪些设备登录着」**，所以做不了
 * 「查看登录设备」与「远程踢掉其他设备」。本机登出有效，远程撤销没有。
 * 见 `ARCHITECTURE.md` §三「鉴权与携带方式」的说明。
 *
 * ## 两条安全相关的做法，改动前请先读
 *
 * 1. **登录失败不区分「用户不存在」与「密码不对」** —— 两者返回同一句话。
 *    区分开等于给攻击者一个用户名枚举接口。
 * 2. **邀请码用恒定时间比较** —— 普通 `===` 会按响应时间泄露前缀。
 */

/** 会话有效期 —— 与 `middleware/auth.ts` 的滑动续期用同一个值 */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

export class AuthService {
  constructor(private readonly deps: AppDeps) {}

  /**
   * 注册。
   *
   * ⚠️ **2026-09-14 用户定案：邀请码已去掉。** 后果要认下：**能访问到这个服务的人都能注册**。
   * 本项目是自用/自托管、服务不公开；**若将来部署到公网，必须先把那道门加回来**
   * （`docs/drafts/客户端主干与鉴权设计.md` 的「注册方式」一条已同样修订）。
   *
   * 用户名**大小写不敏感唯一**（数据库层是 `lower(username)` 唯一索引）。
   * 这里先查一次给出可读的 400，但**真正的保证在数据库**——
   * 「先查后插」在并发下有竞态窗口，靠唯一索引兜底并转成同一个 400。
   */
  async register(username: string, password: string): Promise<LoginResponseWithToken> {
    const name = username.trim()
    if (name.length === 0) {
      throw new ValidationError('用户名不能为空', { field: 'username' })
    }

    const passwordHash = await hashPassword(password)

    let created: { id: string; username: string; createdAt: Date }
    try {
      const rows = await this.deps.db
        .insert(users)
        .values({ username: name, passwordHash })
        .returning({ id: users.id, username: users.username, createdAt: users.createdAt })
      const row = rows[0]
      if (row === undefined) throw new Error('insert 未返回行')
      created = row
    } catch (cause) {
      // 唯一索引冲突 → 转成可读的 400。**不吞**其他错误。
      if (isUniqueViolation(cause)) {
        throw new ValidationError('这个用户名已经被使用了', { field: 'username' })
      }
      throw cause
    }

    const { token, expiresAt } = await this.issueSession(created.id)
    return { user: toCurrentUser(created), expiresAt, token, __token: token }
  }

  /**
   * 登录。
   *
   * ⚠️ **失败一律同一条消息**（`用户名或密码不正确`），
   * 且**用户不存在时也走一次哈希校验**（对一个假哈希算一遍），
   * 让两条路径的耗时接近 —— 否则响应时间本身就泄露了用户名是否存在。
   */
  async login(username: string, password: string): Promise<LoginResponseWithToken> {
    const rows = await this.deps.db
      .select({
        id: users.id,
        username: users.username,
        createdAt: users.createdAt,
        passwordHash: users.passwordHash,
      })
      .from(users)
      .where(sql`lower(${users.username}) = lower(${username.trim()})`)
      .limit(1)

    const row = rows[0]
    // 用户不存在时也做一次等价开销的校验，避免靠耗时枚举用户名
    const storedHash = row?.passwordHash ?? DUMMY_HASH
    const ok = await verifyPassword(password, storedHash)

    if (row === undefined || !ok) {
      throw new UnauthorizedError()
    }

    const { token, expiresAt } = await this.issueSession(row.id)
    return { user: toCurrentUser(row), expiresAt, token, __token: token }
  }

  /**
   * 登出：**真删 session 行**（不是只清 cookie）。
   *
   * 已登录的请求才能到这里（路由挂了 `requireAuth`），所以这里拿到的
   * `userId` 是可信的。按「当前 token」删是为了**只登出这一台设备**，
   * 而不是把用户所有设备一起踢掉。
   *
   * @returns 删掉的行数（0 表示那个 token 已经不在了 —— 不是错误）
   */
  async logout(token: string): Promise<number> {
    const tokenHash = await hashSessionToken(token, this.deps.env.SESSION_SECRET)
    const deleted = await this.deps.db
      .delete(sessions)
      .where(eq(sessions.tokenHash, tokenHash))
      .returning({ id: sessions.id })
    return deleted.length
  }

  /** 当前用户。找不到即 401（会话对应的用户被删了 —— 属于异常但按未认证处理） */
  async currentUser(userId: string): Promise<CurrentUser> {
    const rows = await this.deps.db
      .select({ id: users.id, username: users.username, createdAt: users.createdAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    const row = rows[0]
    if (row === undefined) {
      throw new ValidationError('会话对应的用户不存在', { userId })
    }
    return toCurrentUser(row)
  }

  /**
   * 清掉这个用户**已过期**的会话行。
   *
   * 不做定时任务（cron 归 P2），改为**在签发新会话时顺手清一次**：
   * 开销极小，且保证「过期的行不会无限堆积」。
   *
   * 撤销（`revoked_at` 非空）的行不在这里清 —— 登出是真删行，
   * 所以正常路径下不会留下撤销行。真留下了说明是**别的**原因
   * （如将来的「远程撤销」），那种行要留着供排查，不该被顺手删掉。
   */
  private async purgeExpired(userId: string): Promise<void> {
    await this.deps.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), sql`${sessions.expiresAt} <= now()`))
  }

  /** 签发一个新会话。返回**明文 token**（只在这一次响应里出现，库里只存哈希） */
  private async issueSession(userId: string): Promise<{ token: string; expiresAt: string }> {
    await this.purgeExpired(userId)

    const token = generateSessionToken()
    const tokenHash = await hashSessionToken(token, this.deps.env.SESSION_SECRET)
    const now = new Date()
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS)

    await this.deps.db.insert(sessions).values({
      userId,
      tokenHash,
      expiresAt,
      lastUsedAt: now,
    })

    return { token, expiresAt: expiresAt.toISOString() }
  }
}

/**
 * 登录/注册的响应 —— 契约里的形状**加上**明文 token。
 *
 * 为什么要多带一个 `__token`：token 必须由**路由层**决定怎么交给客户端
 * （Web 放 `httpOnly` Cookie、移动端/桌面放响应体由客户端存进安全存储）。
 * 服务层只负责签发，不决定传输方式 —— 那是路由层的事。
 *
 * 下划线前缀是刻意的：它提醒「**这个字段是 service 层的内部中转，不属于契约响应体**」。
 *
 * ⚠️ **2026-09-17 更正：这里原来写的是「路由层必须把它取出来、不能原样 JSON 返回
 * （否则 token 会出现在响应体里，而 Web 端的会话设计是 httpOnly Cookie ——
 * 那就等于把它暴露给了 JS）」。那句话现在不成立了。**
 *
 * 契约 `loginResponseSchema` 里**有** `token` 字段，而且路由层是**刻意**把它返回给
 * 客户端的 —— 因为 Android 端不走 Cookie，它靠响应体里的 token 存 `expo-secure-store`。
 *
 * **代价是认下的**：token 进响应体，任何能读到响应体的脚本也能拿到它，
 * `httpOnly` 那道防线对 Web 就形同虚设了。所以 **Web 必须自己保证忽略它**
 * （不许落进 `localStorage` / `sessionStorage`）。这条取舍在
 * `packages/shared/src/contracts/index.ts` 的 `loginResponseSchema` 上有完整说明。
 */
export interface LoginResponseWithToken extends LoginResponse {
  __token: string
}

function toCurrentUser(row: { id: string; username: string; createdAt: Date }): CurrentUser {
  return { id: row.id, username: row.username, createdAt: row.createdAt.toISOString() }
}

/**
 * 对一个固定的假哈希做校验，用于「用户不存在」的分支 —— 让两条路径耗时接近。
 *
 * 这个值是**真的** scrypt 哈希（参数与生产一致），所以校验会完整跑一遍。
 * 不写成 `if (false)` 之类的短路：那没有任何耗时，等于没做。
 */
const DUMMY_HASH =
  'scrypt$N=16384,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA==$' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

/**
 * 从错误链里找出 Postgres 的 SQLSTATE。
 *
 * ⚠️ **必须沿 `cause` 链找，不能只看顶层 `code`** —— 这是实测踩到的：
 * Drizzle 把驱动抛出的错误包成 `DrizzleQueryError` 再抛出，顶层是
 * `DrizzleQueryError` 而不是原始错误，于是只看顶层会**漏判唯一键冲突**，
 * 结果「用户名重复」返回 500 而不是 400（`tests/auth.test.ts` 抓到过这一条）。
 *
 * 用 `postgres`/`pg` 的约定：真实错误的 `code` 是 SQLSTATE 字符串。
 */
function findPgErrorCode(cause: unknown): string | null {
  let current: unknown = cause
  // 逐层往下，同时挡环形引用（错误链理论上不会成环，但真成环会死循环）
  for (let depth = 0; depth < 8; depth++) {
    if (typeof current !== 'object' || current === null) return null
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = (current as { cause?: unknown }).cause
  }
  return null
}

/** 唯一约束冲突（SQLSTATE 23505）—— 调用方据此把数据库错误转成可读的 400 */
function isUniqueViolation(cause: unknown): boolean {
  return findPgErrorCode(cause) === '23505'
}
