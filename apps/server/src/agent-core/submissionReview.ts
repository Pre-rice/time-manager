import { createBusinessTimeZone } from '@tm/shared'
import { read, type Book, type Store } from './durable'
import { submissionScope } from './evidence'
import { listCoverage } from './schoolList'
import { matterId, submissionRecord } from './submission'

type Local = (minute: number) => string

function interval(time: Local, start: number, end: number) {
  const from = time(start)
  const to = time(end)
  if (from === to) return from
  return from + ' 至 ' + (from.slice(0, 10) === to.slice(0, 10) ? to.slice(-5) : to)
}

// 只在回看时合并。清单不能生成查阅授权、提醒或个人进度。
export function submissionRows(book: Book, now: number, time: Local) {
  const { facts, state, school } = book
  const alerts = new Map<string, number>()
  for (const c of state.contacts) {
    if (c.alert) for (const s of c.subjects) alerts.set(s.id, c.at)
  }
  const reports = new Map(facts.progress?.map((p) => [p.matterId, p]))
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
    const report = reports.get(id)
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
    return {
      matterId: id,
      title: useList && !changed ? entry.title : (m?.title ?? entry!.title),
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
      lastAlertRecordedAt: alerts.get(id),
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

// 本人自报、平台状态和清单范围分别说明。只读同一版存档。
export async function reviewSubmissions(store: Store, owner: string, now: number) {
  const { book } = await read(store, owner, now)
  const zone = createBusinessTimeZone(book.prefs.timeZone)
  const dayEnd =
    zone.businessDayRange(zone.businessDate(new Date(now * 60000))).end.getTime() / 60000
  const time = (minute: number) => zone.format(new Date(minute * 60000)).slice(0, 16)
  const rows = submissionRows(book, now, time)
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
  const shown = new Set(today.map((r) => r.matterId))
  const outside = rows.filter((r) => r.outsideList)
  const checked = rows.length - unknown.length
  const text = [
    ...today.map((r) => {
      const state =
        r.platform === '未提交' ? r.range + ' 核实时显示未提交' : reasons.get(r.matterId)
      const old = r.platform === '未核实' && !r.missingStatus ? '上次记录的' : ''
      const due = r.evidence.due
      const later = r.deadline === '入口关闭' && due !== null ? `，早于应交时间 ${time(due)}` : ''
      return `「${r.title}」${old}${r.deadline}时间为 ${time(r.due!)}${later}（${state}）。`
    }),
    ...rows
      .filter((r) => r.reported?.status === 'submitted' && r.platform !== '已提交')
      .map((r) =>
        r.mismatch
          ? `「${r.title}」你说已交，之后核实时平台仍显示未提交，请核对提交回执。`
          : `「${r.title}」你说已交，还没有更新的平台记录可以确认。`,
      ),
    ...unknown
      .filter((r) => !shown.has(r.matterId))
      .map((r) => `「${r.title}」提交状态不明（${reasons.get(r.matterId)}）。`),
    !rows.length && !scan?.complete && '还没有可按名称核对的作业记录。',
    pending.some((r) => !shown.has(r.matterId)) &&
      `上次核对的 ${checked} 份作业中，有 ${pending.length} 份显示未提交。`,
    checked && !pending.length && !unknown.length && `上次核对的 ${checked} 份作业均显示已提交。`,
    ...describeCoverage(scan, time),
    outside.length && `另有 ${outside.length} 份单独记录的作业未出现在这次清单中，仍保留原记录。`,
    withoutTasks.length && `另有 ${withoutTasks.length} 门课设置过约定，但没有作业清单。`,
    unmatched.length && `另有 ${unmatched.length} 条平台记录尚未关联作业名称。`,
    ...unmatched.flatMap((s) => {
      const limit = Math.min(s.due ?? Infinity, s.lock ?? Infinity)
      if (s.submitted || limit <= now || limit >= dayEnd) return []
      const label = limit === s.due ? '应交' : '入口关闭'
      return [
        `课程 ${s.courseId} 的作业 ${s.assignmentId} 在 ${time(s.checked)} 核实时显示未提交，${label}时间为 ${time(limit)}。`,
      ]
    }),
  ]
    .filter(Boolean)
    .join('\n')
  return { text, rows, today, scan, gaps, withoutTasks, unmatched }
}
