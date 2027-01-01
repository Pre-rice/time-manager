import { createBusinessTimeZone } from '@tm/shared'
import { isDeepStrictEqual } from 'node:util'
import {
  applyConfirmed,
  read,
  schedule,
  waitingFor,
  type Book,
  type Edition,
  type Store,
} from './durable'
import { report } from './checkIn'
import { confirmHead, receiptFor, recordReceipt } from './responsibilities'
import { disputedRestriction, unexplainedRestriction } from './restriction'
import { namedSubmission } from './sharedReading'
import { activeReminders, alertHistory, pendingSubmissions, sameContact } from './submissionContact'
import { submissionScope } from './evidence'
import { listCoverage } from './schoolList'
import { matterId, submissionContactAt, submissionRecord, submissionStop } from './submission'

type Local = (minute: number) => string

// 普通回执办完后，仍可能有一项提醒没说清。与履约共用在途范围，不把主动停联列作故障。
function reminderHolds(book: Book, now: number) {
  const { facts } = book
  const holds = new Map<string, '待澄清' | '消息待处理'>()
  if (!book.prefs.allowed || (!book.inbox.length && !facts.reminderQuestions?.length)) return holds
  const pending = new Set(pendingSubmissions(book, waitingFor(book), now))
  for (const target of activeReminders(book, now) ?? []) {
    const id = target.matterId
    const stop = submissionStop(facts, id)
    if (stop && (stop.until ?? Infinity) > now) continue
    if (facts.reminderQuestions?.some((q) => sameContact(q, target))) holds.set(id, '待澄清')
    else if (pending.has(id)) holds.set(id, '消息待处理')
  }
  return holds
}

function interval(time: Local, start: number, end: number) {
  const from = time(start)
  const to = time(end)
  if (from === to) return from
  return from + ' 至 ' + (from.slice(0, 10) === to.slice(0, 10) ? to.slice(-5) : to)
}

// 只解释同一份平台记录里的两个时刻。后一个时刻不是新的提交期限。
function deadlineGap(
  { due, lock }: { due: number | null; lock: number | null },
  now: number,
  time: Local,
) {
  if (due === null || lock === null) return
  const until = Math.max(due, lock)
  if (now < Math.min(due, lock) || now >= until) return
  const text =
    lock < due
      ? `入口关闭时间 ${time(lock)} 已到，应交时间为 ${time(due)}。请核对入口状态。`
      : `应交时间 ${time(due)} 已到，入口关闭时间为 ${time(lock)}。能否补交请核对课程要求。`
  return { until, text }
}

