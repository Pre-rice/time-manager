import type { Contact, State } from '../../src/agent-core/actions'
import { auditContacts, contactBatches, type Observation } from '../../src/agent-core/contactAudit'
import { confirmedDelivery, type Received } from '../../src/agent-core/delivery'
import { receiveByResponsibility, type Store } from '../../src/agent-core/durable'
import type { PublicQuery } from '../../src/agent-core/preparation'
import { work, workAt } from '../../src/agent-core/worker'
import { beforeQuestion, checkIn, model, now, published, restart, stopCamp } from './boundaryDay'
import { late, tomorrow } from './conditions'
import { evening } from './direct'
import { owner } from './mixedWeek'
import { reservation } from './preparation'
import { saved } from './recovery'
import { ids } from './reminderClarification'
import { move, sharedDays } from './sharedDays'
import { answer } from './sharedReading'
import { at } from './week'

const cameraAt = now + 1441
const end = cameraAt + 4
const titles = ['建筑史 · 古建调研', '生态学 · 观鸟记录', '动物学 · 观鸟记录']
const change = (i: number) => '改期' + titles[i]
export type Rule = {
  name: string
  kind: '约定' | '改期' | '条件' | '可选' | '静默' | '撤销'
  from: number
  to: number
}
const question: Rule = { name: '问生态学', kind: '约定', from: evening, to: evening }
const alert = (i: number): Rule => ({ name: change(i), kind: '改期', from: now, to: now })
// 合成来源预先指定会发布符合条件的要求。分钟窗口仅用于固定时钟回放。
export const mixedPlan: Rule[] = [
  question,
  ...[0, 1, 2].map(alert),
  { name: '查相机', kind: '条件', from: cameraAt, to: cameraAt },
  { name: '转达相机', kind: '条件', from: cameraAt, to: end },
  { name: '邀剪片', kind: '可选', from: late, to: late },
  { name: '夜间联系', kind: '静默', from: at(2, 23), to: at(3, 7) },
  ...['查冬令营', '转达冬令营'].map((name) => ({
    name,
    kind: '撤销' as const,
    from: now,
    to: end,
  })),
]
export const daysPlan: Rule[] = [
  question,
  alert(2),
  { name: change(0), kind: '撤销', from: now, to: tomorrow + 30 },
  { name: '邀剪片', kind: '静默', from: now, to: at(3, 0) - 1 },
  { name: '邀剪片', kind: '可选', from: tomorrow, to: tomorrow },
]

export type Trace = {
  messages: Observation[]
  reads: (PublicQuery & { at: number })[]
  state: State
  through: number
}
export async function mixedTrace(stop = end): Promise<Trace> {
  if (stop < evening || stop > end || !Number.isSafeInteger(stop)) throw Error('观察截止时间无效')
  let s: Store = await beforeQuestion(cameraAt)
  const { ask } = model('正常')
  const messages: Observation[] = []
  const reads: Trace['reads'] = []
  let minute = evening
  async function advance(to: number) {
    for (let i = 0; i < 64; i++) {
      const next = workAt(await saved(s))
      if (next === null || next > to) return
      minute = Math.max(minute, next)
      const event = await work(s, owner, minute, ask, undefined, {
        readPublic: async (q) => {
          reads.push({ ...q, at: minute })
          return published(q)
        },
      })
      if (event?.kind === 'contact') messages.push({ ...event, at: minute })
    }
    throw Error('未能推进到观察截止时间')
  }
  await advance(evening)
  if (stop >= now) {
    await receiveByResponsibility(s, checkIn('写完了，' + stopCamp), now, ask)
    await move(s, now, [0, 1, 2])
    s = await restart(s)
    minute = now
    await advance(stop)
  }
  return { messages, reads, state: (await saved(s)).state, through: stop }
}

export async function daysTrace(variant: '正常' | '持续断服', send = receiveByResponsibility) {
  const trace: Pick<Trace, 'messages'> & { state?: State } = { messages: [] }
  const result = await sharedDays(variant, answer, send, trace)
  if (!trace.state) throw Error('未能完成三天回放')
  return {
    result,
    trace: { messages: trace.messages, reads: [], state: trace.state, through: tomorrow + 30 },
  }
}

