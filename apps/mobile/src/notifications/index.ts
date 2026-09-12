import * as Notifications from 'expo-notifications'
import * as Device from 'expo-device'
import { Platform } from 'react-native'
import type { MorningPushPayload } from './payload.js'

/**
 * 本地通知与推送接入 —— **原生能力部分**。
 *
 * 纯逻辑（推送载荷解析、`MORNING_DATE_KEY`）在 `./payload.ts`，
 * 这样它能在 Node 单测环境里被测到，而本文件依赖原生模块、只能在真机验。
 * 两边的边界刻意划清楚：**不写假测试去假装覆盖了原生部分**。
 *
 * 完整链路（`docs/数据一致性与任务可靠性设计.md` §3.3.1，用户已定案）：
 *
 * ```
 * 每天 04:00（北京）= Vercel cron UTC 20:00
 *   └─ 服务端生成当天早安文案（内容与时刻无关）
 *   └─ 经 Expo Push API 下发：{ 文案全文, 目标弹出时刻 07:00 }
 *         ↓
 * 手机收到系统推送（此时可能锁屏，用户无感）
 *   └─ App 的后台消息处理器被唤醒
 *   └─ 用收到的文案内容**排定一条 07:00 的本地通知**
 *         ↓
 * 07:00 本地通知准时弹出（由**系统**保证，不受 cron ±59 分钟精度影响）
 * ```
 *
 * **为什么推送载荷要带文案全文、而不是只发一个「有新消息」的信标**：
 * 本地通知的**内容必须在排定时就确定**。只发信标的话客户端仍需联网取正文，
 * 就又回到「客户端必须在线」的问题 —— 而凌晨 4 点它通常不在线。
 *
 * ---
 *
 * ⚠️ **一条必须如实说明的实现限制（已读库源码确认，不是推测）**
 *
 * `expo-notifications` 的 `ExpoSchedulingDelegate.setupAlarm()` 是这样写的：
 *
 * ```kotlin
 * if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager.canScheduleExactAlarms()) {
 *   AlarmManagerCompat.setExactAndAllowWhileIdle(...)   // 精确
 * } else {
 *   AlarmManagerCompat.setAndAllowWhileIdle(...)        // 非精确，且**不报错**
 * }
 * ```
 *
 * 而该库的 `AndroidManifest.xml` **只声明了 `RECEIVE_BOOT_COMPLETED` 与
 * `POST_NOTIFICATIONS`**，**没有 `SCHEDULE_EXACT_ALARM` / `USE_EXACT_ALARM`**。
 *
 * 后果：**Android 12+ 上，若不额外声明权限，通知会静默退化为非精确闹钟**
 * （可能晚几分钟到几十分钟），而代码不会收到任何错误 —— 这正是
 * `docs/AGENTS.md` 禁止的「静默降级」。`docs/视图与交互设计.md` §六.1 已声明
 * 「能否准时响必须真机验证，不能凭推测承诺」，本文件的 `exactAlarmReport()`
 * 就是为那次验证准备的。
 *
 * 本端已做的两件事：
 *   1. `app.json` 里用 `android.permissions` 显式声明 `SCHEDULE_EXACT_ALARM`
 *      （**需要 development build 才生效**；Expo Go 用不了自定义原生配置）
 *   2. 界面（设置页 → 通知自检）**如实显示**「精确闹钟是否可用」，
 *      而不是让用户以为一定准时
 */

/** 早安推送的本地通知跨天去重用的 `data` 字段名（纯逻辑在 `./payload.ts`，便于单测） */
export { MORNING_DATE_KEY, parseMorningPayload, type MorningPushPayload } from './payload.js'

/** Android 通知渠道 id —— Android 8+ 上不建渠道，通知根本不显示 */
export const MORNING_CHANNEL_ID = 'morning-briefing'

/**
 * 前台收到通知时怎么表现。
 *
 * 必须在模块加载时调用一次（`App.tsx` 里调用 `configureNotificationHandler()`）。
 * 不做这件事的话，App 在前台时通知**不会显示** —— 表现为「通知没生效」，
 * 是个很容易误判成 bug 的行为。
 */
export function configureNotificationHandler(): void {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  })
}

/** 建 Android 通知渠道。Android 8+ 上不建渠道 = 通知不显示 */
async function ensureAndroidChannel(): Promise<void> {
  if (Platform.OS !== 'android') return
  await Notifications.setNotificationChannelAsync(MORNING_CHANNEL_ID, {
    name: '每日简报',
    importance: Notifications.AndroidImportance.DEFAULT,
    // 文案是给人读的，不需要响铃震动 —— 早上 7 点响铃会让人想关掉它
    sound: null,
    vibrationPattern: [0],
  })
}

export type PermissionState = 'granted' | 'denied' | 'undetermined'

export async function getPermissionState(): Promise<PermissionState> {
  const settings = await Notifications.getPermissionsAsync()
  if (settings.granted) return 'granted'
  return settings.canAskAgain ? 'undetermined' : 'denied'
}

/**
 * 申请通知权限（Android 13+ 是运行时权限）。
 *
 * @returns 申请之后的状态。**不重试、不引导跳设置** —— 那属于界面的决定
 */
