/** Web 端的 Cookie 名 —— 与移动端/桌面的 Bearer 头是两种并列的携带方式 */
export const SESSION_COOKIE_NAME = 'session'

/**
 * 从请求里取出会话 token。
 *
 * **顺序是契约**：先 `Authorization: Bearer`，后 `Cookie`。
 * 两者同时存在时以 Bearer 为准。
 */
export function readSessionToken(request: Request): string | null {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
    if (match?.[1] !== undefined && match[1].length > 0) {
      return match[1]
    }
    // 有 Authorization 头但不是合法 Bearer —— 视为无凭据，
    // 不回退到 Cookie（避免「头写错了却靠 cookie 悄悄成功」这种隐蔽行为）
    return null
  }

  const cookieHeader = request.headers.get('cookie')
  if (cookieHeader === null) return null

  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (name === SESSION_COOKIE_NAME) {
      const value = part.slice(eq + 1).trim()
      return value.length > 0 ? decodeURIComponent(value) : null
    }
  }
  return null
}

/**
 * 计算 token 的哈希（存库用）。
 *
 * 为什么加 `SESSION_SECRET` 作为盐：单靠 SHA-256 的话，token 空间虽大，
 * 但一旦 secret 泄露与不加盐无异；加盐让「拿到库也算不出 token」这件事
 * 依赖另一个不在库里的秘密。
 */
export async function hashSessionToken(token: string, secret: string): Promise<string> {
  const data = new TextEncoder().encode(`${secret}:${token}`)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 生成一个高熵会话 token（不透明字符串，不含任何用户信息） */
export function generateSessionToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 恒定时间字符串比较 —— 用于邀请码这类秘密的比对，避免时序侧信道。
 *
 * 为什么不用 `===`：字符串比较在首个不同字符处就返回，
 * 攻击者可据响应时间逐字符猜出正确值。
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder()
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  // 长度不同也要走完整轮，避免靠耗时区分长度
  const len = Math.max(ab.length, bb.length)
  let diff = ab.length ^ bb.length
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0)
  }
  return diff === 0
}
