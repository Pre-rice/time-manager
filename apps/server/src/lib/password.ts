import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual as nodeTimingSafeEqual,
  type ScryptOptions,
} from 'node:crypto'

/**
 * `promisify` 在这里**不能直接用**：`scrypt` 有两个重载
 * （3 参数版返回派生密钥、4 参数版带 options），而 `promisify` 的类型推导
 * 会选中**不带 options 的那个**，于是传参数组就编译不过。
 * 手写一个包装，签名与我们要用的那个重载一致，且**不靠断言**。
 */
function scrypt(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (err, derivedKey) => {
      if (err !== null) reject(err)
      else resolve(derivedKey)
    })
  })
}

/**
 * 密码哈希 —— **只存哈希，永不存明文，也永不写进日志**。
 *
 * ## 为什么用 `scrypt` 而不是 bcrypt / argon2
 *
 * `node:crypto` 自带 `scrypt`。bcrypt 与 argon2 都需要**原生扩展**，
 * 而本项目部署在 Vercel 的 Node 运行时上 —— 少一个原生依赖就少一处
 * 「本地能装、线上装不上」的风险。scrypt 是内存硬的（memory-hard），
 * 抗 GPU 暴力破解的能力足够，且是 Node 标准库。
 *
 * ## 存储格式
 *
 * ```
 * scrypt$N=16384,r=8,p=1$<salt base64>$<hash base64>
 * ```
 *
 * **参数写进字符串**而不是靠代码里的常量去猜：将来调参数时，
 * 老密码仍能用**它自己那组参数**校验通过（否则一改参数全体用户登不进来）。
 *
 * ## 一处刻意的做法：校验用恒定时间比较
 *
 * 与 `session.ts` 的 `timingSafeEqual` 同理 —— 普通 `===` 在首个不同字节处返回，
 * 攻击者可据响应时间逐字节猜。这里直接调 Node 的 `timingSafeEqual`
 * （它要求两个 Buffer 等长，所以先比长度）。
 */

/** scrypt 参数。写进哈希串，所以改这里不会让旧密码失效 */
const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_LEN = 32
const SALT_LEN = 16

interface ScryptParams {
  N: number
  r: number
  p: number
}

/**
 * 算一个密码哈希。
 *
 * @returns 形如 `scrypt$N=16384,r=8,p=1$<salt>$<hash>` 的字符串
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN)
  const derived = await scrypt(password, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  })

  const params = `N=${String(SCRYPT_N)},r=${String(SCRYPT_R)},p=${String(SCRYPT_P)}`
  return `scrypt$${params}$${salt.toString('base64')}$${derived.toString('base64')}`
}

/**
 * 校验一个密码。
 *
 * **任何解析失败都返回 `false`**，不抛错、也不「当作通过」——
 * 库里存着一个坏掉的哈希串时，正确行为是「登不进去」，不是「谁都能进」。
 * 这种「失败即拒绝」的默认方向是刻意的：安全相关的判断不能有兜底通过的分支。
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  // scrypt$<params>$<salt>$<hash>
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false
  const params = parseParams(parts[1])
  const saltB64 = parts[2]
  const hashB64 = parts[3]
  if (params === null || saltB64 === undefined || hashB64 === undefined) return false

  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(saltB64, 'base64')
    expected = Buffer.from(hashB64, 'base64')
  } catch {
    return false
  }
  if (salt.length === 0 || expected.length !== KEY_LEN) return false

  let derived: Buffer
  try {
    derived = await scrypt(password, salt, expected.length, params)
  } catch {
    // 参数非法（如 N 不是 2 的幂）时 scrypt 会抛 —— 同样按「拒绝」处理
    return false
  }

  if (derived.length !== expected.length) return false
  return nodeTimingSafeEqual(derived, expected)
}

function parseParams(raw: string | undefined): ScryptParams | null {
  if (raw === undefined) return null
  const out: Partial<ScryptParams> = {}
  for (const piece of raw.split(',')) {
    const [key, value] = piece.split('=')
    if (key === undefined || value === undefined) return null
    const n = Number(value)
    if (!Number.isInteger(n) || n <= 0) return null
    if (key === 'N') out.N = n
    else if (key === 'r') out.r = n
    else if (key === 'p') out.p = n
    else return null
  }
  if (out.N === undefined || out.r === undefined || out.p === undefined) return null
  return { N: out.N, r: out.r, p: out.p }
}
