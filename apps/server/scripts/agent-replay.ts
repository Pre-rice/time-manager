import { at, examples, replay } from '../tests/agent-core/week'

const date = new Intl.DateTimeFormat('zh-CN', {
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Asia/Shanghai',
})
const time = (minute: number) => date.format(minute * 60000)
console.log('隔离回放 · 固定决策替身 · 无模型、网络和真实通知')
for (const [name, facts] of Object.entries(examples())) {
  const { state, trace } = await replay(facts, at(5, 9))
  console.log(`\n${name}，模拟站内记录 ${state.contacts.length} 条`)
  for (const { context, result, output, outcome } of trace) {
    const { plan, unknown, unverified, unplaceable } = context.capacity
    const detail =
      plan.kind === 'feasible'
        ? '最晚开始 ' + time(plan.latestStart)
        : { empty: '无待试排工作段', infeasible: '现有时段不足', limited: '超出试排上限' }[
            plan.kind
          ]
    console.log(
      time(context.now),
      context.reason,
      detail,
      unplaceable.length ? '另有单独排不下的工作段' : '',
      unknown.length || unverified.length ? '有未知项' : '',
      result === '等待执行' ? outcome : result,
      JSON.stringify(output),
    )
  }
}