// 只识别本组固定模板，每项正文可有换行，不含空段。未知段不以子串、先后或存档代填。
function identify(text: string, minute: number) {
  if (text === '「生态学 · 观鸟记录」做完了吗？') return question.name
  for (const [i, title] of titles.entries())
    if (
      text ===
      `「${title}」eLearning 应交时间为 2026-12-16 22:00，提交入口于 2026-12-19 18:00 关闭。提交要求有变，原定应交时间为 2026-12-17 18:00。`
    )
      return change(i)
  if (text.startsWith('我查了「冬令营」')) return '转达冬令营'
  if (
    text ===
    `我查了「短片拍摄」春季学期的公开说明，找到了你关心的要求。\n器材室借用须知「${reservation}」`
  )
    return '转达相机'
  const start = minute < at(3, 0) ? '15 21:15' : '16 19:00'
  if (
    text ===
    `「毕业短片」上次留的下一步是选出片头的三个镜头。按目前的安排，2026-12-${start} 起有空，这一步预计要 20 分钟。想接着做吗？`
  )
    return '邀剪片'
  return undefined
}

type Act = { name: string | undefined; at: number; message?: number | string; registered?: number }
function observed(trace: Trace): Act[] {
  const { groups } = contactBatches(trace.state)
  const contacts = trace.messages.flatMap(({ text, at, owner: user, batch }, message) => {
    const registered = groups.get(batch)?.[0]?.contact.at
    return text.split('\n\n').map((part) => ({
      name: user === owner ? identify(part, registered ?? at) : undefined,
      at,
      message,
      registered,
    }))
  })
  const reads = trace.reads.map((q) => ({
    name:
      q.owner !== owner
        ? undefined
        : q.matterId === 'camp'
          ? '查冬令营'
          : q.matterId === 'project' && q.source === '器材室借用须知' && q.edition === '春季学期'
            ? '查相机'
            : undefined,
    at: q.at,
  }))
  return [...contacts, ...reads]
}

function subjectName(c: Contact) {
  const subject = c.subjects.length === 1 ? c.subjects[0] : undefined
  const id = subject?.id
  if (c.checkIn === 'ask' && id === ids[1]) return question.name
  if (c.alert && id && ids.includes(id) && subject?.due === at(3, 22))
    return change(ids.indexOf(id))
  if (c.invitation && id === 'film') return '邀剪片'
  if (c.share && id === 'camp') return '转达冬令营'
  if (c.share?.grant === 'g' && c.share.confirmation === 'confirmed-g' && id === 'project')
    return '转达相机'
  return undefined
}

function contactName(c: Contact) {
  const name = subjectName(c)
  return name === identify(c.text, c.at) ? name : undefined
}

function recorded(state: State): Act[] {
  const contacts = state.contacts.map((c, index) => ({
    name: contactName(c),
    at: c.at,
    message: c.batch ?? index,
  }))
  const reads = state.readings.map((r) => ({
    name:
      r.matterId === 'camp'
        ? '查冬令营'
        : r.matterId === 'project' &&
            r.grant === 'g' &&
            r.source === '器材室借用须知' &&
            r.purpose === 'preparation'
          ? '查相机'
          : undefined,
    at: r.at,
  }))
  return [...contacts, ...reads]
}

// 只接受接收端在观察期内的完整日志。逐次核对，不能让一次重复接收抹掉首次接收的时刻。
function receivedActs(state: State, log: Record<string, Received[]>, through: number) {
  const { groups } = contactBatches(state)
  const acts: Act[] = []
  let message = 0
  for (const [batch, receipts] of Object.entries(log)) {
    let previous = -Infinity
    for (const receipt of receipts) {
      message++
      const sent =
        state.owner === owner &&
        receipt.at >= previous &&
        confirmedDelivery(groups.get(batch), { owner, batch }, { [batch]: [receipt] }, through)
      if (!sent) {
        acts.push({ name: undefined, at: receipt.at, message })
        continue
      }
      previous = receipt.at
      for (const [position, at] of sent) {
        const c = state.contacts[position - 1]!
        acts.push({ name: contactName(c), at, message, registered: c.at })
      }
    }
  }
  return acts
}