// 只在回看时合并。清单不能生成查阅授权、提醒或个人进度。
export function submissionRows(
  book: Book,
  now: number,
  time: Local,
  receipts?: Edition['contactEvidence'],
) {
  const { facts, state, school } = book
  const alerts = alertHistory(book, now)
  const holds = reminderHolds(book, now)
  const items = new Map(facts.matters.filter((m) => m.submission).map((m) => [m.id, m]))
  const list = book.schoolList?.complete
  const entries = new Map(list?.entries.map((s) => [matterId(s), s]))
  const samples = new Map(school?.samples.map((s) => [matterId(s), s]))
  const updates = new Map(school?.tasks.map((t) => [matterId(t), t.observedAt]))
  const period = list && { started: list.started, ended: list.ended }
  const ids = new Set([...items.keys(), ...entries.keys()])
  return Array.from(ids, (id) => {
    const m = items.get(id)
    const entry = entries.get(id)
    const single = m?.submission ?? samples.get(id)
    // 两者的读取时段重叠时，保留未交那一方的时限。单项已交也不能凭此消除风险。
    const disputed =
      !!entry &&
      !!period &&
      single?.checked != null &&
      single.checked >= period.started &&
      single.checked <= period.ended &&
      single.submitted &&
      entry.submitted === false
    const useList =
      !!entry &&
      !!period &&
      (single?.checked == null || single.checked < period.started || disputed)
    const changed = (updates.get(id) ?? -Infinity) >= (period?.started ?? Infinity)
    const source = useList ? entry : single!
    const { due, lock } = source
    const limit = due === null ? lock : lock === null ? due : Math.min(due, lock)
    const deadline = limit !== null && limit !== due ? '入口关闭' : '应交'
    const checked = useList ? null : single!.checked
    const unknown = useList
      ? disputed || changed || entry.submitted === null
      : checked === null || m?.submission?.unavailable
    const platform = unknown ? '未核实' : source.submitted ? '已提交' : '未提交'
    // 已交自报之后仍会保留早先的写完，供撤回时恢复。与试排一样取第一条。
    const report = facts.progress?.find((p) => p.matterId === id && p.at <= now)
    const observed = useList ? period.started : checked
    const mismatch =
      platform === '未提交' &&
      report?.status === 'submitted' &&
      observed !== null &&
      report.at < observed
    const record = !useList && m ? submissionRecord(m, time) : undefined
    const range = useList
      ? interval(time, period.started, period.ended)
      : checked === null
        ? null
        : time(checked)
    const evidence = record?.evidence ?? {
      source: 'eLearning',
      checked,
      unavailable: !!unknown,
      due,
      lock,
      assessment: m?.submission?.assessment ?? null,
    }
    const title = useList && !changed ? entry.title : (m?.title ?? entry!.title)
    const position = alerts.latest.get(id)
    const contact = position ? state.contacts[position - 1] : undefined
    // 单独改期不算催交。两者都必须对应仍有效的这份作业和时限。
    const match =
      position &&
      (contact?.reminded || contact?.rescheduled) &&
      contact.at <= now &&
      platform === '未提交' &&
      limit !== null &&
      limit > now &&
      book.prefs.allowed
        ? alerts.match(id, position)
        : undefined
    const recorded =
      match?.contact.reminded &&
      (match.item.submission?.alert?.remindAt ?? Infinity) <= match.contact.at
        ? match
        : undefined
    const receipt = match && receipts?.get(match.position)
    const replied = !!match && alerts.replies.has(match.position)
    const reminder = recorded?.current
      ? {
          recordedAt: recorded.contact.at,
          delivery: receipt?.delivery ?? { status: '未核实' as const },
          acknowledged: receipt?.acknowledged,
          replied,
          reference: { owner: facts.owner, focus: id, replyToAlert: recorded.position },
        }
      : undefined
    const unresolved =
      (submissionContactAt(facts, id) ?? Infinity) <= now &&
      !receipt?.acknowledged &&
      !replied &&
      receipt?.delivery.status !== '接收端已接收' &&
      report?.status !== 'submitted'
    // 同一时限已登记过，调度器不会再催。旧约定没有交接凭据时也不能许诺恢复后补发。
    const previousOnly = recorded && !recorded.current && unresolved
    // 只把明确在途或已结清未接收的提前改期提到前面。普通回调没有这种证据。
    const previous = match?.item.submission?.alert?.previous
    const prior = previous && Math.min(previous.due ?? Infinity, previous.lock ?? Infinity)
    const changeGap =
      match?.current &&
      match.contact.rescheduled &&
      match.contact.reminded === false &&
      prior !== undefined &&
      Number.isFinite(prior) &&
      limit !== null &&
      limit < prior &&
      unresolved &&
      (receipt?.pending || receipt?.delivery.status === '接收端未接收')
        ? { previous: prior, delivery: receipt.delivery.status }
        : undefined
    const hold =
      platform !== '已提交' &&
      (report?.status !== 'submitted' || mismatch) &&
      (limit === null || limit > now) &&
      holds.get(id)
    return {
      matterId: id,
      ...(hold && { hold }),
      title,
      due: limit,
      expired: limit !== null && limit <= now,
      deadline,
      evidence: {
        ...evidence,
        ...(useList && { period }),
        ...(disputed && { conflict: { checked: single.checked, submitted: single.submitted } }),
      },
      detail:
        record?.detail ??
        [
          'eLearning（' + range + '）',
          due === null ? '未列应交时间' : '应交时间为 ' + time(due),
          lock !== null && '入口关闭时间为 ' + time(lock),
        ]
          .filter(Boolean)
          .join('，') + '。',
      platform,
      mismatch,
      range,
      missingStatus: useList && !changed && entry.submitted === null,
      outsideList: !!list && !entry,
      ...(report && { reported: { at: report.at, status: report.status } }),
      lastAlertRecordedAt: contact?.at,
      ...(previousOnly && { previousOnly: true }),
      ...(changeGap && { changeGap }),
      reminder,
    }
  }).sort(
    (a, b) =>
      Number(a.platform === '已提交') - Number(b.platform === '已提交') ||
      Number(a.expired) - Number(b.expired) ||
      (a.due ?? Infinity) - (b.due ?? Infinity),
  )
}

