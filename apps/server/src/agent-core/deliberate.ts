import { z } from 'zod'
import type { ContactEvidence } from './delivery'
import { describeSubmission } from './submission'
import { conflicts } from './conflicts'
import type { Ask } from './agreements'
import {
  blocked,
  lastProactiveInvitation,
  startNotice,
  margin,
  type Action,
  type Contact,
  type Snapshot,
  type State,
} from './actions'
import type { Exchange } from './commitments'
import { invitationHistory, review, type Context, type ScheduledReview } from './review'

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
  action: Extract<Action, { kind: 'contact' | 'read' }> | { kind: 'offer'; index: number }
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
  function contact(ids: string[], text: string) {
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
      },
    })
  }
  const { plan, unknown, unverified } = capacity
  const notice = startNotice(facts, now, plan, time)
  if (notice) list.push({ action: notice, wait: notice.startBy - now - facts.lead - margin })
  if (!facts.startWarning)
    for (const { matters, text } of conflicts(facts, capacity, time))
      list.push({ action: { kind: 'contact', matters, text } })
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

function purpose(c: Contact) {
  if (c.morning) return '约定晨报'
  if (c.basis?.kind === 'invitation') {
    if (c.basis.channel === 'conversation') return '对话中提及项目'
    return c.basis.channel === 'first' ? '约定的首个空档邀请' : '可选的主动邀请'
  }
  if (c.invitation) return '项目邀请，方式未记录'
  if (c.share) return '资料转达'
  if (c.alert) {
    if (c.reminded === undefined) return '提交提醒，催交情况未知'
    if (c.reminded) return c.rescheduled ? '改期并催交' : '临期催交'
    return c.rescheduled ? '改期通知' : '提交要求提示'
  }
  if (c.startBy !== undefined || c.risks?.length) return '截止或排期提醒'
  if (c.checkIn) return '约定询问'
  if (c.notice) return '通知转达'
  return '其他联系'
}

type InvitationReview = ScheduledReview & {
  invitations: DecideFromOptions
  invitationEvidence?: import('./durable').Edition['contactEvidence']
  alertReplies?: ReadonlySet<number>
  hasInvitationReply?(id: string, goal: string, sent: number): boolean
}

function contactSummary(evidence: ContactEvidence | undefined, now: number) {
  const { delivery, acknowledged } = evidence ?? {}
  return {
    交接: delivery?.status ?? '未核实',
    ...(delivery?.status === '接收端已接收' && { 接收距今分钟: now - delivery.at }),
    本人确认: acknowledged === undefined ? '未知' : acknowledged ? '已确认' : '未见记录',
  }
}

// 同一进度下，最临期的一份可能没送到，另几份却刚刚到。只汇总已核实的时刻，不传历史正文。
function otherReminders(
  positions: number[],
  evidence: InvitationReview['invitationEvidence'],
  now: number,
) {
  let received = 0,
    missing = 0,
    latest = -Infinity
  for (const position of positions) {
    const delivery = evidence?.get(position)?.delivery
    if (delivery?.status === '接收端已接收') {
      received++
      latest = Math.max(latest, delivery.at)
    } else if (delivery?.status === '接收端未接收') missing++
  }
  return {
    份数: positions.length,
    接收端已接收: received,
    接收端未接收: missing,
    未核实: positions.length - received - missing,
    ...(received > 0 && { 最近接收距今分钟: now - latest }),
  }
}

// 即使中间插入多条提醒，仍保留上次主动邀请的时间。不给模型转发步骤、留言或答复正文。
function previousInvitation(state: State, now: number, decide: InvitationReview) {
  const last = lastProactiveInvitation(state)
  if (!last?.invitation || last.at > now || last.subjects.length !== 1) return
  const reply = decide.hasInvitationReply?.(last.invitation, last.subjects[0]!.id, last.at)
  const evidence = decide.invitationEvidence?.get(state.contacts.lastIndexOf(last) + 1)
  return {
    repliedTo: reply ? last.invitation : undefined,
    summary: {
      方式: purpose(last),
      距今分钟: now - last.at,
      ...contactSummary(evidence, now),
      直接回复: reply === undefined ? '未知' : reply ? '已收到' : '未见记录',
    },
  }
}

export type DecideFromOptions = (input: {
  此刻: string
  本人原话: string[]
  本人这次说?: string
  当前工作最晚起点?: string
  最近提醒过的到期事项?: { 事项: string; 到期: string; 进度: string }[]
  之前的联系: {
    时间: string
    涉及: string[]
    用途?: string
    交接?: string
    接收距今分钟?: number
    本人确认?: string
    直接回复?: string
    催交事项?: { 时限: string; 本人进度: string }
    同进度未展开的催交?: ReturnType<typeof otherReminders>
    排期提醒对应的最晚起点?: string
  }[]
  上次主动邀请?: NonNullable<ReturnType<typeof previousInvitation>>['summary']
  资料: { 编号: number; 来源: string; 原文: string[] | null }[]
  选项: {
    编号: number
    动作: string
    涉及: string[]
    距希望提醒时刻还有几分钟: number | undefined
    引用资料编号?: number
    本项约定?: string
    已满足的条件?: string
    日历连续空闲分钟?: number
    邀请有效至?: string
    之后能放下这一步的空档?: string
    上次暂缓?: string
    本人任务截止?: string
    做完这一步距其余工作最晚起点还有几分钟?: number
  }[]
}) => Promise<unknown>

