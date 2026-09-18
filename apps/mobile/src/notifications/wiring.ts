import { useEffect } from 'react'
import * as Notifications from 'expo-notifications'
import {
  configureNotificationHandler,
  parseMorningPayload,
  scheduleMorningNotification,
} from './index.js'
import { businessDateOf } from '../data/time.js'

/**
 * 推送接收与本地通知排定的**接线**。
 *
 * 这一层单独放一个文件，而不是塞进 `index.ts` 或 `App.tsx`：
 *   - `index.ts` 是纯函数式的通知能力（可单测、不依赖 React）
 *   - `App.tsx` 只负责在正确的时机调用一次 `installNotificationWiring()`
 *
 * ## 链路（`docs/drafts/数据一致性与任务可靠性设计.md` §3.3.1）
 * ```
 * 服务端 04:00 cron 生成文案 → Expo Push 下发（载荷含文案全文 + 目标时刻）
 *   → 手机收到（可能锁屏）→ **本文件的处理器**被唤醒
 *   → 排定一条 07:00 的本地通知（内容此刻已确定，不需要再联网）
 *   → 07:00 由系统准时弹出
 * ```
 *
 * ## 为什么要同时挂「后台」与「前台」两个入口
 * | 场景 | 走哪个 |
 * |---|---|
 * | App 在后台/被杀（凌晨 4 点的常态） | `registerTaskAsync` 的后台任务 |
 * | App 恰好开着 | `addNotificationReceivedListener` |
 * 只挂一个的话，另一种情形下通知**永远排不上**，而用户只会看到「早上没收到」。
 *
 * ⚠️ 后台任务的可用性依赖原生能力，**在 Expo Go 里不完整** ——
 * 需要 development build。本函数不假装它在 Expo Go 里也能工作：
 * `registerTaskAsync` 失败时只记录，不抛（否则 App 起不来）。
 */

/** 后台任务的注册名。与 `expo-notifications` 的 TaskManager 同名注册 */
export const MORNING_TASK_NAME = 'tm-morning-briefing'

/** 处理一次推送载荷：解析 → 排定本地通知。失败只有日志，没有静默兜底 */
async function handlePushData(data: Record<string, unknown>): Promise<void> {
  try {
    const payload = parseMorningPayload(data)
    const result = await scheduleMorningNotification(payload, businessDateOf(new Date()))
    if (!result.scheduled) {
      // **不静默**：排不上要说出来（这里只能写日志，因为后台任务没有界面）
      console.warn(`[notifications] 早安通知未能排定：${result.reason ?? '未说明原因'}`)
    }
  } catch (cause) {
    /**
     * 解析失败**必须留下痕迹**。
     *
     * 这里的处理是「记录原文」而不是「猜一个时间弹一下」：
     * 一条不知道几点弹、内容也可能不对的早安推送没有意义。
     * 正式的失败落库（`ingest_failures`）走服务端，客户端这一侧只能记日志 ——
     * 这是**已知缺口**，见最终报告。
     */
    console.warn(
      `[notifications] 推送载荷无法解析：${cause instanceof Error ? cause.message : String(cause)}`,
      data,
    )
  }
}

let installed = false

export function installNotificationWiring(): void {
  if (installed) return
  installed = true

  // ① 前台收到通知时怎么表现（不做这一步 → 前台不显示通知）
  configureNotificationHandler()

  // ② 后台/被杀时：注册后台任务
  void (async () => {
    try {
      await Notifications.registerTaskAsync(MORNING_TASK_NAME)
    } catch (cause) {
      /**
       * Expo Go 里没有完整的后台任务能力，这里会失败。
       * **不抛**：抛了会让 App 直接起不来，而「推送排不上」是降级、
       * 「App 打不开」才是事故。但也不假装成功 —— 记一条明确的日志。
       */
      console.warn(
        `[notifications] 后台任务注册失败（Expo Go 下属预期，需 development build）：` +
          `${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  })()

  // ③ 前台/被唤醒时：监听收到的推送并排定本地通知
  Notifications.addNotificationReceivedListener((notification) => {
    void handlePushData(notification.request.content.data ?? {})
  })
}

/**
 * 供 `App.tsx` 用的 hook 形式。
 *
 * 为什么是 hook 而不是直接在模块顶层调用：注册监听器是**副作用**，
 * 放在模块顶层会让「导入这个模块」就产生副作用 —— 测试里导入即注册，
 * 不可控。放到 `useEffect` 里，挂载才生效。
 */
export function useNotificationWiring(): void {
  useEffect(() => {
    installNotificationWiring()
  }, [])
}
