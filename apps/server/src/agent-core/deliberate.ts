import { z } from 'zod'
import { describeSubmission } from './submission'
import type { Ask } from './agreements'
import { blocked, losesStart, margin, type Action, type Snapshot, type State } from './actions'
import type { Exchange } from './commitments'
import { review, type Context } from './review'

// 模型选择本次回顾内的行动。时间、对象、出处和真实读取范围不接受模型回填。
const choice = z.strictObject({
  pick: z.number().int().nonnegative(),
  reason: z.string().trim().min(1),
  paragraph: z.number().int().positive().optional(),
})
const ordered = z.strictObject({
  picks: z.array(z.number().int().positive()),
  reason: z.string().trim().min(1),
})
const verdict = z.strictObject({
  applicable: z.boolean(),
  wanted: z.boolean(),
  reason: z.string().trim().min(1),
})

export type CheckCitation = (input: {
  此刻: string
  本人原话: string[]
  拟发消息: string
  同一事项的资料: { 来源: string; 原文: string | null }[]
}) => Promise<unknown>
type Option = {
  action:
    Exclude<Action, { kind: 'notice' | 'invite' | 'checkIn' }> | { kind: 'offer'; index: number }
  wait?: number | undefined
  evidence?: number
}

function options(
  { facts, now, capacity, readings, offers, watched, exchange }: Context,
  time: (minute: number) => string,
) {
  const list: Option[] = []
  if (exchange) return offers.map((_, index): Option => ({ action: { kind: 'offer', index } }))
  const active = facts.matters.filter((m) => !m.done && (m.due === null || m.due > now))
  const blocks = active.flatMap((m) => m.remaining?.map((b) => ({ ...b, matter: m })) ?? [])
  function contact(ids: string[], text: string, wait?: number) {
    if (ids.some((id) => watched.includes(id))) return
    const evidence = active
      .filter((m) => ids.includes(m.id))
      .map((m) => describeSubmission(m, time))
      .filter(Boolean)
    const message = [text, ...evidence].join('\n')
    list.push({
      action: {
        kind: 'contact',
        matters: [...new Set(ids)],
        text: message,
        ...(wait !== undefined && { startBy: now + wait + facts.lead + margin }),
      },
      wait,
    })
  }
  const { plan, unplaceable, unknown, unverified } = capacity
  if (plan.kind === 'feasible') {
    const involved = blocks.filter((b) => plan.binding.includes(b.id))
    const first = blocks.filter((b) => plan.firstOptions.includes(b.id))
    const titles = [...new Set(involved.map((b) => b.matter.title))].join('、')
    const names = [...new Set(first.map((b) => b.matter.title + '（' + b.minutes + ' 分钟）'))]
    const when = time(plan.latestStart)
    const earlier = involved.flatMap(({ matter }) => {
      const f = facts.followUps.find((f) => f.matterId === matter.id && f.at > now)
      return f &&
        ((matter.due !== null && matter.due <= f.at) || losesStart(matter, facts, now, plan))
        ? [f.at]
        : []
    })
    const moved = earlier.length
      ? `原本约好 ${time(Math.min(...earlier))} 再聊，但按目前的空档等到那时就来不及了。`
      : ''
    const detail =
      names.length > 1
        ? `到时先做${names.join('或')}都行。你想先做哪个？`
        : `到时可以先做${names[0]}。要一起看看怎么安排吗？`
    contact(
      involved.map((b) => b.matter.id),
      moved +
        `按你估计的用时和目前的空档，想按时做完${titles}，最晚得在 ${when} 开始第一段。${detail}`,
      plan.latestStart - now - facts.lead - margin,
    )
  }
  if (plan.kind === 'infeasible') {
    const group = blocks.filter((b) => plan.conflict.includes(b.id))
    const needs = group.map((b) => b.matter.title + '（' + b.minutes + ' 分钟）').join('、')
    contact(
      group.map((b) => b.matter.id),
      needs + '各自都有时间做，但按现在的空档没法全排下。要一起看看哪一项能调整吗？',
    )
  }
  for (const m of active) {
    const later = facts.followUps.find((f) => f.matterId === m.id)
    if (later && m.due !== null && m.due <= later.at)
      contact(
        [m.id],
        m.submission
          ? `原本约好 ${time(later.at)} 再聊${m.title}，按提交记录等到那时已经来不及了。要提前看看吗？`
          : `原本约好 ${time(later.at)} 再聊${m.title}，但现在的截止时间是 ${time(m.due)}。要提前看看吗？`,
      )
    else if (later && later.at <= now)
      contact([m.id], '上次说好再聊聊' + m.title + '。现在进展怎么样？')
    if (unplaceable.some((b) => b.matterId === m.id))
      contact([m.id], m.title + '在截止前找不到足够长的连续空档。要看看能否调整安排吗？')
    if (unknown.includes(m.id) || m.remaining?.some((b) => unverified.includes(b.id)))
      contact([m.id], m.title + '现在大概还需要多久？我可以帮你看看时间够不够。')
    for (const grant of facts.grants.filter((g) => g.matterId === m.id)) {
      for (const source of grant.sources)
        list.push({ action: { kind: 'read', grant: grant.id, source } })
    }
    if (watched.includes(m.id)) continue
    readings.forEach((r, i) => {
      if (r.matterId !== m.id || !r.material) return
      list.push({
        action: {
          kind: 'contact',
          matters: [m.id],
          text: `关于「${m.title}」，${r.source}里有这条说明`,
        },
        evidence: i + 1,
      })
    })
  }
  offers.forEach((_, index) => list.push({ action: { kind: 'offer', index } }))
  return list
}