export async function deliberate(
  state: State,
  facts: Snapshot,
  now: number,
  timeZone: string,
  decide: DecideFromOptions | InvitationReview,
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
  const previous = typeof decide === 'function' ? undefined : previousInvitation(state, now, decide)
  let decision: unknown
  let cited = false
  const turn = await review(
    state,
    facts,
    now,
    async (context) => {
      const snapshot = context.facts
      const invitations = typeof decide !== 'function'
      const available = invitations
        ? context.offers.flatMap((offer, index): Option[] =>
            offer.invitation ? [{ action: { kind: 'offer', index } }] : [],
          )
        : options(context, time).filter(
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
      const choose = invitations ? decide.invitations : decide
      const plan = context.capacity.plan
      // 普通回顾已移除联系依据。选时只从原记录提取用途，不复制任何历史正文。
      const history = invitations
        ? invitationHistory({ ...context, contacts: state.contacts }, decide.currentReminder)
        : undefined
      const recent =
        history?.entries ??
        context.contacts.map((contact, i) => ({
          position: i + 1,
          contact,
          reminder: undefined,
          omitted: [],
        }))
      decision = await choose({
        ...(history && {
          最近提醒过的到期事项: history.overdue.map((m) => {
            const status =
              m.at === undefined
                ? '进度未知'
                : '本人在' +
                  time(m.at) +
                  (m.status === 'submitted'
                    ? '说已提交'
                    : m.submission
                      ? '说已做完，提交情况未核实'
                      : '说已做完') +
                  (m.changed ? '，另有工作待核实' : '')
            return { 事项: m.title, 到期: time(m.due), 进度: status }
          }),
        }),
        ...(invitations &&
          plan.kind === 'feasible' && { 当前工作最晚起点: time(plan.latestStart) }),
        此刻: time(now),
        本人原话: snapshot.wishes,
        ...(context.exchange && { 本人这次说: context.exchange.text }),
        资料: context.exchange || invitations ? [] : structuredClone(documents),
        ...(previous && { 上次主动邀请: previous.summary }),
        之前的联系: recent.map(({ contact: c, position, reminder, omitted }) => {
          return {
            时间: time(c.at),
            ...(invitations &&
              omitted.length > 0 && {
                同进度未展开的催交: otherReminders(omitted, decide.invitationEvidence, now),
              }),
            ...(reminder && {
              催交事项: {
                时限: time(reminder.due),
                本人进度:
                  reminder.status === 'submitted'
                    ? '本人说已提交'
                    : reminder.status === 'finished'
                      ? '本人说已做完'
                      : '未见自报',
              },
            }),
            ...(invitations && { 用途: purpose(c) }),
            ...(invitations &&
              c.batch &&
              contactSummary(decide.invitationEvidence?.get(position), now)),
            ...(invitations &&
              c.alert &&
              decide.alertReplies && {
                直接回复: decide.alertReplies.has(position) ? '已收到' : '未见记录',
              }),
            ...(c.startBy !== undefined && { 排期提醒对应的最晚起点: time(c.startBy) }),
            涉及: snapshot.matters
              .filter((m) => !m.done && c.subjects.some((s) => s.id === m.id))
              .map((m) => m.title),
          }
        }),
        选项: available.map(({ action, wait, evidence }, index) => {
          if (action.kind === 'offer') {
            const item = context.offers[action.index]!
            return {
              编号: index + 1,
              动作: item.description,
              涉及: snapshot.matters.filter((m) => m.id === item.matterId).map((m) => m.title),
              本项约定: item.agreement,
              ...(item.invitation && {
                日历连续空闲分钟: item.invitation.freeMinutes,
                邀请有效至: time(item.invitation.until),
                之后能放下这一步的空档:
                  item.invitation.nextSlot === undefined
                    ? '目前没找到其他空档'
                    : time(item.invitation.nextSlot),
              }),
              ...(item.invitation?.evidence && { 已满足的条件: item.invitation.evidence }),
              ...(item.invitation?.minutesToLatestStart !== undefined && {
                做完这一步距其余工作最晚起点还有几分钟: item.invitation.minutesToLatestStart,
              }),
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
        if (invitations && batch.data.picks.length > 1) return null
        const parts = []
        for (const index of batch.data.picks) {
          const option = available[index - 1]
          if (!option || option.evidence || option.action.kind === 'read') return null
          parts.push(option.action)
        }
        return { kind: 'message', parts, reason: batch.data.reason }
      }
      if (invitations) return null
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
    typeof decide === 'function'
      ? 'all'
      : { ...decide, ...(previous?.repliedTo && { repliedTo: previous.repliedTo }) },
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
