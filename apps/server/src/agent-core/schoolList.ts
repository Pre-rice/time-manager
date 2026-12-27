import { isCompleted } from '@tm/shared/elearning'
import type { fetchWithElearningSession } from '@tm/shared/elearning/fetch'
import type { Book } from './durable'
import { matterId } from './submission'

type Period = { started: number; ended: number }
type Result = Awaited<ReturnType<typeof fetchWithElearningSession>>
export type ListReading = {
  owner: string
  termId: string
  started: number
  result: Promise<Result>
}
type Entry = {
  courseId: string
  assignmentId: string
  title: string
  due: number | null
  lock: number | null
  submitted: boolean | null
}
type List = Period & {
  courses: { id: string; name: string }[]
  restricted: number
  unassigned: number
  entries: Entry[]
}
export type SchoolList = { termId: string; latest: Period; complete?: List }

function listing(result: Result, termId: string, period: Period): List {
  const { courses, assignments, restricted, unassigned } = result
  const names = new Map(courses.map((c) => [c.id, c.name]))
  if (result.term?.id !== termId || courses.some((c) => c.term?.id !== termId))
    throw Error('清单学期不符')
  if (!courses.length || names.size !== courses.length) throw Error('课程清单为空或重复')
  const minute = (date: Date | null) => {
    if (date === null) return null
    if (!Number.isFinite(date.getTime())) throw Error('清单时限无效')
    return Math.floor(date.getTime() / 60000)
  }
  const seen = new Set<string>()
  const entries = assignments.map((a) => {
    const key = { courseId: a.courseId, assignmentId: a.id }
    const id = matterId(key)
    if (!names.has(a.courseId) || seen.has(id)) throw Error('作业重复或课程不在清单内')
    seen.add(id)
    const state = a.workflowState
    return {
      ...key,
      title: names.get(a.courseId) + ' · ' + a.title,
      due: minute(a.dueAt),
      lock: minute(a.lockAt),
      submitted: isCompleted(state) ? true : state === 'unsubmitted' ? false : null,
    }
  })
  return {
    ...period,
    restricted,
    unassigned,
    entries,
    courses: courses.map(({ id, name }) => ({ id, name })),
  }
}

// 失败只记时段，原始响应、会话和异常都不进存档。不能拿上学期的清单填本学期的空白。
export function saveList(termId: string, { started, ended }: Period, result: Result | null) {
  if (!termId.trim() || ![started, ended].every(Number.isSafeInteger) || started > ended)
    throw Error('清单范围或读取时段不符')
  const latest = { started, ended }
  const list = result?.term ? listing(result, termId, latest) : undefined
  return (book: Book) => {
    const prior = book.schoolList
    if (prior && prior.latest.started >= started) return false
    const complete = list ?? (prior?.termId === termId ? prior.complete : undefined)
    book.schoolList = { termId, latest, ...(complete && { complete }) }
    return true
  }
}

export function listCoverage(book: Book) {
  const scan = book.schoolList
  if (!scan) return
  const list = scan.complete
  const counts = new Map<string, number>()
  for (const { courseId } of list?.entries ?? [])
    counts.set(courseId, (counts.get(courseId) ?? 0) + 1)
  return {
    termId: scan.termId,
    failed: scan.latest.started !== list?.started,
    latest: scan.latest,
    complete: list && {
      started: list.started,
      ended: list.ended,
      courses: list.courses.map((c) => ({ ...c, count: counts.get(c.id) ?? 0 })),
      total: list.entries.length,
      restricted: list.restricted,
      unassigned: list.unassigned,
    },
  }
}