function describeCoverage(scan: ReturnType<typeof listCoverage>, time: Local) {
  if (!scan) return ['目前无法确认所有课程的作业都已列出。']
  const { failed, complete, latest } = scan
  const lines = []
  if (failed) lines.push(time(latest.ended) + ' 未能读完本学期清单，可能有遗漏。')
  if (complete) {
    const { started, ended, courses, total, restricted, unassigned } = complete
    lines.push(
      `${interval(time, started, ended)} 核对了 eLearning 本学期可见的 ${courses.length} 门课，共 ${total} 份作业。`,
    )
    const empty = courses.filter((c) => !c.count)
    if (empty.length)
      lines.push(empty.map((c) => '「' + c.name + '」').join('、') + '当时未列出作业。')
    const omitted = [
      restricted && `${restricted} 门课访问受限`,
      unassigned && `${unassigned} 门课未标学期`,
    ].filter(Boolean)
    if (omitted.length) lines.push(`另有 ${omitted.join('、')}，无法确定是否属于本学期。`)
  }
  return lines
}

// 本人可另行确认整句的范围。只开放停服中的队首，不能顺手结清引用、其他委托或已有改约。
function canConfirmStatement(book: Book, entry: Book['inbox'][number]) {
  const plan = entry.reminderPlan
  const subject = plan?.checkVoice
  return (
    entry === book.inbox[0] &&
    entry.outage &&
    subject &&
    subject !== true &&
    subject.matterId === entry.mentionedSubmission &&
    plan.focus === undefined &&
    !plan.question &&
    !plan.otherTitles?.length &&
    !entry.preparations?.length &&
    !entry.superseded?.length &&
    !entry.alerts?.some(
      (a) =>
        a.restatement ||
        a.confirmedAt !== undefined ||
        a.decision === '停止' ||
        a.decision === '今天暂停' ||
        (a.clarify && a.matterId !== subject.matterId),
    ) &&
    !disputedRestriction(entry.turn.text, [subject.title], '陈述', true, '提醒') &&
    !unexplainedRestriction(entry.turn.text, [])
  )
}

const statement = '这句话只说这份作业的进度，其他约定不变' as const

// 仅在本人回看时提供。原话可以帮助本人回忆，不能代替现在的确认，也不进晨报。
function progressChoices(
  book: Book,
  revision: number,
  rows: ReturnType<typeof submissionRows>,
  now: number,
) {
  if (book.state.pending || book.inbox.some((e) => e.at > now || e.turn.owner !== book.facts.owner))
    return []
  const latest = new Map<string, Book['inbox'][number] | Book['receipts'][number]>()
  for (const r of book.receipts) {
    if (r.matterId) latest.delete(r.matterId)
    if (r.mentionedSubmission) latest.set(r.mentionedSubmission, r)
  }
  // 尚未办完的原话也可以帮助本人定位作业。已经提前办结的事项等前文齐全再看。
  for (const e of book.inbox) if (e.mentionedSubmission) latest.set(e.mentionedSubmission, e)
  for (const { receipt } of book.ahead ?? []) if (receipt.matterId) latest.delete(receipt.matterId)
  return rows.flatMap(({ matterId, title, platform, expired, reported }) => {
    const r = latest.get(matterId)
    if (
      !r ||
      r.at > now ||
      r.turn.owner !== book.facts.owner ||
      expired ||
      platform === '已提交' ||
      r.alerts?.some(
        (a) =>
          a.matterId === matterId &&
          (a.decision === '停止' || a.decision === '今天暂停' || a.restatement),
      ) ||
      reported?.status === 'submitted' ||
      (reported && reported.at > r.at) ||
      book.facts.checkIns?.some((q) => q.matterId === matterId) ||
      ('outcome' in r && r.outcome.kind !== 'none' && r.outcome.kind !== 'clarify') ||
      namedSubmission(book, r.turn.text) !== matterId ||
      !book.facts.matters.some(
        (m) => m.id === matterId && m.submission && !m.done && m.title === title,
      )
    )
      return []
    return [
      {
        owner: book.facts.owner,
        revision,
        matterId,
        title,
        at: r.at,
        message: r.turn.id,
        text: r.turn.text,
        ...(!('outcome' in r) && { pending: true }),
        ...(canConfirmStatement(book, r) && { statement }),
        options: reported ? (['已提交'] as const) : (['做完了，还没提交', '已提交'] as const),
      },
    ]
  })
}