export async function requestPermission(): Promise<PermissionState> {
  await ensureAndroidChannel()
  const settings = await Notifications.requestPermissionsAsync()
  if (settings.granted) return 'granted'
  return settings.canAskAgain ? 'undetermined' : 'denied'
}

export interface ScheduleResult {
  /** 是否真的排上了 */
  scheduled: boolean
  /** 为什么没排上（`scheduled` 为 false 时必有值）—— 界面直接显示，不吞掉 */
  reason?: string
  /** 通知 id（排上时） */
  identifier?: string
  /** 实际排定的触发时刻 */
  fireAt?: string
}

/**
 * 用收到的文案排定一条本地通知。
 *
 * ## 幂等
 * 同一天重复收到推送时**不会排两条**：先用 `getAllScheduledNotificationsAsync()`
 * 查当天是否已有排定。为什么要查真实排定列表而不是自己记一个标志位：
 * 用户可能在系统设置里清掉了通知，标志位会与实际不一致。
 *
 * ## 目标时刻已过怎么办 —— 三种处理，这里选「补弹一次」
 * | 情形 | 本实现 |
 * |---|---|
 * | `fireAt` 在未来 | 正常排定 |
 * | `fireAt` 已过但在**同一天内** | **立即弹**（用户刚醒，正是要看的时候） |
 * | `fireAt` 已过且**不是同一天** | **不弹**，返回 `reason` 说明 —— 一条昨天的早安没有意义 |
 *
 * @param payload 解析好的推送载荷
 * @param businessDateToday 今天（业务日期 `YYYY-MM-DD`）—— 用于判断「是不是同一天」
 */
export async function scheduleMorningNotification(
  payload: MorningPushPayload,
  businessDateToday: string,
): Promise<ScheduleResult> {
  const permission = await getPermissionState()
  if (permission !== 'granted') {
    return {
      scheduled: false,
      reason:
        permission === 'denied'
          ? '通知权限被拒绝，无法排定本地通知'
          : '尚未申请通知权限，无法排定本地通知',
    }
  }

  await ensureAndroidChannel()

  // 幂等：当天已经排过就不再排
  const existing = await Notifications.getAllScheduledNotificationsAsync()
  const already = existing.find(
    (request) => request.content.data?.['morningDate'] === payload.date,
  )
  if (already !== undefined) {
    return {
      scheduled: true,
      identifier: already.identifier,
      reason: '当天已排定过，未重复排定',
    }
  }

  const fireAt = new Date(payload.fireAt)
  const now = new Date()
  let triggerDate: Date

  if (fireAt.getTime() > now.getTime()) {
    triggerDate = fireAt
  } else if (payload.date === businessDateToday) {
    // 已经过了弹出时刻但文案是今天的 → 立即弹（这是唯一「补弹」的合法情形）
    triggerDate = now
  } else {
    return {
      scheduled: false,
      reason: `文案对应的日期是 ${payload.date}，弹出时刻 ${payload.fireAt} 已过，不再补弹`,
    }
  }

  const identifier = await Notifications.scheduleNotificationAsync({
    content: {
      title: '今日简报',
      body: payload.text,
      data: { morningDate: payload.date },
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: triggerDate,
      channelId: MORNING_CHANNEL_ID,
    },
  })

  return { scheduled: true, identifier, fireAt: triggerDate.toISOString() }
}

/** 当前已排定的本地通知（设置页展示用） */
export async function listScheduled(): Promise<
  { identifier: string; date: unknown; title: string | null }[]
> {
  const all = await Notifications.getAllScheduledNotificationsAsync()
  return all.map((request) => ({
    identifier: request.identifier,
    date: request.content.data?.['morningDate'] ?? null,
    title: request.content.title ?? null,
  }))
}

/**
 * **本地通知自检报告** —— 给「设置 → 通知自检」页面用。
 *
 * 存在的理由：`docs/视图与交互设计.md` §六.1 已经声明
 * 「手机上闹钟能否准时响，**需要真机验证**；我不能凭推测承诺它一定准」。
 * 既然不能承诺，就必须让**用户自己一眼看到当前设备的真实状态**。
 *
 * ⚠️ 这份报告**只报事实**，不做任何「应该没问题」的推断。
 * 特别地：`exactAlarm` 为 `unknown` 时**不写成「可用」**。
 */
export interface NotificationDiagnostics {
  /** 是否真机（模拟器上的通知行为与真机不一致） */
  isDevice: boolean
  platform: string
  /** Android API 级别（`Platform.Version` 在 Android 上是 number） */
  androidApiLevel: number | null
  permission: PermissionState
  /**
   * 精确闹钟权限状态。
   *
   * `unknown` 是**诚实的默认值**：`expo-notifications` 没有暴露
   * `AlarmManager.canScheduleExactAlarms()` 的 JS 接口，
   * 所以我们在 JS 侧**无法确知**它是否可用。
   * 唯一可靠的判断方式是实际排一条通知看它准不准 —— 见 `verifyScheduling()`。
   */
  exactAlarm: 'granted' | 'denied' | 'unknown'
  /** 已排定的本地通知条数 */
  scheduledCount: number
  /** 给用户看的一段结论（**包含不确定的部分**） */
  notes: string[]
}

