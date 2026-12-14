import { createHash, randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { SchoolIntakeCard, SchoolIntakeKind, SchoolIntakeRule } from '@tm/shared/contracts'
import type { Database } from '../../db/client.js'
import {
  agentTasks,
  events,
  semesters,
  tasks,
  users,
  type SchoolSnapshot,
  type SchoolSnapshotEntry,
} from '../../db/schema.js'
import { NotFoundError, StateConflictError } from '../../lib/errors.js'
import { taskRequirementsGuard } from '../agent/dispatch.js'
import { hasPostgresErrorCode } from '../jobs.js'
import { schoolEventWrite, schoolTaskWrite, type EventFields, type TaskFields } from './writes.js'

type ReviewCard = Extract<SchoolIntakeCard, { type: 'review' }>
type PolicyCard = Extract<SchoolIntakeCard, { type: 'policy' }>
export type SchoolCandidate = {
  entry: SchoolSnapshotEntry
  events?: EventFields[]
  paper?: TaskFields
}
type ReviewChange = {
  entry: SchoolSnapshotEntry
  events: (Omit<EventFields, 'startAt'> & { startAt: string })[]
  paper?: Omit<TaskFields, 'deadline'> & { deadline: string | null }
  removed: string[]
}
export type SchoolApproval = {
  id: string
  key: string
  kind: SchoolIntakeKind
  changes: ReviewChange[]
}

export async function schoolIntakeRules(db: Database, userId: string): Promise<SchoolIntakeRule[]> {
  const [row] = await db
    .select({ rules: users.schoolIntake })
    .from(users)
    .where(eq(users.id, userId))
  if (!row) throw new NotFoundError('账号', userId)
  return (['course', 'exam', 'paper'] as const).map(
    (kind) =>
      row.rules.find((rule) => rule.kind === kind) ?? { kind, mode: 'automatic', revision: 0 },
  )
}

export function snapshotCandidate(
  candidate: SchoolCandidate,
  previous?: SchoolSnapshotEntry,
): SchoolSnapshotEntry {
  const events = [...(candidate.events ?? [])].sort((a, b) =>
    a.externalId.localeCompare(b.externalId),
  )
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        events: events.map(
          ({ preserveDescription: _preserve, description: _description, ...fields }) => fields,
        ),
        paper: candidate.paper,
      }),
    )
    .digest('hex')
  const descriptionFingerprint = events.some(({ preserveDescription }) => preserveDescription)
    ? previous?.descriptionFingerprint
    : createHash('sha256')
        .update(JSON.stringify(events.map(({ description }) => description)))
        .digest('hex')
  return {
    ...candidate.entry,
    fingerprint,
    ...(descriptionFingerprint && { descriptionFingerprint }),
  }
}

function versionChanged(
  before: SchoolSnapshotEntry | undefined,
  after: SchoolSnapshotEntry | undefined,
) {
  if (!before || !after) return before !== after
  return (
    before.title !== after.title ||
    before.kind !== after.kind ||
    before.absent !== after.absent ||
    before.detail !== after.detail ||
    before.references.join('\n') !== after.references.join('\n') ||
    Boolean(before.fingerprint && after.fingerprint && before.fingerprint !== after.fingerprint) ||
    Boolean(
      before.descriptionFingerprint &&
      after.descriptionFingerprint &&
      before.descriptionFingerprint !== after.descriptionFingerprint,
    )
  )
}

function entryKey({ kind, id }: SchoolSnapshotEntry) {
  return `${kind}/${id}`
}