// 这是本人此刻的新自报。旧回执、平台核实时间和提醒约定分别保留。
export async function confirmSubmissionProgress(
  store: Store,
  owner: string,
  shown: ReturnType<typeof progressChoices>[number],
  choice: (typeof shown.options)[number],
  id: string,
  now: number,
  scope: '只更新进度' | typeof statement = '只更新进度',
) {
  const { book, revision } = await read(store, owner, now)
  if (
    !shown ||
    shown.owner !== owner ||
    shown.revision !== revision ||
    !id.trim() ||
    receiptFor(book, id) ||
    book.inbox.some((e) => e.turn.id === id)
  )
    return false
  const rows = submissionRows(book, now, localTime(createBusinessTimeZone(book.prefs.timeZone)))
  const current = progressChoices(book, revision, rows, now).find(
    (c) => c.matterId === shown.matterId,
  )
  if (
    !current ||
    !isDeepStrictEqual(current, shown) ||
    !current.options.some((option) => option === choice)
  )
    return false
  const { matterId, title } = current
  if (scope !== '只更新进度') {
    if (scope !== statement || current.statement !== scope) return false
    confirmHead(book, now, '已按你的确认处理这句话，其他约定不变。', { matterId })
  }
  const entry = {
    turn: { owner, id, text: choice, focus: matterId },
    at: now,
    version: book.facts.version,
  }
  const outcome = report(title, choice === '已提交' ? 'submitted' : 'finished')
  const reply = applyConfirmed(book, entry, now, outcome, matterId)
  recordReceipt(book, {
    ...entry,
    confirmedAt: now,
    matterId,
    outcome,
    reply,
    contactCount: book.state.contacts.length,
  })
  schedule(book, now, true)
  return store.save(owner, revision, book)
}

function localTime(zone: ReturnType<typeof createBusinessTimeZone>) {
  return (minute: number) => zone.format(new Date(minute * 60000)).slice(0, 16)
}

