import { durationOf } from './duration'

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

// 标题可能只是时间背景。只有名称、期限、限制和单项联系动作能解释整个分句时，
// 才能排除其他联系。不能据此实际停问、停发或改变提交进度。
export function otherContact(text: string, names: string[]): '完整' | '可能' | undefined {
  const [name, extra] = names.filter((n) => n && text.includes(n))
  if (!name || extra || text.includes('〇') || multipleRestrictions(text, name)) return
  const duration = durationOf(text, [name])
  if (!duration || ('leading' in duration && !duration.leading)) return
  const masked = text
    .trim()
    .replace(/[。！!；;]+$/, '')
    .replace(name, '〇')
  const clause = 'token' in duration ? masked.replace(duration.token, '') : masked
  for (const { segment, index } of words.segment(clause)) {
    if (!limit.test(segment)) continue
    const before = clause.slice(0, index)
    const after = clause.slice(index + segment.length)
    if (/^〇[，,]?\s*(?:先|就)?$/.test(before)) {
      const complete =
        name === '晨报'
          ? /^再?发了?$/.test(after)
          : /^再?(?:问(?:我)?(?:进度)?|提醒我?|通知我?)了?$/.test(after)
      // 题名紧邻限制，仍有没读懂的动作。等整句办完，不能仅因没认全动作长期搁置其他提醒。
      return complete ? '完整' : '可能'
    }
    if (before) return
    if (/^再?提醒我(?:提?交)?〇了?$/.test(after)) return '完整'
    if (/^再?问我?〇的/.test(after)) return '可能'
    break
  }
  return undefined
}

// 只用于质疑“没有改口”。一处点名只能解释同一分句的一项限制。
export function unexplainedRestriction(text: string, names: string[], protectedName?: string) {
  for (const clause of restrictionClauses(
    text,
    protectedName ? [protectedName, ...names] : names,
  )) {
    if (!disputedRestriction(clause, [], '照旧', true)) continue
    if (protectedName && clause.includes(protectedName)) return true
    if (!otherContact(clause, names)) return true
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
