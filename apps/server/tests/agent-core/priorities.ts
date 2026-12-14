import { watched } from './agreements'
import { at, week } from './week'

export const evening = at(1, 18, 25)

export function mixed(urgent = false) {
  const facts = week()
  const group = watched()
  const watch = group.watches![0]!
  watch.rule = { mode: 'updates', original: '小组有新消息就告诉我，不用我办的可以稍后说。' }
  watch.notice.requiredGroups = ['leader']
  watch.roster = {
    source: watch.notice.source,
    groups: ['member'],
    complete: true,
    until: at(2, 0),
  }
  facts.watches = [watch]
  facts.matters.push(...group.matters)
  if (urgent) {
    const check = structuredClone(watch)
    check.matterId = 'check'
    check.rule = { mode: 'personal', original: '出行确认轮到我就立刻叫我，优先处理。' }
    check.notice = {
      ...check.notice,
      id: 'confirm',
      requiredGroups: ['member'],
      text: '参加者请在今天 18:30 前确认是否乘车，过时名额释放。',
    }
    facts.matters.push({
      id: 'check',
      title: '出行确认',
      due: at(1, 18, 30),
      done: false,
      remaining: null,
    })
    facts.watches.push(check)
  }
  return facts
}
