import { FudanAuthError } from './errors.js'

/**
 * RSAES-PKCS1-v1_5 加密 —— 复旦新版统一身份认证用它加密密码。
 *
 * ## 为什么自己写这几十行
 *
 *   1. `packages/shared` 的硬约束是「**不得引用 Node 专有 API**」
 *      （见 `packages/shared/tsconfig.json` 的注释），所以不能用 `node:crypto`；
 *   2. WebCrypto 的 `crypto.subtle` **不支持** PKCS#1 v1.5（只有 OAEP），
 *      而复旦前端用的是 JSEncrypt —— 正是 PKCS#1 v1.5，换成 OAEP 服务器不认；
 *   3. 引入第三方大数库会为这一处加一个新依赖，违反项目的「少依赖」取向。
 *
 * 所以这里用 BigInt 实现**最小必要的一段**：从 SPKI 里取出 `(n, e)`、
 * 按 PKCS#1 v1.5 填充、做模幂。**不实现解密、不实现签名** —— 用不到的一行都不写。
 *
 * ## 实测依据（2026-09-18）
 *
 * 用真实服务器验证过：用一个**假学号**提交本文件算出的密文，
 * 服务器返回 `认证失败…用户名或密码错误`（而不是「解密失败」）——
 * 说明密文被正确解开。见用户报告里的探测输出。
 */

/** 解析出来的 RSA 公钥参数 */
export interface RsaPublicKey {
  modulus: bigint
  exponent: bigint
}

/**
 * 从 base64 的 SubjectPublicKeyInfo（SPKI）里解出 `(n, e)`。
 *
 * @throws {FudanAuthError} 结构不是 RSA SPKI —— **不猜**，把原文交出去
 */
export function parseRsaPublicKey(derBase64: string): RsaPublicKey {
  const der = bytesFromBase64(derBase64, 'RSA 公钥')

  // SubjectPublicKeyInfo ::= SEQUENCE { AlgorithmIdentifier, BIT STRING }
  const outer = readTlv(der, 0, 'RSA 公钥')
  if (outer.tag !== TAG_SEQUENCE) {
    throw keyError(`RSA 公钥最外层不是 SEQUENCE（tag=0x${outer.tag.toString(16)}）`, derBase64)
  }

  const algorithm = readTlv(outer.content, 0, 'RSA 公钥')
  if (algorithm.tag !== TAG_SEQUENCE) {
    throw keyError('RSA 公钥缺少 AlgorithmIdentifier', derBase64)
  }

  const bitString = readTlv(outer.content, algorithm.next, 'RSA 公钥')
  if (bitString.tag !== TAG_BIT_STRING) {
    throw keyError('RSA 公钥缺少 BIT STRING', derBase64)
  }
  if (bitString.content.length === 0) {
    throw keyError('RSA 公钥的 BIT STRING 是空的', derBase64)
  }

  // BIT STRING 的第一个字节是「未使用位数」，RSA 里恒为 0
  const inner = bitString.content.subarray(1)
  const rsaKey = readTlv(inner, 0, 'RSA 公钥')
  if (rsaKey.tag !== TAG_SEQUENCE) {
    throw keyError('RSA 公钥内部的 pkcs1 结构不是 SEQUENCE', derBase64)
  }

  const modulusTlv = readTlv(rsaKey.content, 0, 'RSA 公钥')
  const exponentTlv = readTlv(rsaKey.content, modulusTlv.next, 'RSA 公钥')
  if (modulusTlv.tag !== TAG_INTEGER || exponentTlv.tag !== TAG_INTEGER) {
    throw keyError('RSA 公钥的模数/指数不是 INTEGER', derBase64)
  }

  const modulus = bytesToBigInt(modulusTlv.content)
  const exponent = bytesToBigInt(exponentTlv.content)
  if (modulus <= 0n || exponent <= 0n) {
    throw keyError('RSA 公钥的模数或指数不是正数', derBase64)
  }

  return { modulus, exponent }
}

/**
 * 用公钥加密（PKCS#1 v1.5），返回 base64 密文。
 *
 * @param publicKeyBase64 认证服务器 `/authn/getJsPublicKey` 返回的 `data`
 * @param plaintext 明文密码（UTF-8）
 */
