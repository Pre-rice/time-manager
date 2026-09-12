import type { CalendarMarker } from '@tm/shared/contracts'
import { businessDateOf } from './time.js'

/**
 * 日历标识（放假 / 调休 / 自定义）的取用与展示口径。
 *
 * 依据 `docs/视图与交互设计.md` §3.5：
 *   - **放假**：整格极浅**暖**底 + 小字「**休**」
 *   - **调休上班**：整格极浅**冷**底 + 小字「**班**」
 *   - **自定义特殊日期**：一个小圆点，**不与官方节假日长得一样**
 *
 * 用**冷暖对撞**而不是红绿 —— 色弱和暗色模式都能读，
 * 且「休/班」在中文语境里最短且无歧义。
 *
 * ⚠️ 「今天」页顶部那行小字与日历格子必须用**同一个口径**（都走 `dayBadge`），
 * 不能日历上写「休」、今天页写「放假」—— 那是旧项目
 * 「同一字段在 4 个地方各解析一遍」的同类问题。
 */

/** 业务日期 → 该日的标识列表。**预设与自定义混在一起**，界面不需要区分它们 */
export function groupMarkersByDate(
  markers: readonly CalendarMarker[],
): Map<string, CalendarMarker[]> {
  const map = new Map<string, CalendarMarker[]>()
  for (const marker of markers) {
    const list = map.get(marker.date)
    if (list === undefined) {
      map.set(marker.date, [marker])
    } else {
      list.push(marker)
    }
  }
  return map
}

/** 某一天的标识里有没有「休」或「班」；有就返回那一个字 */
export function dayBadge(markers: readonly CalendarMarker[] | undefined): '休' | '班' | null {
  if (markers === undefined || markers.length === 0) return null
  if (markers.some((m) => m.kind === 'holiday')) return '休'
  if (markers.some((m) => m.kind === 'adjusted_workday')) return '班'
  return null
}

/** 某一天有没有自定义特殊日期（日历上用一个小圆点表示） */
export function hasCustomMarker(markers: readonly CalendarMarker[] | undefined): boolean {
  return markers?.some((m) => m.kind === 'custom') ?? false
}

/** 标识的可读说明（无障碍标签与详情面板用）。没有标识时返回 `null` */
export function describeMarkers(markers: readonly CalendarMarker[] | undefined): string | null {
  if (markers === undefined || markers.length === 0) return null
  return markers.map((m) => m.label).join('、')
}

/**
 * 某个 UTC 时刻落在哪一天（业务日期）。
 *
 * 把日程归到日历格子里时用它。**不自己拼日期** —— 换算只在 `./time.ts` 一处。
 */
export function dateOfInstant(iso: string): string {
  return businessDateOf(new Date(iso))
}
