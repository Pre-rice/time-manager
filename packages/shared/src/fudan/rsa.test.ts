import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encryptPkcs1v15, parseRsaPublicKey } from './rsa.js'
import { FudanAuthError } from './errors.js'

/**
 * `rsa.ts` 的单测。
 *
 * ⚠️ 这里用**本地生成的真实 RSA 密钥对**验证：我们算出的密文用配对的私钥
 * 能解回明文。这条断言能抓住「填充写错」「模幂写错」「字节序写错」三类错，
 * 而只检查「密文长度是 256 字节」抓不到。
 *
 * 另外还有一条**真实服务器**的验证（不在单测里，因为它需要真实账号）：
 * 用假学号把本文件算出的密文提交给 `id.fudan.edu.cn/idp/authn/authExecute`，
 * 服务器返回的是「用户名或密码错误」而不是解密失败 —— 说明填充与编码是对的。
 */

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const spkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

function decrypt(cipherBase64: string): string {
  return privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(cipherBase64, 'base64'),
  ).toString('utf8')
}

describe('RSAES-PKCS1-v1_5', () => {
  it('公钥能解出模数与指数（2048 位 / 65537）', () => {
    const { modulus, exponent } = parseRsaPublicKey(spkiBase64)
    expect(exponent).toBe(65537n)
    // 2048 位 → 2^2047 ≤ n < 2^2048
    expect(modulus.toString(2).length).toBe(2048)
  })

  it('加密结果能被私钥解回明文（含中文与 emoji）', () => {
    const password = 'fudan-p@ssw0rd-中文-🔐'
    const cipher = encryptPkcs1v15(spkiBase64, password)

    // 2048 位密钥 → 固定 256 字节密文 → base64 512 字符
    expect(Buffer.from(cipher, 'base64').length).toBe(256)
    expect(decrypt(cipher)).toBe(password)
  })

  it('每次加密结果都不同（PKCS#1 v1.5 的随机填充确实在起作用）', () => {
    const a = encryptPkcs1v15(spkiBase64, 'same-password')
    const b = encryptPkcs1v15(spkiBase64, 'same-password')
    expect(a).not.toBe(b)
    expect(decrypt(a)).toBe('same-password')
    expect(decrypt(b)).toBe('same-password')
  })

  it('超长明文 → 抛错，**不截断、不哈希顶替**', () => {
    const tooLong = 'x'.repeat(300) // 256 字节密钥最多 245 字节
    expect(() => encryptPkcs1v15(spkiBase64, tooLong)).toThrowError(FudanAuthError)
    expect(() => encryptPkcs1v15(spkiBase64, tooLong)).toThrowError(/不做截断/)
  })

  it('不是 base64 / 不是 SPKI → 抛错并带上原文片段', () => {
    expect(() => parseRsaPublicKey('这不是 base64!!!')).toThrowError(FudanAuthError)

    // 合法 base64，但不是 SPKI 结构
    const notSpki = Buffer.from('hello').toString('base64')
    expect(() => parseRsaPublicKey(notSpki)).toThrowError(/SEQUENCE|DER/)
  })
})
