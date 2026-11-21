import { and, eq } from 'drizzle-orm'
import { credentials } from '../db/schema.js'
import {
  putAiCredentialRequestSchema,
  type AiCredentialStatus,
  type CredentialStatus,
  type PutAiCredentialRequest,
  type PutFudanCredentialRequest,
} from '@tm/shared/contracts'
import { decryptJson, encryptJson } from '../lib/credentialCrypto.js'
import type { AppDeps } from '../types.js'
import type { Database } from '../db/client.js'

/**
 * 凭据服务 —— 复旦教务与 AI，明文仅供服务端内部调用。
 *
 * ## 只进不出
 *
 * 这个类里**没有**「读出密码」这种面向接口的方法。唯一会解密的地方是
 * `getFudanPayload()`，它是给抓取模块在服务端内部用的，**绝不能被任何路由
 * 直接返回**。任何响应、任何日志、任何错误信息里都不出现密码与密文
 * （见 `contracts` 里那组凭据契约的注释）。
 *
 * ## 并发正确性靠唯一约束，不靠「先查后插」
 *
 * `putFudan` 用 `onConflictDoUpdate` 打在 `uq_credentials_user_kind (user_id, kind)` 上。
 * 不写成「先 select 判断有没有，再 insert/update」：那种写法在两个请求同时到达时
 * 会双双查不到、双双 insert，其中一条撞唯一索引报 500 —— 或者更糟，
 * 如果唯一索引被人删了，就变成同一个用户两条凭据，之后读到哪一条全看运气。
 * schema 里那条唯一索引的注释专门写了这件事。
 */

/**
 * 把库里的一行解成状态对象。
 *
 * **永远不含 `username`，也不含 `encryptedPayload`** —— 契约里说明了理由：
 * 「回显凭据的任何一个字段」会让「只进不出」变成「除了密码都出」，
 * 而那种边界迟早会被越过。所以这里不解密，也就没有泄露的可能。
 *
 * `updatedAt` 在这里手工转成 ISO 字符串，而不是走 `_shared.ts` 的 `serializeRow()` ——
 * 那个函数是给「整行里有若干 `Date` 要递归转」的场景用的，这里只有**一个**字段，
 * 直接 `toISOString()` 更直白。转换是必须的：契约声明的是 `iso.datetime()`（字符串），
 * 而库里是 `Date`，不转就等于让「运行时形状」与「编译期类型」脱钩。
 * 真转错了也不会溜过去 —— 路由层的 `credentialStatusResponseSchema.parse()` 会当场抛错。
 */
function toStatus(row: { updatedAt: Date } | undefined): CredentialStatus {
  if (row === undefined) return { kind: 'fudan', configured: false, updatedAt: null }
  return { kind: 'fudan', configured: true, updatedAt: row.updatedAt.toISOString() }
}