export function encryptPkcs1v15(publicKeyBase64: string, plaintext: string): string {
  const { modulus, exponent } = parseRsaPublicKey(publicKeyBase64)
  const keyBytes = byteLengthOf(modulus)
  const message = new TextEncoder().encode(plaintext)

  // EM = 0x00 || 0x02 || PS || 0x00 || M，PS 至少 8 字节非零随机数
  if (message.length > keyBytes - 11) {
    throw new FudanAuthError(
      `密码长度超出这把 RSA 公钥能加密的上限（密钥 ${keyBytes * 8} 位，` +
        `最多 ${keyBytes - 11} 字节，实为 ${message.length} 字节）。` +
        `**不做截断、不做哈希顶替** —— 请把这条原文交给维护者。`,
      { expected: `≤ ${keyBytes - 11} 字节`, actual: `${message.length} 字节` },
    )
  }

  const paddingLength = keyBytes - 3 - message.length
  const padding = new Uint8Array(paddingLength)
  fillRandomNonZero(padding)

  const block = new Uint8Array(keyBytes)
  block[0] = 0x00
  block[1] = 0x02
  block.set(padding, 2)
  block[2 + paddingLength] = 0x00
  block.set(message, 3 + paddingLength)

  const encrypted = modPow(bytesToBigInt(block), exponent, modulus)
  return base64FromBytes(bigIntToBytes(encrypted, keyBytes))
}

// ─────────────────────────────────────────────────────────────────────────────
// 内部工具
// ─────────────────────────────────────────────────────────────────────────────

const TAG_INTEGER = 0x02
const TAG_BIT_STRING = 0x03
const TAG_SEQUENCE = 0x30

interface Tlv {
  tag: number
  content: Uint8Array
  /** 下一个 TLV 在**同一个输入数组**里的偏移 */
  next: number
}

/**
 * 读一个 DER 的 TLV。
 *
 * 只支持长度 ≤ 4 字节的长形式（RSA 公钥用不到更长的），越界即抛错。
 * `offset` 是相对于 `input` 的绝对偏移（这样 `next` 能直接用于下一次调用）。
 */
function readTlv(input: Uint8Array, offset: number, context: string): Tlv {
  if (offset + 2 > input.length) {
    throw keyError(`${context}：DER 数据在偏移 ${offset} 处就结束了`, '')
  }

  const tag = input[offset]!
  let cursor = offset + 1
  let length = input[cursor]!
  cursor += 1

  if ((length & 0x80) !== 0) {
    const lengthBytes = length & 0x7f
    if (lengthBytes === 0 || lengthBytes > 4) {
      throw keyError(`${context}：不支持的 DER 长度形式（${lengthBytes} 字节）`, '')
    }
    length = 0
    for (let i = 0; i < lengthBytes; i += 1) {
      const byte = input[cursor]
      if (byte === undefined) throw keyError(`${context}：DER 长度字段不完整`, '')
      length = (length << 8) | byte
      cursor += 1
    }
  }

  const end = cursor + length
  if (end > input.length) {
    throw keyError(`${context}：DER 声明长度 ${length} 超出实际数据`, '')
  }

  return { tag, content: input.subarray(cursor, end), next: end }
}

/** 把公钥相关的错误统一成 `FudanAuthError`，并带上原文（前 400 字符） */
function keyError(message: string, actual: string): FudanAuthError {
  return new FudanAuthError(`解析复旦的 RSA 公钥失败：${message}`, {
    expected: 'RSA 公钥的 SubjectPublicKeyInfo（SPKI）结构',
    actual: actual.slice(0, 400),
  })
}

function bytesFromBase64(value: string, context: string): Uint8Array {
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch (cause) {
    throw new FudanAuthError(`${context}不是合法的 base64`, {
      expected: 'base64',
      actual: value.slice(0, 200),
      cause,
    })
  }
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  let remaining = value
  for (let i = length - 1; i >= 0; i -= 1) {
    bytes[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  return bytes
}

function byteLengthOf(value: bigint): number {
  let length = 1
  let remaining = value >> 8n
  while (remaining > 0n) {
    length += 1
    remaining >>= 8n
  }
  return length
}

/** 用随机字节填满数组，**零字节重抽**（PKCS#1 要求 PS 全为非零） */
function fillRandomNonZero(target: Uint8Array): void {
  const buffer = new Uint8Array(target.length)
  for (let i = 0; i < target.length; i += 1) {
    let byte = 0
    while (byte === 0) {
      crypto.getRandomValues(buffer.subarray(i, i + 1))
      byte = buffer[i]!
    }
    target[i] = byte
  }
}

/** 模幂：平方-乘法。指数是指数级时也只是 2·log₂(e) 次大数乘法，够用 */
function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let factor = base % modulus
  let power = exponent
  while (power > 0n) {
    if ((power & 1n) === 1n) result = (result * factor) % modulus
    factor = (factor * factor) % modulus
    power >>= 1n
  }
  return result
}
