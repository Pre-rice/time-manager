/**
 * 推送载荷的**纯逻辑**部分 —— 不 import 任何原生模块。
 *
 * ## 为什么单独一个文件
 * `notifications/index.ts` 要 `import * as Notifications from 'expo-notifications'`，
 * 而那会把整个 React Native 原生栈拖进来 —— 于是**解析逻辑在 Node 里测不了**
 * （单测环境不是 RN 运行时）。
 *
 * 把「解析推送载荷」这种纯函数放在这里，就能有真实的单测；
 * 而「排通知」这类真的需要原生能力的部分留在 `index.ts`，
 * **不写假测试去假装覆盖了它**。
 *
 * 顺带一个好处：将来服务端要发推送时，可以直接引用这里的类型定义，
 * 不必把 `expo-notifications` 拖进服务端依赖。
 */

/**
 * 推送载荷。形状由服务端决定（P2 实现），这里只是消费方。
 *
 * 刻意**不放进 `@tm/shared/contracts`**：它是推送通道的载荷，
 * 不是 HTTP API 的响应形状，两者演进节奏不同
 * （改推送载荷不该动契约版本号，反之亦然）。
 * 等 P2 服务端真发推送时，若确认要共享，再提升到 contracts。
 */
export interface MorningPushPayload {
  /** 文案全文 —— 本地通知的内容必须在排定时就确定，所以整段带过来 */
  text: string
  /** 目标弹出时刻（UTC ISO）。通常当天 07:00 北京时间 */
  fireAt: string
  /** 该推送对应的业务日期（`YYYY-MM-DD`），用于跨天去重 */
  date: string
}

/**
 * 早安推送的本地通知上，用来记「这条是排给哪一天的」的 `data` 字段名。
 *
 * 去重直接查系统里**真实已排定的通知**，而不是自己记一个标志位：
 * 用户可能在系统设置里把通知清掉了，标志位会与实际不一致 ——
 * 那时会出现「以为排过、其实没排」，早上就是收不到。
 */
export const MORNING_DATE_KEY = 'morningDate'

/**
 * 从推送 data 里解析载荷。
 *
 * **解析失败就抛错，不兜底、不猜一个时间**（铁律：禁止用估算值顶替真实数据）。
 * 一场「不知道几点弹」的早安推送没有意义，静默丢掉又会让人以为链路通了。
 *
 * @throws {Error} 缺少字段、字段类型不对，或时间/日期格式非法时。
 *                 错误信息里带上**收到的原始内容**，便于定位服务端发了什么。
 */
export function parseMorningPayload(data: Record<string, unknown>): MorningPushPayload {
  const text = data['text']
  const fireAt = data['fireAt']
  const date = data['date']

  if (typeof text !== 'string' || text.length === 0) {
    throw new Error(`推送载荷缺少 text 字段（或为空）。收到：${JSON.stringify(data)}`)
  }
  if (typeof fireAt !== 'string' || Number.isNaN(Date.parse(fireAt))) {
    throw new Error(`推送载荷的 fireAt 不是合法时间：${JSON.stringify(fireAt)}`)
  }
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`推送载荷的 date 不是 YYYY-MM-DD：${JSON.stringify(date)}`)
  }

  return { text, fireAt, date }
}
