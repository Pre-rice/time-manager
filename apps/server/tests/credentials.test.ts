import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { credentials, users } from '../src/db/schema.js'
import { CredentialCryptoError, decryptJson, encryptJson } from '../src/lib/credentialCrypto.js'
import { CredentialsService } from '../src/services/credentials.js'
import {
  createTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  testEnv,
  type TestActor,
} from './helpers.js'

/**
 * 凭据加解密 + 复旦凭据 API 的测试。
 *
 * ## 这一批用例里有三条是「必须能真的失败」的
 *
 * 1. **篡改密文 → 解密抛错**（改中间一个字符）。若实现把 auth tag 丢了
 *    （比如误用 `aes-256-cbc`、或 `setAuthTag` 没调），这条会红。
 * 2. **换一把 master key → 解密抛错**，而不是返回乱码。这是「密钥派生必须
 *    确定」的反向证明：如果派生不确定（比如拿随机盐），连同一把 key 都解不开，
 *    第 1 条往返用例会先红。
 * 3. **格式不认识（`v2.xxx`）→ 抛错**。若实现写成「不认识的版本就按 v1 解」，
 *    这条会红。
 *
 * 另外两条纪律性的断言：
 *
 *   - 响应体里**不含密码**：整段响应文本做子串检查，不是只看某个字段。
 *   - **换 key 之后库里的密文解不开** 之外，还要验「同一个用户重复 PUT 是更新
 *     而不是插入第二条」—— 那是唯一索引 `uq_credentials_user_kind` 在起作用。
 *
 * ## 加密用例不需要数据库
 *
 * 加解密是纯函数，不碰库。所以第一组 `describe` **不加** `skipIf(!hasDatabase)`：
 * 没有 DATABASE_URL 时它照样跑，是真正能挡住回归的那部分。
 */

const app = createApp(makeTestDeps())

/** 加解密用例用的一把测试主密钥（≥32 字符，与 env.ts 的下限一致） */
const KEY_A = 'credential-crypto-test-key-A-0123456789'
/** **另一把**主密钥 —— 用于验证「换了 master key 就解不开」 */
const KEY_B = 'credential-crypto-test-key-B-9876543210'

// ─────────────────────────────────────────────────────────────────────────────
// 一、加解密（纯函数，不依赖数据库）
// ─────────────────────────────────────────────────────────────────────────────

