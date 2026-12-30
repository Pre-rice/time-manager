// 只用于发现原话与模型判断的冲突。即使找到限制，也不能据此执行撤回或恢复授权。
// 按原文找分句，不让模型截掉引述者、否认或第二次改口。标题中的字不能充当谓语。
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const limit = /^(?:别再?|不要|不用|不必|不许|不再|停止|暂停|取消)$/
const indirect =
  /^〇?(?:我可?(?:并)?(?:没(?:有)?|不是)(?:说|让|要)|[^我〇\s]{1,8}(?:跟我说|告诉我|说|表示)|假如|如果)/

// 保留引号内的逗号。前一句的“室友说”不能覆盖引号外本人随后的决定。
export function* restrictionClauses(text: string, titles: string[]) {
  let start = 0
  for (const m of text.matchAll(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|[，,。！？!?；;\n]/g)) {
    if (m[0].length !== 1) continue
    const clause = text.slice(start, m.index)
    // “短片拍摄，别查了”中的逗号只隔开话题。保留连续原文，不跨越完整陈述。
    if (/[，,]/.test(m[0]) && titles.includes(clause.trim())) continue
    yield clause
    start = m.index! + 1
  }
  yield text.slice(start)
}

// 只用于质疑“没有改口”。一处点名只能解释同一分句的一项限制。
export function unexplainedRestriction(text: string, names: string[], protectedName?: string) {
  for (const clause of restrictionClauses(text, protectedName ? [protectedName] : [])) {
    if (!disputedRestriction(clause, [], '照旧', true)) continue
    if (protectedName && clause.includes(protectedName)) return true
    const named = names.find((name) => name && clause.includes(name))
    if (!named || multipleRestrictions(clause, named)) return true
  }
  return false
}

// 同一处提及的对象或期限不足以分别说明两次限制。先遮住标题，以免把标题当成要求。
export function multipleRestrictions(text: string, title: string) {
  let seen = false
  for (const { segment } of words.segment(text.replaceAll(title, '〇'))) {
    if (!limit.test(segment)) continue
    if (seen) return true
    seen = true
  }
  return false
}

export function disputedRestriction(
  text: string,
  names: string[],
  decision: '变更' | '照旧' | '非本人指令' | '陈述',
  focused = false,
  agreement?: string,
) {
  const titles = names.filter(Boolean).sort((a, b) => b.length - a.length)
  const named = titles.some((t) => text.includes(t))
  if (!named && !focused) return
  for (const quote of restrictionClauses(text, titles)) {
    if (named && !titles.some((t) => quote.includes(t))) continue
    let clause = quote.trim()
    for (const title of titles) clause = clause.replaceAll(title, '〇')
    // 模型明确声称是在转述、否认或假设时，应能在原文中找到相应的上下文。
    if (decision === '非本人指令' && named && !indirect.test(clause)) return quote
    // 点名约定本身时，笼统的陈述标签不足以证明没有改口。不能把单独的事项名也当成约定。
    if (
      decision === '陈述' &&
      named &&
      agreement &&
      clause.includes(agreement) &&
      !indirect.test(clause)
    )
      return quote
    for (const { segment, index } of words.segment(clause)) {
      if (!limit.test(segment)) continue
      const prefix = clause.slice(0, index)
      const embedded = indirect.test(prefix) && !/[”」』]/.test(prefix)
      if (embedded ? decision === '变更' : decision !== '变更') return quote
    }
  }
  return
}
