import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'

/**
 * 凭据加解密 —— AES-256-GCM，密钥来自 `CREDENTIAL_MASTER_KEY`。
 *
 * 这是**只进不出**那条纪律的实现基础：凭据（复旦密码、AI api_key）加密落库，
 * 数据库泄露时拿到的是解不开的密文，主密钥只在环境变量里。
 *
 * ## 主密钥为什么要派生，而不是直接当 32 字节用
 *
 * `env.ts` 只保证 `CREDENTIAL_MASTER_KEY` 是**至少 32 个字符的字符串**，
 * 它既不是 32 字节，也不是均匀分布的随机字节。直接 `Buffer.from(key)`
 * 会得到长度不确定、且高概率不足 32 字节的输入 —— AES-256 会当场抛错；
 * 更糟的是补零凑长度那种写法，会把「abc」和「abc\0\0…」派生成同一把密钥。
 * 所以必须先做**确定性**的密钥派生：同一个 master key 每次都派生出同一把，
 * 否则重启一次服务所有旧密文就都解不开了。
 *
 * ## 派生用 scrypt，不用 sha256（这是一个显式取舍）
 *
 * 两者都是确定性的、都能满足上面的要求。选 scrypt 的理由：
 *
 *   - 项目里 `lib/password.ts` 已经在用 scrypt。**同一件事只有一种做法**，
 *     后来人不必判断「这里为什么换了一种」。
 *   - scrypt 是**内存硬**的。主密钥虽然应当是高熵随机串，但 `env.ts` 无法
 *     强制这一点 —— 万一有人填了一句「my-super-secret-key-32-chars-ok」，
 *     单轮 sha256 对字典攻击几乎没有成本，scrypt 的 N=16384 会把它抬高几个数量级。
 *   - 代价是每次派生约几十毫秒。**只付一次**：派生结果按 master key 缓存
 *     （见 `deriveKey()`），加解密路径本身只做 AES，不受影响。
 *
 * 盐用**固定常量**（`KEY_DERIVATION_SALT`）而不是随机盐：随机盐意味着每个进程
 * 派生出不同的密钥，而这里的密钥必须跨进程、跨重启、跨部署都完全一致。
 * 这不是「用固定盐的密码哈希」那种错误用法 —— 被派生的是一个高熵密钥，
 * 不是用户口令，盐在这里的作用只是域分隔，不是抗彩虹表。
 *
 * ## ⚠️ 已知缺口：**不支持密钥轮换**
 *
 * 密文头部带了版本号（`v1`），所以**格式**可以演进 —— 将来换算法、换格式时，
 * 老数据能被识别成「老格式」而不是解成乱码。
 *
 * 但**换 `CREDENTIAL_MASTER_KEY` 本身没有任何迁移路径**：v1 密文与新主密钥
 * 之间没有任何关联数据（密文里不存密钥指纹，也不存用旧密钥包起来的新密钥），
 * 所以换了主密钥之后**所有旧密文都解不开**，只能让用户重新录入凭据。
 *
 * 这是**如实写明的缺口，不是「已经支持」**。要真正支持轮换，需要的是
 * 「信封加密」：另存一把数据密钥，用主密钥把它包起来，轮换时只重包数据密钥
 * （届时是 `v2` 格式）。当前阶段不做。
 *
 * ## 存储格式
 *
 * ```
 * v1.<base64 nonce>.<base64 ciphertext>.<base64 authTag>
 * ```
 *
 * 四个点分段、明文可读的版本前缀 —— 库里 `encrypted_payload` 一眼能看出是哪一代
 * 格式。nonce 与 auth tag 本来可以塞进 ciphertext 里（GCM 的常见做法），
 * 这里分开写是为了让「nonce 是不是 12 字节」「tag 是不是 16 字节」能被单独校验，
 * 而不是靠一个长度阈值去猜。
 *
 * ## 解密失败一律抛错
 *
 * 绝不返回空串、`null` 或原文兜底（AGENTS.md 禁止静默兜底）。
 * GCM 的 auth tag 会挡住篡改，但 Node 抛出的 `ERR_OSSL_...` 对排查毫无帮助，
 * 所以这里**统一包装成中文错误**，并且**只说是什么问题，不说内容是什么** ——
 * 错误信息里不出现密文、不出现明文、不出现密码（密码只进不出）。
 */

/**
 * 当前密文格式版本。换算法/换格式时**加新版本**，不要改这个常量的含义 ——
 * 它的作用正是让老数据能被认出来。
 */
export const CURRENT_CRYPTO_VERSION = 'v1'

/** 格式说明（出现在错误信息里，帮助运维一眼看出字符串为什么被拒） */
const FORMAT_HINT = `${CURRENT_CRYPTO_VERSION}.<base64 nonce>.<base64 ciphertext>.<base64 authTag>`

/** scrypt 参数。与 `lib/password.ts` 的一组独立 —— 那边哈希用户口令，这边派生加密密钥 */
const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1

