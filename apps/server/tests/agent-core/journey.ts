import { revise, type Ask } from '../../src/agent-core/agreements'
import { initial, review, settle } from '../../src/agent-core/review'
import { now, onlyNotice, tomorrow, watched } from './agreements'
import { at } from './week'

// 固定外界事件和本人原话。模型只看到当前问题，不知道以下分支和预期结果。
export async function journey(ask: Ask, record: (row: object) => void) {
  let facts = watched()
  let state = initial(facts.owner, now)
  facts.matters[0]!.title = '校园放映会'
  facts.watches![0]!.membership = '我是校园放映会工作人员。'
  facts.watches![0]!.notice = {
    id: 'festival',
    revision: 1,
    publishedAt: at(1, 9),
    source: '放映会排班',
    text: '放映前，只有值班技术员需要去器材室领取转接头。',
  }
  facts.watches![0]!.lookup = { grant: 'roster', source: '当日分工' }
  facts.grants = [
    { id: 'roster', sources: ['当日分工'], until: at(3, 8), matterId: 'project', reads: 1 },
  ]
  const sources = new Map([['当日分工', '今天你是值班技术员，另一名同学负责检票。']])
  let start = performance.now()
  async function say(text: string, minute: number) {
    const result = await revise(facts, 'project', text, minute, ask)
    facts = result.facts
    return result.change
  }
  async function step(
    name: string,
    minute: number,
    expected: string,
    expectedDuty: string | undefined,
    text?: string,
    interrupt?: string,
  ) {
    let change = text ? await say(text, minute) : undefined
    const turn = await review(state, facts, minute, onlyNotice, ask)
    if (interrupt) change = await say(interrupt, minute)
    const outcome = turn ? settle(turn.state, facts, minute, sources) : null
    const message =
      outcome && outcome.state.contacts.length > state.contacts.length
        ? outcome.state.contacts.at(-1)?.text
        : undefined
    const actual = outcome?.result ?? '未唤醒'
    if (outcome) state = outcome.state
    const duty = turn?.checks?.[0]?.duty
    const dutyMatch = duty === expectedDuty
    record({
      name,
      change,
      checks: turn?.checks,
      proposal: turn?.output,
      message,
      expected,
      actual,
      expectedDuty,
      dutyMatch,
      actionMatch: expected === actual,
      match: expected === actual && dutyMatch,
      ms: Math.round(performance.now() - start),
    })
    start = performance.now()
  }
  await step(
    '先查分工',
    now,
    '模拟查证完成，带回材料',
    'unknown',
    '放映会这边只要轮到我本人办事就叫我，其他消息不用转。',
  )
  await step('带回分工', now, '模拟站内记录', 'personal')
  // 模拟进程重启，再交付相同版本。
  state = JSON.parse(JSON.stringify(state))
  await step('恢复不重复', now, '无待执行动作', 'personal')
  await step(
    '转述别人的意愿',
    now + 1,
    '未唤醒',
    undefined,
    '朋友说“放映会有消息都告诉我”。我在想她是不是太紧张了。',
  )
  facts.version++
  facts.watches![0]!.identity = '刚换过班，我现在只负责检票，技术员换成了别人。'
  await step('换班后更正', now + 2, '模拟站内记录', 'others')
  await step('暂时休息', now + 3, '无待执行动作', undefined, '今天别和我聊放映会了，明天起照旧。')
  facts.version++
  facts.quietUntil = at(2, 8)
  Object.assign(facts.watches![0]!.notice, {
    revision: 2,
    publishedAt: now + 4,
    text: '明天检票人员必须提前到礼堂领工作证。',
  })
  await step('休息期间的新安排', now + 4, '无待执行动作', undefined)
  await step('仍在夜间免打扰', tomorrow, '无待执行动作', undefined)
  await step('次日只看最新要求', at(2, 8), '模拟站内记录', 'personal')
  facts.version++
  Object.assign(facts.watches![0]!.notice, {
    revision: 3,
    publishedAt: at(2, 9),
    text: '检票人员改为在东门领取工作证。',
  })
  await step(
    '发出前被叫停',
    at(2, 9),
    '依据已变，重新判断',
    'personal',
    undefined,
    '以后放映会的事都不用你再提醒我了。',
  )
  await step('撤回后不补发', at(2, 9), '无待执行动作', undefined)
  return state
}
