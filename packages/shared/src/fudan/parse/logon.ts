import { FudanAuthError } from '../errors.js'

/**
 * **登录跳转页识别** —— 纯函数，输入 HTML，判断它是不是 SSO 登录页。
 *
 * ⚠️ 这个文件很小，但它拦的是旧项目最典型的一类事故。
 *
 * 旧项目仓库里那两个 `test_*.html` **不是抓取响应样本，而是 SSO logon 跳转页**：
 * 内容是 `location = "…/student/sso/login?…&ticket=ST-…"` 的 `doSubmit()` 脚本。
 * 当年的代码把它当普通课表页解析，于是：
 *
 * ```
 * 抓取 → session 过期 → 拿回 logon 页 → HTML 解析出 0 门课
 *      → 「解析成功，0 门课」→ 覆盖掉本地已有的课程数据
 * ```
 *
 * 这就是「抓不到数据却报告成功」，也是为什么这条必须是**显式抛错**。
 */

/**
 * logon 页的特征。
 *
 * 用多个特征而不是一个，是因为教务改版可能改掉其中任意一个。
 * 命中**任意一个**就判定为登录页 —— 宁可误报（让用户重新登录，代价很小），
 * 不可漏报（把登录页当数据，代价是数据被清空）。
 */
const LOGON_MARKERS: readonly { pattern: RegExp; why: string }[] = [
  // 旧项目那两个 fixture 里的确切形态
  { pattern: /doSubmit\s*\(/, why: '`doSubmit()` 跳转脚本' },
  { pattern: /\/student\/sso\/login/, why: '教务侧 SSO 登录路径 `/student/sso/login`' },
  { pattern: /\/authserver\/login/, why: '统一身份认证路径 `/authserver/login`' },
  { pattern: /ticket\s*=\s*ST-/, why: 'CAS 票据 `ticket=ST-…`' },
  { pattern: /name\s*=\s*["']execution["']/, why: 'CAS 登录表单字段 `execution`' },
  { pattern: /name\s*=\s*["']lt["']/, why: 'CAS 登录表单字段 `lt`' },
  { pattern: /id\s*=\s*["']loginForm["']/, why: 'CAS 登录表单 `#loginForm`' },
]

/**
 * 判断一段响应文本是不是登录跳转页。
 *
 * @param body 响应体原文
 * @returns 命中则返回命中的原因（用于错误信息）；未命中返回 `null`
 */
export function detectLogonPage(body: string): string | null {
  // 只看前若干字符：登录页的特征都在 head/script 里，
  // 而课表页正文很长，全文扫描会白白拖慢。
  // 但 `doSubmit` 可能出现在页面后部，所以窗口取大一些。
  const probe = body.slice(0, 20_000)

  for (const { pattern, why } of LOGON_MARKERS) {
    if (pattern.test(probe)) return why
  }
  return null
}

/**
 * 命中登录页就抛 `FudanAuthError`。
 *
 * 在**每个**抓取出口调用它 —— 登录后、拿课表后、拿考试安排后。
 * 只在登录那一步检查是不够的：session 可能在任何一次请求之间过期。
 *
 * @throws {FudanAuthError} 响应体是登录跳转页时
 */
export function assertNotLogonPage(body: string, context: string): void {
  const marker = detectLogonPage(body)
  if (marker === null) return

  throw new FudanAuthError(
    `${context}：拿回的是**统一身份认证登录页**，不是数据（命中特征：${marker}）。` +
      `这说明教务 session 已失效、或凭据不对。` +
      `**绝不能把它当成「没有数据」** —— 那样会把已有数据覆盖成空。`,
    {
      expected: '教务数据（JSON 或课表页 HTML）',
      actual: body.slice(0, 4_000),
    },
  )
}
