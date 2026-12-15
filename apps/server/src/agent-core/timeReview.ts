import { margin, type Context } from './review'
import { remainingWork } from './availability'

// 这份材料只回答排期回顾的问题。不向模型提供账号、唤醒原因或试排选中的任意一种顺序。
export function timeReview({ now, facts, capacity, contacts }: Context, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  const time = (minute: number) => formatter.format(minute * 60_000)
  const { plan, reserved, unverified, unknown, unplaceable } = capacity
  const timing =
    plan.kind === 'feasible'
      ? {
          共同决定时限的工作段: plan.binding,
          这些工作最晚何时要开始第一段: time(plan.latestStart),
          到该时刻仍能任选其一先做: plan.firstOptions,
          扣除本人希望的提前量和送达时间后还能等几分钟:
            plan.latestStart - now - facts.lead - margin,
        }
      : {
          状态: {
            empty: '没有可试排的工作段',
            limited: '计算受限，可行性未知',
            infeasible: '合起来已排不下，需要取舍',
          }[plan.kind],
        }
  return {
    此刻: time(now),
    用户原话: facts.wishes,
    本人要求安静至: facts.quietUntil && facts.quietUntil > now ? time(facts.quietUntil) : undefined,
    本人希望提前几分钟得知: facts.lead,
    送达预留分钟: margin,
    事项: facts.matters
      .filter((m) => !m.done && m.due !== null && m.due > now)
      .map((m) => ({
        id: m.id,
        标题: m.title,
        截止: time(m.due!),
        剩余连续工作段: remainingWork(facts, m),
      })),
    已约跟进: facts.followUps.map((f) => ({ 事项: f.matterId, 时间: time(f.at) })),
    之前已联系: contacts.map((c) => ({ 时间: time(c.at), 内容: c.text })),
    已安排的工作段: reserved,
    进度待核实的工作段: unverified,
    用时未知的事项: unknown,
    单独也排不下的工作段: unplaceable.map((j) => j.id),
    其余已知工作段的时间约束: timing,
  }
}