export class CredentialsService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  async putAi(userId: string, input: PutAiCredentialRequest): Promise<AiCredentialStatus> {
    const encryptedPayload = encryptJson<'ai'>(this.deps.env.CREDENTIAL_MASTER_KEY, input)
    const rows = await this.db
      .insert(credentials)
      .values({ userId, kind: 'ai', encryptedPayload })
      .onConflictDoUpdate({
        target: [credentials.userId, credentials.kind],
        set: { encryptedPayload },
      })
      .returning({ updatedAt: credentials.updatedAt })
    if (rows[0] === undefined) throw new Error('写入 AI 凭据后没有返回行')
    return { ...toStatus(rows[0]), kind: 'ai' }
  }

  async statusAi(userId: string): Promise<AiCredentialStatus> {
    const rows = await this.db
      .select({ updatedAt: credentials.updatedAt })
      .from(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'ai')))
      .limit(1)
    return { ...toStatus(rows[0]), kind: 'ai' }
  }

  async deleteAi(userId: string): Promise<void> {
    await this.db
      .delete(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'ai')))
  }

  /** 仅供模型接入解密，禁止向 HTTP 或日志返回。损坏的凭据不当作未配置。 */
  async getAiPayload(userId: string): Promise<PutAiCredentialRequest | null> {
    const rows = await this.db
      .select({ encryptedPayload: credentials.encryptedPayload })
      .from(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'ai')))
      .limit(1)
    if (rows[0] === undefined) return null
    return putAiCredentialRequestSchema.parse(
      decryptJson<'ai'>(this.deps.env.CREDENTIAL_MASTER_KEY, rows[0].encryptedPayload),
    )
  }

  /** 每日调度只枚举用户 ID，不读取、解密或向接口返回凭据。 */
  async listFudanUserIds(): Promise<string[]> {
    const rows = await this.db
      .select({ userId: credentials.userId })
      .from(credentials)
      .where(eq(credentials.kind, 'fudan'))
      .orderBy(credentials.userId)
    return rows.map((row) => row.userId)
  }

  /**
   * 写入（或覆盖）当前用户的复旦凭据。
   *
   * 重复 PUT 是**更新**，不是插入第二条 —— 由 `uq_credentials_user_kind` 保证。
   *
   * 每次写入都用**新的随机 nonce** 重新加密，所以同一个密码两次写入得到的密文不同。
   * 这是 GCM 的要求（nonce 绝不复用），也让「密文是否变化」不能用来判断密码是否变化。
   *
   * @returns 写入后的状态（**不是**凭据内容）
   */
  async putFudan(userId: string, input: PutFudanCredentialRequest): Promise<CredentialStatus> {
    const encryptedPayload = encryptJson<'fudan'>(this.deps.env.CREDENTIAL_MASTER_KEY, {
      username: input.username,
      password: input.password,
    })

    const rows = await this.db
      .insert(credentials)
      .values({ userId, kind: 'fudan', encryptedPayload })
      // 冲突目标必须是**唯一索引的列**（`uq_credentials_user_kind`）。
      // set 里刻意不写 `userId` / `kind`：它们没有变化，重写只会多一次无意义的赋值。
      // `updatedAt` 由数据库触发器 `trg_credentials_updated_at` 维护，也不在这里写。
      .onConflictDoUpdate({
        target: [credentials.userId, credentials.kind],
        set: { encryptedPayload },
      })
      .returning({ updatedAt: credentials.updatedAt })

    const row = rows[0]
    if (row === undefined) {
      // upsert 一定返回一行；返回空说明语句本身有问题，不能当成「没配过」糊过去
      throw new Error('写入凭据后没有返回行 —— upsert 语句没有生效，这是编码错误，不兜底')
    }
    return toStatus(row)
  }

  /**
   * 当前用户的复旦凭据状态。
   *
   * 没配过时返回 `configured: false` 且 `updatedAt: null` —— 这**不是兜底**：
   * 「没配过」是一个确定的、正常的业务状态，与「查询失败」必须区分开
   * （查询失败会抛错，不会走到这里）。
   */
  async statusFudan(userId: string): Promise<CredentialStatus> {
    const rows = await this.db
      .select({ updatedAt: credentials.updatedAt })
      .from(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'fudan')))
      .limit(1)

    return toStatus(rows[0])
  }

  /**
   * 删除当前用户的复旦凭据。
   *
   * 删没有的行也**不报错**：DELETE 的语义是「让最终状态变成没有」，
   * 而不是「必须删掉了一行」。返回 404 会让「重复点删除」变成一个错误弹窗，
   * 而用户想要的结果其实已经达成了。
   */
  async deleteFudan(userId: string): Promise<void> {
    await this.db
      .delete(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'fudan')))
  }

  /**
   * 取出明文凭据 —— **仅供服务端内部使用（抓取模块）**。
   *
   * ⚠️ 这个方法的返回值**绝不能出现在任何 HTTP 响应、日志或错误信息里**。
   * 它存在的原因是抓取必须拿真实密码去登录教务；它不是给路由用的。
   * 没配过时返回 `null`（调用方据此报「请先配置凭据」），
   * 但**解密失败会抛错**，不会退化成 `null` —— 「没配」与「配了但解不开」
   * 是完全不同的两件事，混成一个会让抓取静默地不干活。
   *
   * @throws {CredentialCryptoError} 密文损坏、格式不认识或主密钥不匹配时
   */
  async getFudanPayload(userId: string): Promise<{ username: string; password: string } | null> {
    const rows = await this.db
      .select({ encryptedPayload: credentials.encryptedPayload })
      .from(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'fudan')))
      .limit(1)

    const row = rows[0]
    if (row === undefined) return null

    return decryptJson<'fudan'>(this.deps.env.CREDENTIAL_MASTER_KEY, row.encryptedPayload)
  }
}