describe('credentialCrypto：AES-256-GCM 加解密', () => {
  const payload = { username: '20302010001', password: 'fudan-p@ssw0rd-中文-🔐' }

  it('往返：加密再解密得到同一份明文', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    expect(decryptJson<'fudan'>(KEY_A, encrypted)).toEqual(payload)
  })

  it('存储格式是 v1.<nonce>.<ciphertext>.<authTag>，四段都是 base64', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    const parts = encrypted.split('.')
    expect(parts).toHaveLength(4)
    expect(parts[0]).toBe('v1')
    // nonce 固定 12 字节 → base64 恰好 16 个字符；认证标签 16 字节 → 24 个字符
    expect(parts[1]).toHaveLength(16)
    expect(parts[3]).toHaveLength(24)
    for (const segment of parts.slice(1)) {
      expect(segment).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
    }
  })

  it('密文里不含明文（连片段都不含）', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    // base64 之后中文字节会变样，所以解一段 base64 出来直接搜原文
    const raw = Buffer.from(encrypted.split('.')[2] ?? '', 'base64').toString('utf8')
    expect(raw).not.toContain(payload.password)
    expect(raw).not.toContain(payload.username)
  })

  it('同一个明文两次加密得到不同密文（nonce 不复用）', () => {
    const first = encryptJson<'fudan'>(KEY_A, payload)
    const second = encryptJson<'fudan'>(KEY_A, payload)
    expect(first).not.toBe(second)
    // **nonce 段**必须不同 —— 这才是「不复用」的直接证据（整串不同也可能只是
    // 密文段不同，而 GCM 下 nonce 复用是致命的）
    expect(first.split('.')[1]).not.toBe(second.split('.')[1])
    // 但两段都能解回同一份明文
    expect(decryptJson<'fudan'>(KEY_A, first)).toEqual(payload)
    expect(decryptJson<'fudan'>(KEY_A, second)).toEqual(payload)
  })

  it('篡改密文段中间一个字符 → 解密抛错（auth tag 挡住）', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    const parts = encrypted.split('.')
    const ciphertext = parts[2] ?? ''

    // 改**中间**一个字符，且换成另一个合法 base64 字符 —— 否则可能只是
    // 被 base64 校验挡下来，验不到「GCM 自己挡住篡改」这件事
    const middle = Math.floor(ciphertext.length / 2)
    const original = ciphertext[middle] ?? 'A'
    const tampered =
      ciphertext.slice(0, middle) + (original === 'A' ? 'B' : 'A') + ciphertext.slice(middle + 1)
    expect(tampered).not.toBe(ciphertext)

    const broken = [parts[0], parts[1], tampered, parts[3]].join('.')

    // ⚠️ 先证明「没改的那一份**能**解密」。少了这一句，这个用例在
    //    「实现根本没在解密」（比如漏了 `setAuthTag`）时**照样通过** ——
    //    实测：把 `setAuthTag` 删掉后，本用例与下面那条标签用例都是绿的，
    //    而它们本该是这个缺陷的直接受害者。
    expect(decryptJson<'fudan'>(KEY_A, encrypted)).toEqual(payload)

    expect(() => decryptJson<'fudan'>(KEY_A, broken)).toThrowError(CredentialCryptoError)
    expect(() => decryptJson<'fudan'>(KEY_A, broken)).toThrowError(/解密失败/)
  })

  it('篡改认证标签 → 解密抛错（而不是拿一个常数标签蒙过去）', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    const parts = encrypted.split('.')
    const broken = [parts[0], parts[1], parts[2], Buffer.alloc(16, 7).toString('base64')].join('.')

    // 同样先确认原密文是能解开的（理由见上一条用例）
    expect(decryptJson<'fudan'>(KEY_A, encrypted)).toEqual(payload)

    expect(() => decryptJson<'fudan'>(KEY_A, broken)).toThrowError(CredentialCryptoError)
    expect(() => decryptJson<'fudan'>(KEY_A, broken)).toThrowError(/解密失败/)
  })

  it('换一把 master key（同格式密文）→ 解密抛错，**不返回乱码**', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)

    // 先确认密文本身是好的
    expect(decryptJson<'fudan'>(KEY_A, encrypted)).toEqual(payload)

    // 换成另一把主密钥：必须抛错。这里断言的是**抛错**而不是「结果不对」——
    // 返回乱码（或空串、null）都是静默兜底，是铁律禁止的
    expect(() => decryptJson<'fudan'>(KEY_B, encrypted)).toThrowError(CredentialCryptoError)
    expect(() => decryptJson<'fudan'>(KEY_B, encrypted)).toThrowError(/解密失败/)
  })

  it('密钥派生是确定的：同一把 master key 每次都派生出同一把密钥', () => {
    // 用「两次加密可以互相解密」间接证明派生确定 —— 之外没有更直接的观测点，
    // 而派生不确定（例如用随机盐）时这条必红
    const first = encryptJson<'fudan'>(KEY_A, payload)
    const second = encryptJson<'fudan'>(KEY_A, payload)
    expect(decryptJson<'fudan'>(KEY_A, first)).toEqual(payload)
    expect(decryptJson<'fudan'>(KEY_A, second)).toEqual(payload)
  })

  it('格式不认识（v2.xxx…）→ 抛错并说明版本', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    const parts = encrypted.split('.')
    const future = ['v2', parts[1], parts[2], parts[3]].join('.')

    expect(() => decryptJson<'fudan'>(KEY_A, future)).toThrowError(CredentialCryptoError)
    expect(() => decryptJson<'fudan'>(KEY_A, future)).toThrowError(/版本不认识：v2/)
  })

  it('各种坏格式一律抛错，不返回任何兜底值', () => {
    // 每个用例**只**坏一处，否则断言会打到另一个分支上（实测踩过：下面那条
    // 「认证标签长度不对」原先用的 nonce base64 恰好解出 13 字节，
    // 于是先撞上 nonce 长度检查，把「标签检查到底有没有生效」这件事验空了）。
    //
    // base64 逐段对照（**用 node 算过**，不要手推 —— 手推把 12 字节的 nonce
    // 写成了 13 字节，于是用例先撞上 nonce 长度检查，把标签检查验空了）：
    //   4 字节  = `Q0NDQw==`
    //   8 字节  = `Q0NDQ0NDQ0M=`
    //   12 字节 = `Q0NDQ0NDQ0NDQ0ND`
    //   16 字节 = `Q0NDQ0NDQ0NDQ0NDQ0NDQw==`
    const goodNonce = 'Q0NDQ0NDQ0NDQ0ND' // 12 字节
    const goodCiphertext = 'Q0NDQw==' // 4 字节
    const goodTag = 'Q0NDQ0NDQ0NDQ0NDQ0NDQw==' // 16 字节

    const cases: readonly (readonly [string, string, RegExp])[] = [
      ['空串', '', /4 段/],
      ['段数不对', 'v1.AAAA.BBBB', /4 段/],
      ['段数过多', 'v1.AAAA.BBBB.CCCC.DDDD', /4 段/],
      ['nonce 不是 base64', `v1.!!!!.${goodCiphertext}.${goodTag}`, /nonce 段不是合法 base64/],
      ['密文段为空', `v1.${goodNonce}..${goodTag}`, /ciphertext 段为空/],
      ['authTag 段为空', `v1.${goodNonce}.${goodCiphertext}.`, /authTag 段为空/],
      [
        'authTag 长度不对（8 字节）',
        `v1.${goodNonce}.${goodCiphertext}.Q0NDQ0NDQ0M=`,
        /认证标签长度不对/,
      ],
      ['nonce 长度不对（4 字节）', `v1.Q0NDQw==.${goodCiphertext}.${goodTag}`, /nonce 长度不对/],
      [
        '段数正确的非 base64 密文',
        `v1.${goodNonce}.@@@@.${goodTag}`,
        /ciphertext 段不是合法 base64/,
      ],
    ]
    for (const [name, stored, pattern] of cases) {
      expect(() => decryptJson<'fudan'>(KEY_A, stored), `未拒绝：${name}`).toThrowError(pattern)
    }
  })

  it('错误信息里不出现被解的那段密文（不泄露内容）', () => {
    const encrypted = encryptJson<'fudan'>(KEY_A, payload)
    const parts = encrypted.split('.')
    const future = ['v9', parts[1], parts[2], parts[3]].join('.')
    try {
      decryptJson<'fudan'>(KEY_A, future)
      throw new Error('本该抛错')
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      expect(message).not.toContain(parts[2] ?? '')
      expect(message).not.toContain(payload.password)
    }
  })

  it('空 master key → 抛错（不拿空密钥硬加密）', () => {
    expect(() => encryptJson<'fudan'>('', payload)).toThrowError(/CREDENTIAL_MASTER_KEY 为空/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 二、服务 + 路由（连真实数据库，走真实鉴权中间件）
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!hasDatabase)('凭据服务与路由（真实数据库）', () => {
  // 与 `tasks-goals-markers.test.ts` 同一写法。`actor` 在 `beforeAll` 里赋值，
  // 而这组用例只在 `hasDatabase` 为真时才会执行，所以用到时一定已经存在。
  let actor: TestActor

  /** 本次建的测试用户，收尾删掉（共享开发库，不留垃圾） */
  const createdUserIds: string[] = []

  beforeAll(async () => {
    actor = await createTestActor(testDb)
    createdUserIds.push(actor.userId)
  })
  afterAll(async () => {
    // 每个临时用户删掉，外键 on delete cascade 会带走各自的 credentials 行。
    // 必须逐个删（而不是只删 actor）：租户隔离那条用例另外建了一个用户。
    for (const id of createdUserIds) {
      await testDb.delete(users).where(eq(users.id, id))
    }
  })

  async function put(body: unknown, headers = actor.headers) {
    return app.request('/api/v1/credentials/fudan', {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    })
  }
  async function get(headers = actor.headers) {
    return app.request('/api/v1/credentials/fudan', { method: 'GET', headers })
  }
  async function del(headers = actor.headers) {
    return app.request('/api/v1/credentials/fudan', { method: 'DELETE', headers })
  }

  /** 直接数库里的行数 —— 用来证明「重复 PUT 是更新不是插入第二条」 */
  async function countRows(userId: string): Promise<number> {
    const rows = await testDb
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.userId, userId), eq(credentials.kind, 'fudan')))
    return rows.length
  }

  it('未认证 → 401（三个端点都不能裸奔）', async () => {
    const noAuth = { 'content-type': 'application/json' }
    expect((await get(noAuth)).status).toBe(401)
    expect((await put({ username: 'x', password: 'y' }, noAuth)).status).toBe(401)
    expect((await del(noAuth)).status).toBe(401)
  })

  it('没配过时 GET 是 configured: false / updatedAt: null', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      credential: { kind: string; configured: boolean; updatedAt: string | null }
    }
    expect(body.credential.kind).toBe('fudan')
    expect(body.credential.configured).toBe(false)
    expect(body.credential.updatedAt).toBeNull()
  })

  it('契约校验：学号或密码为空 → 400，且**不落库**', async () => {
    const before = await countRows(actor.userId)
    for (const bad of [{ username: '', password: 'x' }, { username: 'x', password: '' }, {}]) {
      const res = await put(bad)
      expect(res.status, `本该 400：${JSON.stringify(bad)}`).toBe(400)
    }
    expect(await countRows(actor.userId)).toBe(before)
  })

  it('校验失败的响应里不含提交的密码值', async () => {
    const secret = `不该出现在校验错误里-${randomUUID()}`
    const res = await put({ username: '', password: secret })
    expect(res.status).toBe(400)
    const text = JSON.stringify({ body: await res.json(), headers: [...res.headers] })
    expect(text).not.toContain(secret)
  })

  it('端到端往返：PUT → 库里有密文且不含明文 → GET 状态 → DELETE → GET 没了', async () => {
    const username = `2030201${Date.now() % 10_000}`
    const password = `fudan-pw-${randomUUID()}-中文`

    // ── PUT ──
    const putRes = await put({ username, password })
    expect(putRes.status).toBe(200)
    const putText = await putRes.text()
    const putBody = JSON.parse(putText) as {
      credential: { kind: string; configured: boolean; updatedAt: string | null }
    }
    expect(putBody.credential.kind).toBe('fudan')
    expect(putBody.credential.configured).toBe(true)
    expect(putBody.credential.updatedAt).not.toBeNull()
    expect(Number.isNaN(Date.parse(putBody.credential.updatedAt ?? ''))).toBe(false)

    // ⚠️ **密码只进不出**：整段响应文本里不能出现密码
    expect(putText).not.toContain(password)
    // 连学号也不返回（契约里说好了连它都不给）
    expect(putText).not.toContain(username)

    // ── 库里是密文 ──
    const stored = await testDb
      .select({ encryptedPayload: credentials.encryptedPayload })
      .from(credentials)
      .where(and(eq(credentials.userId, actor.userId), eq(credentials.kind, 'fudan')))
    expect(stored).toHaveLength(1)
    const cipher = stored[0]?.encryptedPayload ?? ''
    expect(cipher.startsWith('v1.')).toBe(true)
    expect(cipher.split('.')).toHaveLength(4)
    // 明文不在库里（整个密文串里搜不到）
    expect(cipher).not.toContain(password)
    expect(cipher).not.toContain(username)

    // 解密回来是同一份明文 —— 这才叫「加解密链路真的通了」
    expect(decryptJson<'fudan'>(testEnv.CREDENTIAL_MASTER_KEY, cipher)).toEqual({
      username,
      password,
    })

    // ── GET 状态 ──
    const getRes = await get()
    expect(getRes.status).toBe(200)
    const getText = await getRes.text()
    const getBody = JSON.parse(getText) as {
      credential: { kind: string; configured: boolean; updatedAt: string | null }
    }
    expect(getBody.credential.configured).toBe(true)
    expect(getBody.credential.updatedAt).not.toBeNull()
    expect(JSON.stringify(Object.keys(getBody.credential).sort())).toBe(
      JSON.stringify(['configured', 'kind', 'updatedAt']),
    )
    expect(getText).not.toContain(password)
    expect(getText).not.toContain(username)
    expect(getText).not.toContain(cipher)

    // ── DELETE ──
    const delRes = await del()
    expect(delRes.status).toBe(200)
    const delText = await delRes.text()
    expect(JSON.parse(delText)).toEqual({ ok: true })

    // ── 删掉了（回读状态 + 直接数库里的行）──
    const afterRes = await get()
    const afterBody = (await afterRes.json()) as {
      credential: { configured: boolean; updatedAt: string | null }
    }
    expect(afterBody.credential.configured).toBe(false)
    expect(afterBody.credential.updatedAt).toBeNull()
    expect(await countRows(actor.userId)).toBe(0)
  })

  it('重复 PUT 是**更新**，不是插入第二条（唯一索引生效）', async () => {
    const first = await put({ username: '20302010001', password: 'first-password-abc' })
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as { credential: { updatedAt: string } }
    expect(await countRows(actor.userId)).toBe(1)
    const firstCipher = (
      await testDb
        .select({ encryptedPayload: credentials.encryptedPayload })
        .from(credentials)
        .where(and(eq(credentials.userId, actor.userId), eq(credentials.kind, 'fudan')))
    )[0]?.encryptedPayload

    const second = await put({ username: '20302010001', password: 'second-password-xyz' })
    expect(second.status).toBe(200)
    const secondBody = (await second.json()) as { credential: { updatedAt: string } }

    // 行数仍是 1 —— 这才叫 upsert
    expect(await countRows(actor.userId)).toBe(1)

    // 库里的密文确实换成了新密码那一份（新 nonce → 串不同）
    const secondCipher = (
      await testDb
        .select({ encryptedPayload: credentials.encryptedPayload })
        .from(credentials)
        .where(and(eq(credentials.userId, actor.userId), eq(credentials.kind, 'fudan')))
    )[0]?.encryptedPayload
    expect(secondCipher).not.toBe(firstCipher)
    expect(decryptJson<'fudan'>(testEnv.CREDENTIAL_MASTER_KEY, secondCipher ?? '')).toEqual({
      username: '20302010001',
      password: 'second-password-xyz',
    })

    // updatedAt 由数据库触发器刷新，所以是「不早于」
    expect(Date.parse(secondBody.credential.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(firstBody.credential.updatedAt),
    )

    await del()
  })

  it('服务层：换一把 master key 后，库里那条密文解不开（抛错，不是乱码）', async () => {
    const password = `rotation-check-${randomUUID()}`
    await put({ username: '20302010001', password })

    // 用「服务 + 另一把主密钥」解 —— 与真实故障场景一致（有人换了 .env 里的 key）
    const wrongKeyService = new CredentialsService({
      ...makeTestDeps(),
      env: { ...testEnv, CREDENTIAL_MASTER_KEY: KEY_B },
    })
    await expect(wrongKeyService.getFudanPayload(actor.userId)).rejects.toThrowError(
      CredentialCryptoError,
    )
    // 明确断言「抛的是解密失败」，而不是别的什么错（比如连接超时）被误当成功
    await expect(wrongKeyService.getFudanPayload(actor.userId)).rejects.toThrowError(/解密失败/)

    // 同一行拿正确的 key 解，是通的 —— 证明失败的原因是 key，不是数据坏了
    const rightService = new CredentialsService(makeTestDeps())
    expect(await rightService.getFudanPayload(actor.userId)).toEqual({
      username: '20302010001',
      password,
    })

    await del()
  })

  it('服务层：没配过 → getFudanPayload 返回 null（「没配」与「解不开」必须能区分）', async () => {
    const stranger = await createTestActor(testDb)
    createdUserIds.push(stranger.userId)
    const service = new CredentialsService(makeTestDeps())
    expect(await service.getFudanPayload(stranger.userId)).toBeNull()
  })

  it('租户隔离：拿不到、也删不掉别人的凭据状态', async () => {
    const password = `isolation-${randomUUID()}`
    const mine = await put({ username: '20302010001', password })
    expect(mine.status).toBe(200)
    expect(
      ((await (await get()).json()) as { credential: { configured: boolean } }).credential
        .configured,
    ).toBe(true)

    const stranger = await createTestActor(testDb)
    createdUserIds.push(stranger.userId)
    try {
      // 别人的状态：他没配过 → false（看不到「我配了」这件事）
      const theirsRes = await get(stranger.headers)
      expect(theirsRes.status).toBe(200)
      const theirs = (await theirsRes.json()) as {
        credential: { configured: boolean; updatedAt: string | null }
      }
      expect(theirs.credential.configured).toBe(false)
      expect(theirs.credential.updatedAt).toBeNull()

      // 他去 DELETE 也只删自己的（本来就没有），**我的那条必须还在**
      expect((await del(stranger.headers)).status).toBe(200)
      expect(await countRows(stranger.userId)).toBe(0)
      expect(await countRows(actor.userId)).toBe(1)

      const stillMine = (await (await get()).json()) as { credential: { configured: boolean } }
      expect(stillMine.credential.configured).toBe(true)

      // 而且他解不出我的凭据
      const service = new CredentialsService(makeTestDeps())
      expect(await service.getFudanPayload(stranger.userId)).toBeNull()
      expect((await service.getFudanPayload(actor.userId))?.password).toBe(password)
    } finally {
      await del()
    }
  })
})