export function planSchoolApprovals(
  previous: SchoolSnapshot,
  observed: SchoolSnapshot,
  candidates: SchoolCandidate[],
  rules: SchoolIntakeRule[],
) {
  const byKey = new Map(candidates.map((candidate) => [entryKey(candidate.entry), candidate]))
  const pending = new Map((previous.approvals ?? []).map((group) => [group.key, group]))
  const changedGroups = new Set<string>()
  for (const source of ['courses', 'assessments'] as const) {
    if (!observed[source]) continue
    const before = new Map((previous[source] ?? []).map((entry) => [entryKey(entry), entry]))
    const after = new Map(observed[source].map((entry) => [entryKey(entry), entry]))
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const prior = before.get(key)
      const current = after.get(key)
      if (!versionChanged(prior, current)) continue
      const entry = current ?? prior!
      if (entry.kind === 'unscheduled') continue
      const kind = entry.kind
      const priorGroup = [...pending.values()].find((group) =>
        group.changes.some((change) => entryKey(change.entry) === key),
      )
      const groupKey = priorGroup?.key ?? (previous[source] ? key : `initial/${kind}`)
      const group = pending.get(groupKey)
      const priorChange = group?.changes.find((change) => entryKey(change.entry) === key)
      const changes = (group?.changes ?? []).filter((change) => entryKey(change.entry) !== key)
      const candidate = byKey.get(key)
      const absent = !current || current.absent
      const nowUnscheduled = after.has(`unscheduled/${entry.id}`) && kind === 'exam'
      if (
        !nowUnscheduled &&
        (candidate || (absent && prior && !prior.absent)) &&
        rules.some((rule) => rule.kind === kind && rule.mode === 'confirm')
      ) {
        changes.push({
          entry: absent ? { ...entry, absent: true } : entry,
          events: (candidate?.events ?? []).map((fields) => ({
            ...fields,
            startAt: fields.startAt.toISOString(),
          })),
          ...(candidate?.paper && {
            paper: {
              ...candidate.paper,
              deadline: candidate.paper.deadline?.toISOString() ?? null,
            },
          }),
          removed: [
            ...new Set([...(prior?.references ?? []), ...(priorChange?.removed ?? [])]),
          ].filter((ref) => absent || !entry.references.includes(ref)),
        })
      }
      if (!priorChange && changes.length === (group?.changes.length ?? 0)) continue
      changedGroups.add(groupKey)
      if (changes.length)
        pending.set(groupKey, { key: groupKey, id: group?.id ?? randomUUID(), kind, changes })
      else pending.delete(groupKey)
    }
  }
  const expired = (previous.approvals ?? [])
    .filter((approval) => changedGroups.has(approval.key))
    .map(({ id }) => id)
  const approvals = [...pending.values()].map((group) =>
    expired.includes(group.id) ? { ...group, id: randomUUID() } : group,
  )
  const fresh = approvals.filter(({ key }) => changedGroups.has(key))
  const held = new Set(
    approvals.flatMap(({ changes }) =>
      changes.flatMap(({ entry, removed }) => [...entry.references, ...removed]),
    ),
  )
  return { approvals, fresh, expired, held }
}

export function schoolReviewCard(
  group: SchoolApproval,
  semesterId: string,
  semesterName: string,
): ReviewCard {
  return {
    type: 'review',
    id: group.id,
    kind: group.kind,
    semesterId,
    semesterName,
    appliedAt: null,
    entries: group.changes.map(({ entry }) => ({
      title: entry.title,
      detail: entry.detail,
      removed: entry.absent === true,
    })),
  }
}

export class SchoolIntakeApprovals {
  constructor(private readonly db: Database) {}

  async confirm(userId: string, taskId: string, cardId: string) {
    const db = this.db
    const owned = and(eq(agentTasks.id, taskId), eq(agentTasks.userId, userId))
    const getCard = async () => {
      const [row] = await db.select({ card: agentTasks.schoolIntake }).from(agentTasks).where(owned)
      if (!row?.card || row.card.id !== cardId) throw new NotFoundError('教务确认', cardId)
      return row.card
    }
    const card = await getCard()
    if (card.appliedAt) return
    if (card.type === 'review' && card.expired)
      throw new StateConflictError('学校安排已有变化，请查看更新后的确认项', {})
    try {
      const work =
        card.type === 'policy'
          ? await this.policy(userId, taskId, card)
          : await this.review(userId, card)
      await db.batch([
        db.execute(sql`select id from users where id = ${userId}::uuid for update`),
        db.execute(sql`select 1 / case when exists (
          select 1 from agent_tasks where ${owned} and conversation_id is not null
            and not superseded and status in ('preview','verified','needs_input')
            and school_intake = ${JSON.stringify(card)}::jsonb
        ) and not exists (
          select 1 from job_runs where user_id = ${userId}::uuid and kind = 'daily_sync'
            and status = 'running' and (coalesce(detail->>'scope', 'full') <> 'elearning'
              or detail->>'academicInProgress' = 'true')
        ) and ${work.guard} then 1 else 0 end`),
        ...work.writes,
        db
          .update(agentTasks)
          .set({ schoolIntake: { ...card, appliedAt: new Date().toISOString() } })
          .where(owned),
      ])
    } catch (cause) {
      if (!hasPostgresErrorCode(cause, '22012') && !(cause instanceof StateConflictError))
        throw cause
      if ((await getCard()).appliedAt) return
      if (cause instanceof StateConflictError) throw cause
      throw new StateConflictError('教务正在同步，或此确认已有变化。请稍后重试或查看最新安排。', {})
    }
  }