export async function collectDiagnostics(): Promise<NotificationDiagnostics> {
  const isDevice = Device.isDevice
  const permission = await getPermissionState()
  const scheduled = await Notifications.getAllScheduledNotificationsAsync()
  const androidApiLevel =
    Platform.OS === 'android' && typeof Platform.Version === 'number' ? Platform.Version : null

  const notes: string[] = []

  if (!isDevice) {
    notes.push('当前不是真机（模拟器/网页）。通知与精确闹钟的行为在模拟器上与真机不一致。')
  }

  if (permission !== 'granted') {
    notes.push(
      permission === 'denied'
        ? '通知权限已被拒绝。需到系统设置里手动开启，应用内无法再次申请。'
        : '尚未申请通知权限。点击「申请通知权限」即可。',
    )
  }

  if (androidApiLevel !== null && androidApiLevel >= 31) {
    /**
     * 这一段是**如实说明**，不是免责声明。
     * 依据是 `expo-notifications` 的 `ExpoSchedulingDelegate.setupAlarm()` 源码：
     * 拿不到精确闹钟权限时它会调 `setAndAllowWhileIdle`（非精确）且**不抛错**。
     */
    notes.push(
      'Android 12+ ：精确闹钟需要 SCHEDULE_EXACT_ALARM 权限（已在 app.json 声明，' +
        '但 Expo Go 用不了自定义原生配置，需 development build）。' +
        '拿不到时系统会退化为「非精确闹钟」——可能晚几分钟到几十分钟，且不会报错。',
    )
    notes.push(
      '本应用**无法在 JS 侧读取**「精确闹钟是否已授权」（expo-notifications 未暴露该接口），' +
        '所以这里只能显示「未知」。唯一可靠的验证是：排一条 1 分钟后的通知，看它是否准点弹出。',
    )
  }

  if (Platform.OS === 'android') {
    notes.push(
      '各厂商（小米 / 华为 / OPPO / vivo）的省电策略可能杀掉后台，导致通知不弹。' +
        '需在系统设置里把本应用加入「电池不优化 / 允许后台运行」白名单。',
    )
  }

  notes.push(
    '远程推送（Expo Push）在 Expo Go 里**做不到**：Expo Go 用的是共享的 FCM 凭据，' +
      '推送会投递到 Expo Go 而不是本应用。需下沉到 development build。',
  )

  return {
    isDevice,
    platform: Platform.OS,
    androidApiLevel,
    permission,
    // 不猜：没有接口就是 `unknown`
    exactAlarm: 'unknown',
    scheduledCount: scheduled.length,
    notes,
  }
}

export interface VerifyResult {
  ok: boolean
  /** 排定的时刻与预期相差多少毫秒（`ok` 为 false 时也可能有值） */
  driftMs: number | null
  message: string
}

/**
 * 主动验证一次排程：排一条 `delaySeconds` 秒后的通知，然后问系统
 * 「它下一次会在什么时候触发」。
 *
 * ⚠️ **这不能证明「精确闹钟可用」**：它证明的是「排程被接受了」。
 * 是否精确要等它真的弹出来看时间 —— 那一步只能人工做（真机上）。
 * 所以本函数**不返回「精确」这个结论**，只返回「排进去的时刻」。
 */
export async function verifyScheduling(delaySeconds = 60): Promise<VerifyResult> {
  const permission = await getPermissionState()
  if (permission !== 'granted') {
    return { ok: false, driftMs: null, message: '没有通知权限，无法验证' }
  }

  await ensureAndroidChannel()

  const target = new Date(Date.now() + delaySeconds * 1000)
  const trigger = {
    type: Notifications.SchedulableTriggerInputTypes.DATE,
    date: target,
    channelId: MORNING_CHANNEL_ID,
  } as const

  const nextFire = await Notifications.getNextTriggerDateAsync(trigger)
  const identifier = await Notifications.scheduleNotificationAsync({
    content: {
      title: '排程自检',
      body: `${delaySeconds} 秒后的自检通知。请记录它实际弹出的时刻，与下方预期时刻比对。`,
      data: { kind: 'self-check' },
    },
    trigger,
  })

  const driftMs = nextFire === null ? null : nextFire - target.getTime()

  return {
    ok: true,
    driftMs,
    message:
      `已排定一条通知（id ${identifier}）。\n` +
      `预期弹出：${target.toLocaleString()}\n` +
      `系统报的下一次触发：${nextFire === null ? '（未提供）' : new Date(nextFire).toLocaleString()}\n` +
      `两者相差：${driftMs === null ? '未知' : `${String(driftMs)} 毫秒`}\n` +
      `⚠️ 请对照**实际弹出时刻**判断准不准 —— 上面这个值只反映排程被接受，不反映系统的实际调度精度。`,
  }
}

/** 取消所有已排定的本地通知 */
export async function cancelAll(): Promise<void> {
  await Notifications.cancelAllScheduledNotificationsAsync()
}
