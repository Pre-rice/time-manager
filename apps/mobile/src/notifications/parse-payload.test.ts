import { describe, expect, it } from 'vitest'
import { parseMorningPayload } from './payload.js'

/**
 * 推送载荷解析的单测。
 *
 * ⚠️ **只测纯函数部分**：`parseMorningPayload` 住在 `./payload.ts`，
 * 那个文件**不 import 任何原生模块**，所以能在 Node 里跑。
 * 真正排通知的 `scheduleMorningNotification` 依赖 `expo-notifications`
 * 与原生闹钟，**只能在 Expo Go / 真机上验** —— 这里不写假测试去假装覆盖了它。
 *
 * 为什么解析必须严格：一条「不知道几点弹、内容也可能不对」的早安推送没有意义。
 * 铁律禁止用估算值顶替真实数据 —— 所以解析失败一律**抛错**，
 * 而不是兜底成「现在就弹」或「明天 7 点弹」。
 */

const valid = {
  text: '今天有 2 场考试，记得带计算器。',
  fireAt: '2026-03-04T23:00:00.000Z', // 北京 3/5 07:00
  date: '2026-03-05',
}

describe('parseMorningPayload', () => {
  it('正常载荷原样解析', () => {
    expect(parseMorningPayload(valid)).toEqual(valid)
  })

  it('缺少 text → 抛错，且错误里带上收到的内容（便于定位）', () => {
    const { text, ...rest } = valid
    void text
    expect(() => parseMorningPayload(rest)).toThrow(/缺少 text/)
    // 错误消息里要有原始 data，否则排查时不知道服务端到底发了什么
    expect(() => parseMorningPayload(rest)).toThrow(/fireAt/)
  })

  it('text 是空串 → 抛错（空白的早安推送等于没发）', () => {
    expect(() => parseMorningPayload({ ...valid, text: '' })).toThrow(/text/)
  })

  it('text 不是字符串 → 抛错，不隐式转换', () => {
    expect(() => parseMorningPayload({ ...valid, text: 123 })).toThrow(/text/)
  })

  it('fireAt 不是合法时间 → 抛错，不猜一个时刻', () => {
    expect(() => parseMorningPayload({ ...valid, fireAt: '明天早上' })).toThrow(/fireAt/)
    expect(() => parseMorningPayload({ ...valid, fireAt: '' })).toThrow(/fireAt/)
  })

  it('fireAt 缺失 → 抛错', () => {
    const { fireAt, ...rest } = valid
    void fireAt
    expect(() => parseMorningPayload(rest)).toThrow(/fireAt/)
  })

  it('date 格式不对 → 抛错（跨天去重依赖它，格式错了会重复排通知）', () => {
    expect(() => parseMorningPayload({ ...valid, date: '2026/03/05' })).toThrow(/date/)
    expect(() => parseMorningPayload({ ...valid, date: '20260305' })).toThrow(/date/)
  })

  it('完全空的 data → 抛错，且报的是第一个缺的字段', () => {
    expect(() => parseMorningPayload({})).toThrow(/text/)
  })
})
