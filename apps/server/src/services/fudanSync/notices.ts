import { and, eq, inArray, sql } from 'drizzle-orm'
import type { FudanSemester } from '@tm/shared/fudan'
import {
  events,
  agentTasks,
  semesters,
  tasks,
  type SchoolSnapshot,
  type SchoolSnapshotEntry,
} from '../../db/schema.js'
import type { Database } from '../../db/client.js'
import { mainConversationNotices } from '../agent/works.js'
import { writeForRunningJob } from '../jobs.js'
import { schoolReviewCard, type planSchoolApprovals } from './approvals.js'

/** 比较来源事实，不把用户操作或本地录入状态当作教务变化。 */
export function sameSchoolSnapshotEntry(
  before: SchoolSnapshotEntry | undefined,
  after: SchoolSnapshotEntry,
) {
  return (
    after.kind === before?.kind &&
    after.title === before.title &&
    after.detail === before.detail &&
    after.absent === before.absent &&
    after.references.join('\n') === before.references.join('\n') &&
    (!before.fingerprint || !after.fingerprint || before.fingerprint === after.fingerprint) &&
    (!before.descriptionFingerprint ||
      !after.descriptionFingerprint ||
      before.descriptionFingerprint === after.descriptionFingerprint)
  )
}

function compareSchoolEntries(before: SchoolSnapshotEntry[], after: SchoolSnapshotEntry[]) {
  const remaining = new Map(before.map((entry) => [entry.id, entry]))
  const changes: {
    before: SchoolSnapshotEntry | undefined
    after: SchoolSnapshotEntry | undefined
  }[] = []
  let changed = false
  for (const entry of after) {
    const previous = remaining.get(entry.id)
    remaining.delete(entry.id)
    if (sameSchoolSnapshotEntry(previous, entry)) {
      changed ||=
        previous?.fingerprint !== entry.fingerprint ||
        previous?.descriptionFingerprint !== entry.descriptionFingerprint
      continue
    }
    changed = true
    const former = previous?.absent ? undefined : previous
    const current = entry.absent ? undefined : entry
    if (former || current) changes.push({ before: former, after: current })
  }
  for (const previous of remaining.values()) {
    changed = true
    if (!previous.absent) changes.push({ before: previous, after: undefined })
  }
  return { changed, changes }
}