/** 派生密钥长度：AES-256 要 32 字节 */
const KEY_LENGTH = 32

/**
 * 派生用的固定盐（**域分隔**用，不是抗彩虹表 —— 见文件顶部说明）。
 * 改这个字符串等于换主密钥：所有旧密文都解不开。
 */
const KEY_DERIVATION_SALT = 'time-manager/credential-master-key/v1'

/** GCM 推荐的 nonce 长度；`createCipheriv` 对 GCM 只接受 12 字节 */
const NONCE_LENGTH = 12

/** GCM 的认证标签长度 */
const AUTH_TAG_LENGTH = 16

/** 严格的 base64 校验。不严格的话 `Buffer.from(..., 'base64')` 会**静默丢弃**非法字符 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * 加解密失败。**不继承任何领域错误类**：领域错误（`ValidationError` 等）会被
 * `handleServiceError` 映射成 4xx，而「密文解不开」是服务端自己的问题
 * （密钥不对、数据被改坏），应该走 `app.onError` 留原始堆栈并返回 500。
 */
export class CredentialCryptoError extends Error {
  override readonly name = 'CredentialCryptoError'

  constructor(message: string) {
    super(message)
  }
}

/**
 * 凭据明文的对象形状 —— **按 kind 区分**。
 *
 * 明文用 `JSON.stringify` 存一个对象而不是裸字符串：带字段名之后，
 * 解密出来的东西能自证是什么（裸字符串解出来只是一个 `string`，
 * 分不清它是密码还是 api_key）。将来加字段也不需要换格式，加在对象里即可。
 */
export interface CredentialPayloads {
  fudan: {
    /** 学号（教务用的是学号，不是用户名） */
    username: string
    password: string
  }
  ai: {
    apiKey: string
  }
  feishu: {
    accessToken: string
    refreshToken: string
  }
}

/** 加密载荷种类，飞书凭据保存在独立的授权表。 */
export type CredentialKind = keyof CredentialPayloads

/**
 * 派生密钥缓存：一个 master key 只派生一次。
 *
 * 用 `Map` 而不是单个变量：测试里会**故意**用第二把主密钥解密（验「换 key 解不开」），
 * 只缓存最后一个会让那种用例产生假结果。条目数天然等于进程里出现过的
 * master key 个数（生产环境恒为 1），不会无限增长。
 */
const derivedKeyCache = new Map<string, Buffer>()

/**
 * 把 master key 确定性地派生成 32 字节 AES 密钥。
 *
 * @throws {CredentialCryptoError} master key 为空或派生失败时
 */