export type DecideFromOptions = (input: {
  此刻: string
  本人原话: string[]
  本人这次说?: string
  之前的联系: { 时间: string; 涉及: string[] }[]
  资料: { 编号: number; 来源: string; 原文: string[] | null }[]
  选项: {
    编号: number
    动作: string
    涉及: string[]
    距希望提醒时刻还有几分钟: number | undefined
    引用资料编号?: number
    本项约定?: string
    上次暂缓?: string
    本人任务截止?: string
  }[]
}) => Promise<unknown>

export async function deliberate(
  state: State,
  facts: Snapshot,
  now: number,
  timeZone: string,
  decide: DecideFromOptions,
  checkCitation?: CheckCitation,
  ask?: Ask,
  exchange?: Exchange,
) {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    month: 'long',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
  const time = (minute: number) => formatter.format(minute * 60000)
  let decision: unknown
  let cited = false
  const turn = await review(
    state,
    facts,
    now,
    async (context) => {
      const snapshot = context.facts
      const available = options(context, time).filter(
        ({ action }) => action.kind === 'offer' || !blocked(state, snapshot, action, now),
      )
      if (!available.length)
        return exchange
          ? { kind: 'message', parts: [], reason: '无待接续内容' }
          : { kind: 'quiet', reason: '当前没有可执行的提议' }
      // 只传当前仍可用的原文。旧联系不回填引用内容，避免撤权后从历史重新带入。
      const documents = context.readings.map((r, i) => ({
        编号: i + 1,
        来源: r.source,
        原文: r.material?.split(/\r?\n/).filter((line) => line.trim()) ?? null,
      }))
      decision = await decide({
        此刻: time(now),
        本人原话: snapshot.wishes,
        ...(context.exchange && { 本人这次说: context.exchange.text }),
        资料: context.exchange ? [] : structuredClone(documents),
        之前的联系: context.contacts.map((c) => ({
          时间: time(c.at),
          涉及: snapshot.matters
            .filter((m) => !m.done && c.subjects.some((s) => s.id === m.id))
            .map((m) => m.title),
        })),
        选项: available.map(({ action, wait, evidence }, index) => {
          if (action.kind === 'offer') {
            const item = context.offers[action.index]!
            return {
              编号: index + 1,
              动作: item.description,
              涉及: snapshot.matters.filter((m) => m.id === item.matterId).map((m) => m.title),
              本项约定: item.agreement,
              ...(item.wait && { 上次暂缓: time(item.wait.last) }),
              距希望提醒时刻还有几分钟: undefined,
              ...(item.by !== undefined && { 本人任务截止: time(item.by) }),
            }
          }
          const grant = action.kind === 'read' && snapshot.grants.find((g) => g.id === action.grant)
          const ids = action.kind === 'contact' ? action.matters : grant ? [grant.matterId] : []
          return {
            编号: index + 1,
            动作:
              action.kind === 'contact'
                ? '联系本人，内容为「' + action.text + '」'
                : '查阅公开资料 ' + action.source,
            涉及: snapshot.matters.filter((m) => ids.includes(m.id)).map((m) => m.title),
            距希望提醒时刻还有几分钟: wait,
            ...(evidence && { 引用资料编号: evidence }),
          }
        }),
      })
      const batch = ordered.safeParse(decision)
      if (batch.success) {
        const parts = []
        for (const index of batch.data.picks) {
          const option = available[index - 1]
          if (!option || option.evidence || option.action.kind === 'read') return null
          parts.push(option.action)
        }
        return { kind: 'message', parts, reason: batch.data.reason }
      }
      const parsed = choice.safeParse(decision)
      if (!parsed.success) return null
      const { pick, reason, paragraph } = parsed.data
      const selected = available[pick - 1]
      if (!selected?.evidence) {
        if (paragraph !== undefined) return null
        return pick === 0 ? { kind: 'quiet', reason } : selected?.action
      }
      if (!paragraph || selected.action.kind !== 'contact') return null
      const quote = documents[selected.evidence - 1]?.原文?.[paragraph - 1]
      if (!quote) return null
      cited = true
      return {
        ...selected.action,
        text: selected.action.text + '「' + quote + '」\n要一起看看怎么准备吗？',
      }
    },
    ask,
    exchange,
  )
  if (!turn) return null
  const { context, state: updated } = turn
  const action = updated.pending?.action
  // 复核只可否决已获准的引用，不接收原先的选择理由，也不能改写或追加动作。
  let assessment: unknown
  if (checkCitation && cited && action?.kind === 'contact') {
    assessment = await checkCitation({
      此刻: time(now),
      本人原话: [...context.facts.wishes],
      拟发消息: action.text,
      同一事项的资料: context.readings
        .filter((r) => action.matters.includes(r.matterId))
        .map((r) => ({ 来源: r.source, 原文: r.material })),
    })
    const result = verdict.safeParse(assessment)
    if (!result.success || !result.data.applicable || !result.data.wanted) {
      return {
        ...turn,
        decision,
        assessment,
        state: { ...updated, pending: null },
        result: result.success ? '引用未通过复核' : '复核结果无效',
      }
    }
  }
  return { ...turn, decision, assessment }
}