/** 快照只保存学校事实。实际录入状态在汇报时单独核对。 */
export async function publishSchoolSnapshot(
  db: Database,
  userId: string,
  runId: string,
  semester: FudanSemester,
  previous: SchoolSnapshot,
  observed: SchoolSnapshot,
  checkedOn: string,
  review: ReturnType<typeof planSchoolApprovals> = {
    approvals: previous.approvals ?? [],
    fresh: [],
    expired: [],
    held: new Set(),
  },
) {
  const next = { ...previous, ...observed, checkedOn: { ...previous.checkedOn } }
  const changes: {
    before: SchoolSnapshotEntry | undefined
    after: SchoolSnapshotEntry | undefined
  }[] = []
  const first: SchoolSnapshotEntry[] = []
  const initial = { courses: false, assessments: false }
  let changed = false
  for (const source of ['courses', 'assessments'] as const) {
    const entries = observed[source]
    if (!entries) continue
    if (next.checkedOn[source] !== checkedOn) {
      next.checkedOn[source] = checkedOn
      changed = true
    }
    entries.sort((a, b) => a.id.localeCompare(b.id))
    const prior = previous[source]
    if (!prior) {
      changed = initial[source] = true
      first.push(...entries.filter((entry) => !entry.absent))
      continue
    }
    const diff = compareSchoolEntries(prior, entries)
    changed ||= diff.changed
    changes.push(...diff.changes)
  }
  if (!changed && !review.fresh.length && !review.expired.length) return
  if (review.approvals.length || previous.approvals) next.approvals = review.approvals

  const relevant = [...first, ...changes.flatMap(({ after }) => (after ? [after] : []))]
  const eventIds = relevant
    .filter((entry) => entry.kind !== 'paper')
    .flatMap((entry) => entry.references)
  const taskIds = relevant
    .filter((entry) => entry.kind === 'paper')
    .flatMap((entry) => entry.references)
  const [eventRows, taskRows] = await Promise.all([
    eventIds.length
      ? db
          .select({
            externalId: events.externalId,
            deletedAt: events.deletedAt,
            userModified: events.userModified,
            missing: events.missingFromSource,
          })
          .from(events)
          .where(
            and(
              eq(events.userId, userId),
              eq(events.source, 'fudan'),
              inArray(events.externalId, eventIds),
            ),
          )
      : [],
    taskIds.length
      ? db
          .select({
            externalId: tasks.externalId,
            deletedAt: tasks.deletedAt,
            userModified: tasks.userModified,
            missing: tasks.missingFromSource,
          })
          .from(tasks)
          .where(
            and(
              eq(tasks.userId, userId),
              eq(tasks.source, 'fudan'),
              inArray(tasks.externalId, taskIds),
            ),
          )
      : [],
  ])
  const stored = new Map([...eventRows, ...taskRows].map((row) => [row.externalId, row]))
  const outcome = (entry: SchoolSnapshotEntry) => {
    if (entry.kind === 'unscheduled') return '，请核对缺失时间'
    if (entry.references.some((ref) => review.held.has(ref))) return '（待确认）'
    const rows = entry.references.map((id) => stored.get(id))
    const notes = []
    if (rows.some((row) => row?.deletedAt)) notes.push('保留你原来的删除')
    if (rows.some((row) => !row?.deletedAt && row?.userModified)) notes.push('保留你的手动修改')
    if (rows.some((row) => !row || row.missing)) notes.push('部分安排未写入')
    return notes.length ? `（${notes.join('，')}）` : ''
  }
  const lines: string[] = []
  const countStored = (kind: SchoolSnapshotEntry['kind']) =>
    first
      .filter((item) => item.kind === kind)
      .filter((item) =>
        item.references.some((id) => {
          const row = stored.get(id)
          return row && !row.deletedAt && !row.missing
        }),
      ).length
  const initialCounts = []
  if (initial.courses) initialCounts.push(`${countStored('course')} 门课`)
  if (initial.assessments)
    initialCounts.push(`${countStored('exam')} 场考试`, `${countStored('paper')} 项论文待办`)
  for (const entry of first.filter(
    (item) => item.kind === 'paper' || item.kind === 'unscheduled' || outcome(item),
  ))
    lines.push(`- ${entry.title}，${entry.detail}${outcome(entry)}`)
  for (const { before, after } of changes) {
    if (!after) {
      const pending = before!.references.some((ref) => review.held.has(ref))
      lines.push(`- 教务本次未列出${before!.title}${pending ? '，待确认' : ''}。`)
      continue
    }
    const action =
      after.kind === 'unscheduled'
        ? ''
        : !before
          ? '新增'
          : before.kind === 'unscheduled'
            ? '已给出安排'
            : '有变动'
    lines.push(`- ${after.title}${action}，${after.detail}${outcome(after)}`)
  }
  const write = db
    .update(semesters)
    .set({ schoolSnapshot: next })
    .where(and(eq(semesters.userId, userId), eq(semesters.externalId, semester.id)))
  if (
    lines.length === 0 &&
    initialCounts.length === 0 &&
    !review.fresh.length &&
    !review.expired.length
  ) {
    await writeForRunningJob(db, runId, write)
    return
  }
  const summary = `${semester.name}教务更新`
  const introduction = initialCounts.length
    ? `已核对${semester.name}的首份教务安排，目前有 ${initialCounts.join('、')}。`
    : `${semester.name}的教务安排有变化。`
  const text = lines.length ? `${introduction}\n\n${lines.join('\n')}` : introduction
  const notices = [
    {
      id: null,
      text,
      summary,
      intake: null,
    },
    ...review.fresh.map((group) => ({
      id: group.id,
      text: `${semester.name}有待确认的${{ course: '课程', exam: '考试', paper: '论文' }[group.kind]}安排。`,
      summary,
      intake: schoolReviewCard(group, semester.id, semester.name),
    })),
  ]
  const expire = review.expired.length
    ? [
        db
          .update(agentTasks)
          .set({
            schoolIntake: sql`jsonb_set(${agentTasks.schoolIntake}, '{expired}', 'true'::jsonb)`,
          })
          .where(and(eq(agentTasks.userId, userId), inArray(agentTasks.id, review.expired))),
      ]
    : []
  await writeForRunningJob(
    db,
    runId,
    write,
    ...expire,
    db.execute(
      mainConversationNotices(
        userId,
        sql`
    select coalesce(id, gen_random_uuid()) as id, text, summary, intake
    from jsonb_to_recordset(${JSON.stringify(notices)}::jsonb)
      as rows(id uuid, text text, summary text, intake jsonb)
  `,
        true,
      ),
    ),
  )
}