// 本人自报、平台状态和清单范围分别说明。只读同一版存档。
export async function reviewSubmissions(store: Store, owner: string, now: number) {
  const { book, revision, contactEvidence } = await read(store, owner, now, 'submissions')
  const zone = createBusinessTimeZone(book.prefs.timeZone)
  const dayEnd =
    zone.businessDayRange(zone.businessDate(new Date(now * 60000))).end.getTime() / 60000
  const time = localTime(zone)
  const rows = submissionRows(book, now, time, contactEvidence)
  const scan = listCoverage(book)
  const scope = submissionScope(book, now)
  const listed = new Set(scan?.complete?.courses.map((c) => c.id))
  const named = new Set(rows.map((r) => r.matterId))
  const unmatched = scope.unmatched.filter((s) => !named.has(matterId(s)))
  const withoutTasks = scope.withoutTasks.filter((id) => !listed.has(id))
  const pending = rows.filter((r) => r.platform === '未提交')
  const today = rows.filter(
    (r) => r.platform !== '已提交' && r.due !== null && r.due < dayEnd && !r.expired,
  )
  const unknown = rows.filter((r) => r.platform === '未核实')
  const reasons = new Map(scope.gaps.map((g) => [g.matterId, g.reason]))
  for (const r of unknown) {
    if (r.evidence.conflict)
      reasons.set(r.matterId, '单项核实时显示已交，同期清单显示未交，请核对提交回执')
    else if (r.missingStatus) reasons.set(r.matterId, '平台没给出提交状态')
    else if (!reasons.has(r.matterId)) reasons.set(r.matterId, '未核实')
  }
  const gaps = unknown.map((r) => ({
    matterId: r.matterId,
    reason: reasons.get(r.matterId)!,
  }))
  // 只在本人回看时提前列出交接有缺口的事项。未回复不是缺口。
  const deliveryGaps = rows.filter(
    ({ reminder, reported }) =>
      reminder &&
      !reminder.acknowledged &&
      !reminder.replied &&
      reminder.delivery.status !== '接收端已接收' &&
      reported?.status !== 'submitted',
  )
  const heldReminders = rows.filter((r) => r.hold)
  const between = new Map<(typeof rows)[number], { until: number; text: string }>()
  for (const r of rows) {
    if (r.platform === '已提交' || !r.expired) continue
    if (r.reported?.status === 'submitted' && !r.mismatch && !r.evidence.conflict) continue
    const gap = deadlineGap(r.evidence, now, time)
    if (gap) between.set(r, gap)
  }
  const betweenDeadlines = [...between.keys()].sort(
    (a, b) => between.get(a)!.until - between.get(b)!.until,
  )
  const urgent = new Set([
    ...today,
    ...betweenDeadlines,
    ...deliveryGaps,
    ...rows.filter((r) => r.changeGap),
    ...rows.filter((r) => r.previousOnly || r.hold === '待澄清' || (r.hold && r.evidence.previous)),
  ])
  const missing = new Set(deliveryGaps)
  const outside = rows.filter((r) => r.outsideList)
  const checked = rows.length - unknown.length
  const reportNote = (r: (typeof rows)[number]) =>
    r.reported?.status !== 'submitted' || r.platform === '已提交'
      ? ''
      : r.mismatch
        ? '你说已交，之后核实时平台仍显示未提交，请核对提交回执。'
        : r.evidence.conflict
          ? '你说已交。'
          : '你说已交，还没有更新的平台记录可以确认。'
  const text = [
    ...Array.from(urgent, (r) => {
      const state =
        r.platform === '未提交'
          ? r.range + ' 核实时显示未提交'
          : '提交状态未核实，' + reasons.get(r.matterId)
      const old = r.platform === '未核实' && !r.missingStatus ? '上次记录的' : ''
      const gap = between.get(r)
      if (gap) {
        const when = r.platform === '未核实' && r.range ? r.range + ' 记录，' : ''
        const progress = r.reported?.status === 'finished' ? '你说已做完。' : reportNote(r)
        return `「${r.title}」${old}eLearning ${gap.text}${when}${state}。${progress}`
      }
      const due = r.evidence.due
      const later = r.deadline === '入口关闭' && due !== null ? `，早于应交时间 ${time(due)}` : ''
      const held =
        r.hold === '待澄清'
          ? '提醒暂缓，待你确认是否继续。'
          : r.hold
            ? '消息待处理，提醒暂缓。'
            : ''
      const limit =
        r.due === null ? '时限待核实' : `${old}${r.deadline}时间为 ${time(r.due)}${later}`
      const deadline =
        (r.hold || r.changeGap) && r.platform === '未提交' && r.evidence.previous
          ? `「${r.title}」${r.detail}核实时显示未提交。${held}`
          : `「${r.title}」${limit}（${state}）。${held}`
      if (r.previousOnly)
        return deadline + '只有原约定下的提醒记录，未能确认送达。按当前安排不会再催交。'
      if (r.changeGap) {
        const delivery =
          r.changeGap.delivery === '接收端未接收' ? '接收端未收到改期通知' : '改期通知尚未完成交接'
        const early = r.evidence.previous
          ? '提交时限提前了'
          : `提交时限已从 ${time(r.changeGap.previous)} 提前`
        return deadline + early + '，' + delivery + '。'
      }
      if (!missing.has(r)) return deadline + reportNote(r)
      const left = r.due! - now
      const remaining = [
        Math.floor(left / 60) && Math.floor(left / 60) + ' 小时',
        left % 60 && (left % 60) + ' 分钟',
      ]
        .filter(Boolean)
        .join(' ')
      const delivery =
        r.reminder!.delivery.status === '未核实' ? '无法确认接收端是否收到' : '接收端未收到'
      const progress = r.reported?.status === 'finished' ? '你说已做完，还没有提交确认。' : ''
      return (
        deadline +
        progress +
        `还剩 ${remaining}。${time(r.reminder!.recordedAt)} 登记的提醒，${delivery}。`
      )
    }),
    ...rows.flatMap((r) => {
      const note = reportNote(r)
      return note && !urgent.has(r) ? [`「${r.title}」${note}`] : []
    }),
    ...unknown
      .filter((r) => !urgent.has(r))
      .map((r) => `「${r.title}」提交状态不明（${reasons.get(r.matterId)}）。`),
    !rows.length && !scan?.complete && '还没有可按名称核对的作业记录。',
    pending.some((r) => !urgent.has(r)) &&
      `上次核对的 ${checked} 份作业中，有 ${pending.length} 份显示未提交。`,
    checked && !pending.length && !unknown.length && `上次核对的 ${checked} 份作业均显示已提交。`,
    ...describeCoverage(scan, time),
    outside.length && `另有 ${outside.length} 份单独记录的作业未出现在这次清单中，仍保留原记录。`,
    withoutTasks.length && `另有 ${withoutTasks.length} 门课设置过约定，但没有作业清单。`,
    unmatched.length && `另有 ${unmatched.length} 条平台记录尚未关联作业名称。`,
    ...unmatched.flatMap((s) => {
      if (s.submitted) return []
      const name = `课程 ${s.courseId} 的作业 ${s.assignmentId} 在 ${time(s.checked)} 核实时显示未提交`
      const gap = deadlineGap(s, now, time)
      if (gap) return [name + '。eLearning 记录的' + gap.text]
      const limit = Math.min(s.due ?? Infinity, s.lock ?? Infinity)
      if (limit <= now || limit >= dayEnd) return []
      const label = limit === s.due ? '应交' : '入口关闭'
      return [`${name}，${label}时间为 ${time(limit)}。`]
    }),
  ]
    .filter(Boolean)
    .join('\n')
  return {
    text,
    progress: progressChoices(book, revision, rows, now),
    rows,
    today,
    betweenDeadlines,
    deliveryGaps,
    heldReminders,
    scan,
    gaps,
    withoutTasks,
    unmatched,
  }
}