export function deriveKey(masterKey: string): Buffer {
  if (masterKey.length === 0) {
    throw new CredentialCryptoError(
      'CREDENTIAL_MASTER_KEY 为空，无法派生凭据加密密钥（它是启动时必填项，见 env.ts）',
    )
  }

  const cached = derivedKeyCache.get(masterKey)
  if (cached !== undefined) return cached

  let key: Buffer
  try {
    key = scryptSync(masterKey, KEY_DERIVATION_SALT, KEY_LENGTH, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    })
  } catch (cause) {
    // scrypt 在参数非法或内存不足时抛错。**不降级、不换算法**：派生不出密钥
    // 就意味着加解密不可用，必须让调用方看见。
    throw new CredentialCryptoError(
      `从 CREDENTIAL_MASTER_KEY 派生密钥失败（scrypt N=${String(SCRYPT_N)},r=${String(SCRYPT_R)},p=${String(SCRYPT_P)}）：${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    )
  }

  derivedKeyCache.set(masterKey, key)
  return key
}

/**
 * 加密一个凭据对象。
 *
 * @param masterKey `env.CREDENTIAL_MASTER_KEY`
 * @param payload   明文对象，形状由 `CredentialPayloads` 按 kind 约束
 * @returns 形如 `v1.<nonce>.<ciphertext>.<authTag>` 的字符串（四段都是 base64）
 */
export function encryptJson<K extends CredentialKind>(
  masterKey: string,
  payload: CredentialPayloads[K],
): string {
  const key = deriveKey(masterKey)
  // 每次加密一个新的随机 nonce。**绝不复用** —— GCM 下 nonce 复用会直接
  // 泄露明文异或值并让伪造成为可能。
  const nonce = randomBytes(NONCE_LENGTH)

  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  // 明文只在这里出现，随即被加密；不写日志、不进错误信息
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final(),
  ])
  const authTag = cipher.getAuthTag()

  return [
    CURRENT_CRYPTO_VERSION,
    nonce.toString('base64'),
    ciphertext.toString('base64'),
    authTag.toString('base64'),
  ].join('.')
}

/**
 * 解密一个凭据对象。
 *
 * @throws {CredentialCryptoError} 格式不认识、base64 非法、长度不对、
 *         GCM 校验失败（密文被改 / 主密钥不匹配）、或明文不是合法 JSON 对象时。
 *         **任何一条都不返回兜底值。**
 */
export function decryptJson<K extends CredentialKind>(
  masterKey: string,
  stored: string,
): CredentialPayloads[K] {
  const key = deriveKey(masterKey)
  const { nonce, ciphertext, authTag } = parseStored(stored)

  let plaintext: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(authTag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (cause) {
    // —— 走到这里最常见的两种原因，**都不在信息里区分**（区分等于告诉攻击者
    //    他改对了哪一段），但都明确写成「解密失败」，不返回任何替代值：
    //      1. 密文/认证标签被改动 → GCM 校验不通过
    //      2. 主密钥与加密时用的不是同一把（含换了 CREDENTIAL_MASTER_KEY，见文件顶部缺口说明）
    throw new CredentialCryptoError(
      `凭据解密失败：认证标签校验不通过。密文可能被改动，或者主密钥与加密时不一致。` +
        `（若近期更换过 CREDENTIAL_MASTER_KEY，当前版本**不支持密钥轮换**，旧密文无法恢复，需要重新录入凭据。）` +
        `原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }

  const text = plaintext.toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new CredentialCryptoError(
      `凭据解密后的内容不是合法 JSON：解密本身成功了，但明文格式与写入时不一致。` +
        `原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // 明文不是对象 —— 说明写入侧不是本模块写的（本模块只写 JSON 对象）。
    // 这里刻意不打印明文内容：它可能是密码。
    throw new CredentialCryptoError(
      `凭据解密后的内容不是 JSON 对象（实际是 ${Array.isArray(parsed) ? '数组' : typeof parsed}），明文未按本模块的约定写入`,
    )
  }

  return parsed as CredentialPayloads[K]
}

/** 解析出来的三段原始字节 */
interface ParsedStored {
  nonce: Buffer
  ciphertext: Buffer
  authTag: Buffer
}

/**
 * 拆解存储格式并校验每一段的合法性与长度。
 *
 * 单独拆出来是因为**格式错误与认证失败的排查路径完全不同**：
 * 前者看一眼字符串就知道（比如 `v2.…` 是更高版本写的），后者要查密钥。
 * 错误信息里只说「第几段不对」，**绝不回显 stored 的内容**。
 */
function parseStored(stored: string): ParsedStored {
  const parts = stored.split('.')
  if (parts.length !== 4) {
    throw new CredentialCryptoError(
      `凭据密文格式不认识：期望 4 段（${FORMAT_HINT}），实际 ${String(parts.length)} 段`,
    )
  }

  const [version, nonceB64, ciphertextB64, authTagB64] = parts as [string, string, string, string]

  if (version !== CURRENT_CRYPTO_VERSION) {
    // ⚠️ 将来加了 v2 时，**在这里分派**到对应的解密实现；在那之前，
    // 一个不认识的版本必须明确报错，而不是拿 v1 去解（会解成乱码或直接崩）。
    throw new CredentialCryptoError(
      `凭据密文版本不认识：${version}（本服务支持 ${CURRENT_CRYPTO_VERSION}）。` +
        `若是更高版本写入的，说明需要升级服务；若是更低版本，说明缺少对应的迁移。`,
    )
  }

  const nonce = decodeBase64(nonceB64, 'nonce')
  const ciphertext = decodeBase64(ciphertextB64, 'ciphertext')
  const authTag = decodeBase64(authTagB64, 'authTag')

  if (nonce.length !== NONCE_LENGTH) {
    throw new CredentialCryptoError(
      `凭据密文的 nonce 长度不对：期望 ${String(NONCE_LENGTH)} 字节，实际 ${String(nonce.length)} 字节`,
    )
  }
  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new CredentialCryptoError(
      `凭据密文的认证标签长度不对：期望 ${String(AUTH_TAG_LENGTH)} 字节，实际 ${String(authTag.length)} 字节`,
    )
  }
  if (ciphertext.length === 0) {
    throw new CredentialCryptoError('凭据密文的密文段为空 —— 那不是一条有效记录')
  }

  return { nonce, ciphertext, authTag }
}

/**
 * 严格地解一段 base64。
 *
 * 为什么不直接 `Buffer.from(s, 'base64')`：它**遇到非法字符不报错**，
 * 而是静默跳过（`Buffer.from('!!!!', 'base64')` 得到空 Buffer）。
 * 那正是「静默兜底」—— 一段被改坏的密文会被悄悄当成另一段内容，
 * 这里必须先按正则拒掉。
 */
function decodeBase64(value: string, segment: string): Buffer {
  if (value.length === 0) {
    throw new CredentialCryptoError(`凭据密文的 ${segment} 段为空`)
  }
  if (!BASE64_PATTERN.test(value)) {
    throw new CredentialCryptoError(`凭据密文的 ${segment} 段不是合法 base64`)
  }
  return Buffer.from(value, 'base64')
}
