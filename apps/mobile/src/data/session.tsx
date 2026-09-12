import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { DEFAULT_TZID, USE_FIXTURES } from './config.js'
import { fetchServerTimezone } from './hooks.js'
import { businessDateOf, currentTzid, setBusinessTimeZone } from './time.js'
import { FIXTURE_NOW } from '../dev/fixtures.js'

/**
 * 会话与运行时环境。
 *
 * 这里管三件事：
 *   1. **「现在」是几刻** —— 假数据模式下是一个**固定时刻**（`FIXTURE_NOW`），
 *      这样界面每次打开都一样，便于肉眼比对与截图。
 *   2. **业务时区** —— 以服务端 `/health` 的 `timezone` 为权威值；拿不到就退到本地默认，
 *      并**把「未经服务端确认」这件事显式暴露出来**（见 `tzConfirmed`）。
 *   3. 时区切换后的**重渲染**（换时区后界面上所有日期都要重算）。
 *
 * ⚠️ 为什么把「时区是否已确认」单独暴露：业务时区决定「今天」是哪一天。
 * 若本地默认与服务端不一致，用户看到的「今天」会整体错一天，而**界面看起来完全正常**。
 * 这种错最难发现，所以必须在界面上留一个可见的提示位（顶部那行小字）。
 */

interface SessionValue {
  /** 当前时刻。假数据模式下固定，真实模式下每次进入页面时刷新 */
  now: Date
  /** 业务时区标识（权威值优先，否则本地默认） */
  tzid: string
  /** 业务时区是否已由服务端确认 */
  tzConfirmed: boolean
  /** 「今天」的业务日期（`YYYY-MM-DD`）—— 全应用只用这一个来源，不各自算 */
  today: string
  /** 是否处于假数据模式（界面据此在顶部标注「示例数据」） */
  fixtures: boolean
  /** 手动时钟推进（假数据模式下「切到明天」用，便于检查各页面） */
  shiftNow: (minutes: number) => void
}

const SessionContext = createContext<SessionValue | null>(null)

export function SessionProvider({ children }: { children: ReactNode }) {
  const [now, setNow] = useState<Date>(() => (USE_FIXTURES ? FIXTURE_NOW : new Date()))
  const [tzid, setTzid] = useState<string>(() => currentTzid())
  const [tzConfirmed, setTzConfirmed] = useState(false)

  // 真实模式下每分钟推进一次「现在」—— 时间轴的当前时刻线要跟着走
  useEffect(() => {
    if (USE_FIXTURES) return
    const timer = setInterval(() => {
      setNow(new Date())
    }, 60_000)
    return () => {
      clearInterval(timer)
    }
  }, [])

  // 向服务端确认业务时区（假数据模式下不请求，见 fetchServerTimezone）
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const server = await fetchServerTimezone()
      if (cancelled) return
      if (server === null) {
        // 拿不到就仍按本地默认跑，但**不声称已确认**
        setTzConfirmed(false)
        return
      }
      setBusinessTimeZone(server)
      setTzid(server)
      setTzConfirmed(true)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const value = useMemo<SessionValue>(
    () => ({
      now,
      tzid,
      tzConfirmed,
      today: businessDateOf(now),
      fixtures: USE_FIXTURES,
      shiftNow: (minutes: number) => {
        setNow((prev) => new Date(prev.getTime() + minutes * 60_000))
      },
    }),
    [now, tzid, tzConfirmed],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext)
  if (value === null) {
    // 忘记包 Provider 时立即报错，而不是给一个编造的默认值 —— 那会让日期算错却看不出来
    throw new Error('useSession 必须在 SessionProvider 内使用')
  }
  return value
}

/** 便于顶层展示「业务时区未经确认」的提示 */
export function timezoneNotice(value: SessionValue): string | null {
  if (value.tzConfirmed) return null
  if (value.tzid !== DEFAULT_TZID) return null
  return USE_FIXTURES
    ? null
    : '未能从服务端确认业务时区，暂按默认时区显示（「今天」的归属可能有偏差）'
}