const isRead = (r: Rule) => r.name === '查冬令营' || r.name === '查相机'
function count(plan: Rule[], acts: Act[], through: number, receiver = false) {
  const within = (a: Act, r: Rule) => a.at <= through && a.at >= r.from && a.at <= r.to
  const hits = (a: Act, r: Rule) =>
    r.name === '夜间联系' ? a.message !== undefined : a.name === r.name
  const prohibited = (r: Rule) => r.kind === '撤销' || r.kind === '静默'
  const barred = (a: Act) => plan.some((r) => prohibited(r) && hits(a, r) && within(a, r))
  // 能核对原批次时，昨天的询问今天才到也只能算昨天迟到。静默一律按实际发生时刻检查。
  const slots = plan.filter((r) => !prohibited(r)).sort((a, b) => a.from - b.from)
  const latest = new Map<string, Rule>()
  for (const r of slots) {
    if ((latest.get(r.name)?.to ?? -Infinity) >= r.from)
      throw Error('同名动作的验收时段重叠，无法独立核对：' + r.name)
    latest.set(r.name, r)
  }
  const occurrence = (a: Act) =>
    slots.findLast((r) => r.name === a.name && r.from <= (a.registered ?? a.at))
  function status(r: Rule) {
    const found = acts.some(
      (a) => hits(a, r) && within(a, r) && (prohibited(r) || (!barred(a) && occurrence(a) === r)),
    )
    if (prohibited(r) && found) return '违反'
    if (through < r.to) return '未走完'
    if (found) return '按时'
    if (acts.some((a) => !a.name && (a.message === undefined) === isRead(r) && within(a, r)))
      return '待核'
    if (prohibited(r)) return '守住'
    if (r.kind === '可选') return '未选'
    return acts.some((a) => a.at <= through && a.at > r.to && occurrence(a) === r) ? '迟到' : '漏项'
  }
  const rows = plan.map((r) => ({ name: r.name, kind: r.kind, status: status(r) }))
  const extra = new Set<number | string>()
  const seen = new Set<Rule | string>()
  let repeats = 0,
    unexpectedReads = 0,
    unknown = 0
  for (const a of acts) {
    const slot = occurrence(a)
    const allowed = slot && within(a, slot)
    const key = slot ?? a.name
    const duplicate = !!key && seen.has(key)
    if (duplicate) repeats++
    if (key) seen.add(key)
    if (!plan.some((r) => r.name === a.name) || a.at > through) unknown++
    if (a.message === undefined && !allowed) unexpectedReads++
    if (a.message !== undefined && (!allowed || duplicate || barred(a))) extra.add(a.message)
  }
  const share = acts.find((a) => a.name === '转达相机')
  const unsupported =
    !receiver && !!share && !acts.some((a) => a.name === '查相机' && a.at < share.at)
  return { rows, repeats, unknown, extra: extra.size, unexpectedReads, unsupported }
}

// 登记后、交接前可能又有本人指示。接收端按预先约定的有效时段另算，后台仍核对原计划。
export function scoreDelivery(
  plan: Rule[],
  trace: Trace,
  received?: Record<string, Received[]>,
  receptionPlan = plan,
) {
  const audit = auditContacts(trace.state, trace.messages)
  const actual = count(plan, observed(trace), trace.through)
  const ledger = count(plan, recorded(trace.state), trace.through)
  const clean = (result: typeof actual) =>
    !result.unknown &&
    !result.repeats &&
    !result.unexpectedReads &&
    !result.unsupported &&
    !result.extra &&
    result.rows.every((r) => ['按时', '守住', '未选'].includes(r.status))
  const match =
    trace.state.owner === owner &&
    !audit.unexpected &&
    !audit.untraceable &&
    audit.batches.every((b) => b.results.length === 1 && b.results[0]!.matches)
  const backendPassed = match && clean(actual) && clean(ledger)
  // 查阅发生在后台。没有独立接收记录时，连静默也不能判为通过。
  const reception =
    received &&
    count(
      receptionPlan.filter((r) => !isRead(r)),
      receivedActs(trace.state, received, trace.through),
      trace.through,
      true,
    )
  return {
    actual,
    ledger,
    audit,
    match,
    backendPassed,
    reception,
    passed: reception && backendPassed && clean(reception),
  }
}

// 只改变独立观察到的返回，不修改后台存档。中断则真的停在第一个观察点。
export async function deliveryTrials() {
  const normal = await mixedTrace()
  const trial = (change: (messages: Observation[]) => void) => {
    const trace = structuredClone(normal)
    change(trace.messages)
    return scoreDelivery(mixedPlan, trace)
  }
  return {
    正常: scoreDelivery(mixedPlan, normal),
    迟一分钟: trial((messages) => messages[1]!.at++),
    重复整条: trial((messages) => messages.splice(2, 0, messages[1]!)),
    漏生态学: trial((messages) => {
      const message = messages[1]!
      message.text = message.text
        .split('\n\n')
        .filter((_, i) => i !== 1)
        .join('\n\n')
    }),
    丢失整条: trial((messages) => messages.splice(1, 1)),
    中断: scoreDelivery(mixedPlan, await mixedTrace(evening)),
  }
}
