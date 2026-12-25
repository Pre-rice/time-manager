import { createBusinessTimeZone } from '@tm/shared'

export function endOfDay({ timeZone }: { timeZone: string }, now: number) {
  const zone = createBusinessTimeZone(timeZone)
  return zone.businessDayRange(zone.businessDate(new Date(now * 60000))).end.getTime() / 60000
}

// 只核对已识别的改口。先扣去名称，再区分没有明说、可核对和无法解释的期限。
export function durationOf(text: string, titles: string[]) {
  let statement = text
  for (const title of titles.filter(Boolean).sort((a, b) => b.length - a.length))
    statement = statement.replaceAll(title, '〇')
  const duration =
    /(?<once>这一?[回次]|本次)|(?<today>今天?(?:早上?|上午|下午|晚上?)|今天|今日)|(?<ongoing>今后|从今以后|以后|往后|每次|长期)|[明后](?:天|早|晚)|这周|本周|这几天/g
  // “这次等论文截止以后再提”只声明了一个期限。
  const markers = [...statement.matchAll(duration)].filter(
    (m) => m[0] !== '以后' || !statement.slice(0, m.index).endsWith('截止'),
  )
  if (!markers.length) return { range: 'implicit' } as const
  if (markers.length !== 1) return
  const marker = markers[0]!
  const token = marker[0]
  const before = statement.slice(0, marker.index).trim()
  const after = statement.slice(marker.index! + token.length).trimStart()
  const leading = /^(?:不过|但是|那|只|就|取消|撤销|移除)?(?:〇[\s·的，,]*)*$/.test(before)
  if (/^(?:起|开始|之后|以前|之前)/.test(after)) return
  if (marker.groups?.once) return { range: 'once', token, leading } as const
  if (marker.groups?.ongoing) return { range: 'ongoing', token, leading } as const
  if (marker.groups?.today) return { range: 'today', token, leading } as const
  return
}

// 不把没有期限的撤回缩短成一天，也不把今天的例外写成永久停止。
export function matchesPause(text: string, titles: string[], today: boolean) {
  // 引用中的改口不能直接改变授权。自动恢复不能从相邻分句借来日期。
  if (/[“”‘’「」"『』？?]/.test(text) || (today && /[，,。！!；;\n].*\S/s.test(text.trim())))
    return false
  const evidence = durationOf(text, titles)
  // 只有恢复权限需要积极证据。无期限撤回允许先说对象和动作，再说“以后”。
  return today
    ? evidence?.range === 'today' && evidence.leading
    : evidence?.range === 'ongoing' || evidence?.range === 'implicit'
}
