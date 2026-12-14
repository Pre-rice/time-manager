import { createBusinessTimeZone } from '@tm/shared'
import { z } from 'zod'
import { assigned, type Ask } from './agreements'
import { check, type Snapshot, type State } from './actions'
import { outstanding, type Exchange } from './commitments'

const change = z.strictObject({
  change: z.enum(['today', 'stop', 'unchanged', 'unclear']),
  targets: z.array(z.number().int().positive()),
})
const instruction = `判断本人当前这句话是否明确要求收回清单中的某次提醒。只返回 JSON {"change":"类别","targets":[对应编号]}。today 今天剩余时间不要再提，stop 取消这一次委托。unchanged 没有这种修改，包括单纯引用或转述。unclear 范围、时长含糊，或者需要多种不同修改。后两项编号留空。判断对象要有明确指向，不把不相关的事也停掉。`

// 只接受本人对可推迟内容的收窄要求。不会由此改变长期规则、关掉紧急提醒或增加权限。
export async function feedback(
  state: State,
  current: Snapshot,
  now: number,
  exchange: Exchange,
  ask: Ask,
) {
  check(state, current, now)
  if (exchange.owner !== state.owner || !exchange.text.trim() || !exchange.id.trim())
    throw new Error('无效的本人对话')
  const facts = structuredClone(current)
  const { text } = exchange
  const candidates = outstanding(state, facts, now).flatMap((o) => {
    const watch = facts.watches?.find((w) => w.matterId === o.matterId)
    const duty = watch && assigned(watch, now)
    if (
      watch &&
      (watch.rule.relay || watch.clarification || (duty !== 'others' && duty !== 'none'))
    )
      return []
    const timeZone =
      watch?.timeZone ?? facts.invitations!.find((i) => i.matterId === o.matterId)!.timeZone
    const title = facts.matters.find((m) => m.id === o.matterId)!.title
    return [{ ...o, timeZone, title }]
  })
  if (!candidates.length) return { facts, change: 'unchanged' }
  const result = change.safeParse(
    await ask(
      instruction,
      JSON.stringify({
        待接续: candidates.map((o, index) => ({
          编号: index + 1,
          事项: o.title,
          交代: o.original,
        })),
        本人这次说: text,
      }),
    ),
  )
  if (facts.version !== current.version || facts.owner !== current.owner)
    throw new Error('理解期间事实发生变化，请重新判断')
  if (!result.success) return { facts, change: 'invalid' }
  const { change: kind, targets } = result.data
  if (kind === 'unchanged' || kind === 'unclear')
    return { facts, change: targets.length ? 'invalid' : kind }
  if (
    !targets.length ||
    new Set(targets).size !== targets.length ||
    targets.some((id) => id > candidates.length)
  )
    return { facts, change: 'invalid' }
  const limits = targets.map((id) => {
    const { key, timeZone } = candidates[id - 1]!
    const zone = createBusinessTimeZone(timeZone)
    const end = zone.businessDayRange(zone.businessDate(new Date(now * 60000))).end
    return { key, original: text, until: kind === 'stop' ? null : end.getTime() / 60000 }
  })
  facts.limits = [
    ...(facts.limits ?? []).filter((l) => !limits.some((n) => n.key === l.key)),
    ...limits,
  ]
  facts.version++
  return { facts, change: kind }
}