  private async policy(userId: string, taskId: string, card: PolicyCard) {
    const rules = await schoolIntakeRules(this.db, userId)
    const before = new Map(card.before.map((rule) => [rule.kind, rule.revision]))
    if (rules.some(({ kind, revision }) => before.has(kind) && before.get(kind) !== revision))
      throw new StateConflictError('教务录入方式已变更，请查看当前规则', {})
    const { mode } = card
    const next = rules.map((rule) =>
      before.has(rule.kind)
        ? {
            ...rule,
            mode: typeof mode === 'string' ? mode : mode[rule.kind],
            revision: rule.revision + 1,
          }
        : rule,
    )
    return {
      guard: sql`exists (
        select 1 from users where id = ${userId}::uuid
          and (school_intake = ${JSON.stringify(rules)}::jsonb or school_intake = '[]'::jsonb)
      ) and ${taskRequirementsGuard(userId, taskId)} and not exists (
        select 1 from agent_tasks original join agent_tasks later
          on later.user_id = original.user_id and later.conversation_id = original.conversation_id
          and (later.created_at, later.id) > (original.created_at, original.id)
        cross join lateral jsonb_array_elements(later.school_intake->'before') category
        where original.id = ${taskId}::uuid
          and category->>'kind' in (${sql.join(
            [...before.keys()].map((kind) => sql`${kind}`),
            sql`, `,
          )})
      )`,
      writes: [this.db.update(users).set({ schoolIntake: next }).where(eq(users.id, userId))],
    }
  }

  private async review(userId: string, card: ReviewCard) {
    const { db } = this
    const owned = and(eq(semesters.userId, userId), eq(semesters.externalId, card.semesterId))
    const [semester] = await db
      .select({ snapshot: semesters.schoolSnapshot })
      .from(semesters)
      .where(owned)
    const approval = semester?.snapshot?.approvals?.find(({ id }) => id === card.id)
    if (!approval) throw new StateConflictError('学校安排已有变化，请查看更新后的确认项', {})
    const changes = approval.changes
    const removed = changes.flatMap((change) => change.removed)
    const writes = [
      ...changes.flatMap((change) =>
        change.events.map((fields) =>
          schoolEventWrite(db, userId, { ...fields, startAt: new Date(fields.startAt) }),
        ),
      ),
      ...changes.flatMap(({ paper }) =>
        paper
          ? [
              schoolTaskWrite(db, userId, {
                ...paper,
                deadline: paper.deadline ? new Date(paper.deadline) : null,
              }),
            ]
          : [],
      ),
      ...(removed.length
        ? [
            approval.kind === 'paper'
              ? db
                  .update(tasks)
                  .set({ missingFromSource: true })
                  .where(
                    and(
                      eq(tasks.userId, userId),
                      eq(tasks.source, 'fudan'),
                      inArray(tasks.externalId, removed),
                      eq(tasks.userModified, false),
                      isNull(tasks.deletedAt),
                    ),
                  )
              : db
                  .update(events)
                  .set({ missingFromSource: true })
                  .where(
                    and(
                      eq(events.userId, userId),
                      eq(events.source, 'fudan'),
                      inArray(events.externalId, removed),
                      eq(events.userModified, false),
                      isNull(events.deletedAt),
                    ),
                  ),
          ]
        : []),
      db
        .update(semesters)
        .set({
          schoolSnapshot: sql`jsonb_set(${semesters.schoolSnapshot}, '{approvals}', (
          select coalesce(jsonb_agg(entry), '[]'::jsonb)
          from jsonb_array_elements(${semesters.schoolSnapshot}->'approvals') entry
          where entry->>'id' <> ${card.id}
        ))`,
        })
        .where(owned),
    ]
    return {
      guard: sql`exists (select 1 from semesters where ${owned}
        and school_snapshot->'approvals' @> ${JSON.stringify([{ id: card.id }])}::jsonb)`,
      writes,
    }
  }
}
