import { FudanParseError } from './errors.js'
import { authenticate, type FudanSession, type FudanSessionOptions } from './auth.js'
import { parseCourseTablePage } from './parse/course-table-page.js'
import { parsePrintData } from './parse/print-data.js'
import { parseLessons } from './parse/lesson.js'
import type {
  FudanCourse,
  FudanExam,
  FudanPaper,
  FudanPeriod,
  FudanSemester,
  FudanUnscheduledExam,
} from './types.js'

/**
 * 教务数据的 HTTP 抓取层（2026-09-18 按真实服务器重写）。
 *
 * ⛔ **本文件只允许被服务端 import。**
 *
 * 理由：它用 `fetch` + `AbortSignal.timeout`，且带着会话 cookie。
 * `parse/**` 与 `time.ts` 都能在浏览器 / React Native 里跑，这一层不能 ——
 * 会被打进客户端 bundle，也会把凭据链路带过去。
 * 实现方式：`packages/shared/src/fudan/index.ts` **不 re-export 本文件**。
 *
 * ⚠️ **TLS 校验绝不关闭**（同 `auth.ts`）。
 *
 * ## 一次抓取要请求的四个接口（实测）
 *
 * | 接口 | 给什么 |
 * |---|---|
 * | `GET /student/for-std/course-table` | HTML：学期列表、当前学期、`personId`、`studentIds` |
 * | `GET …/get-data?semesterId=&dataId=<personId>&bizTypeId=2` | `weekIndices`（教务自己的周次表） |
 * | `GET …/semester/<id>/print-data?semesterId=<id>&hasExperiment=true` | 课表事实源 + 节次作息表 |
 * | `GET …/getLesson?semesterId=&studentId=` | 考试事实源 + 学分/教师 |
 *
 * 教学门户（`ehall.fudan.edu.cn/jxmh`）**不需要** —— 它只是入口，数据全在教务域上。
 */

export interface FudanFetchResult {
  /** 全部学期（教务页里给的列表） */
  semesters: FudanSemester[]
  /** 课表页当前选中的学期 id */
  currentSemesterId: string | null
  /** 课程（按 `types.ts` 的归并规则整理过） */
  courses: FudanCourse[]
  /** 考试 */
  exams: FudanExam[]
  papers: FudanPaper[]
  /** 有考试时间但不足以建成日程的定时考试，由服务端写成失败条目。 */
  unscheduledExams: FudanUnscheduledExam[]
  /** 教务自己的节次作息表（换算与校验都用它） */
  periods: FudanPeriod[]
  /** 两个来源分别保留失败。失败来源的数组不能用来判定条目消失。 */
  sourceErrors?: Partial<Record<'courses' | 'assessments', { cause: unknown }>>
  /** 定时抓取明确请求的范围。null 表示仅查过学期页。 */
  selection?: FudanFetchSelection | null
}

export interface FudanFetchSelection {
  semesterId: string
  courses: boolean
  assessments: boolean
}

type SelectSources = (semesters: readonly FudanSemester[]) => Promise<FudanFetchSelection | null>

/** 一次完整的抓取：认证 → 取课表页 → 取周次表 → 取课表 → 取考试安排 */
export async function fetchFudanData(
  options: FudanSessionOptions,
  select?: SelectSources,
): Promise<FudanFetchResult> {
  const session = await authenticate(options)
  return fetchWithSession(session, select)
}

/**
 * 已认证会话上的抓取 —— 便于「认证一次、抓多份数据」，也便于测试注入假会话。
 *
 * 先取得共同的学期和身份，再独立读取课表和考核。调用方必须核对每个来源的失败。
 */
export async function fetchWithSession(
  session: FudanSession,
  select?: SelectSources,
): Promise<FudanFetchResult> {
  const base = session.target.baseUrl

  // ── ① 课表页：学期列表、当前学期、personId、studentIds ────────────────────
  const pageHtml = session.probeText ?? await session.fetchText(session.target.probeUrl, '取课表页（学期与身份）')
  const page = parseCourseTablePage(pageHtml)
  const selection = select ? await select(page.semesters) : undefined
  const semesterId = selection?.semesterId ?? page.currentSemesterId
  const studentId = page.studentIds[0]
  const [courseResult, assessmentResult] = await Promise.allSettled([
    (async () => {
      if (selection === null || selection?.courses === false) return null
      const dataRaw = await session.fetchJson(
        `${base}/student/for-std/course-table/get-data` +
          `?semesterId=${encodeURIComponent(semesterId)}` +
          `&dataId=${encodeURIComponent(page.personId)}&bizTypeId=2`,
        '取周次表（get-data）',
      )
      const weekCount = weekCountOf(dataRaw, pageHtml)
      const printRaw = await session.fetchText(
        `${base}/student/for-std/course-table/semester/${encodeURIComponent(semesterId)}/print-data` +
          `?semesterId=${encodeURIComponent(semesterId)}&hasExperiment=true`,
        '取课表数据（print-data）',
      )
      return { ...parsePrintData(printRaw), weekCount }
    })(),
    (async () => {
      if (selection === null || selection?.assessments === false) return null
      if (studentId === undefined)
        throw new FudanParseError('课表页没有给出学生 id，取不了考试数据', {
          expected: '至少一个 studentId',
          actual: pageHtml.slice(-1_000),
        })
      const lessonRaw = await session.fetchJson(
        `${base}/student/for-std/course-table/getLesson` +
          `?semesterId=${encodeURIComponent(semesterId)}&studentId=${encodeURIComponent(studentId)}`,
        '取考试安排（getLesson）',
      )
      return parseLessons(JSON.stringify(lessonRaw))
    })(),
  ])
  const { courses, periods, weekCount } =
    (courseResult.status === 'fulfilled' && courseResult.value) ||
    { courses: [], periods: [], weekCount: null }
  const assessments = assessmentResult.status === 'fulfilled' ? assessmentResult.value : null

  // ── 合并：学分与教师来自考试那个接口，学期名来自课表页的学期列表 ──────────
  const semesterName = page.semesters.find((semester) => semester.id === semesterId)?.name ?? null

  for (const course of courses) {
    course.semesterName = semesterName
    const enrichment = assessments?.enrichments.get(course.lessonId)
    if (enrichment === undefined) continue
    course.credits = enrichment.credits
    for (const teacher of enrichment.teachers) {
      if (!course.teachers.includes(teacher)) course.teachers.push(teacher)
    }
  }

  const semesters: FudanSemester[] = page.semesters.map((semester) =>
    semester.id === semesterId ? { ...semester, weekCount } : semester,
  )

  return {
    semesters,
    currentSemesterId: semesterId,
    courses,
    exams: assessments?.exams ?? [],
    papers: assessments?.papers ?? [],
    unscheduledExams: assessments?.unscheduled ?? [],
    periods,
    ...(selection !== undefined && { selection }),
    sourceErrors: {
      ...(courseResult.status === 'rejected' && { courses: { cause: courseResult.reason } }),
      ...(assessmentResult.status === 'rejected' && { assessments: { cause: assessmentResult.reason } }),
    },
  }
}

/**
 * 从 `get-data` 的返回里取总周数（`weekIndices` 的最大值）。
 *
 * ⚠️ **这是教务自己的周次表**，不是我们算的。它用来校验课程周次有没有越界
 * （越界说明学期起始日取错了 —— 旧项目正是这么错的）。
 * 表是空的就返回 `null`（那就不做上界校验），**不猜一个数**。
 */
function weekCountOf(raw: unknown, evidence: string): number | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new FudanParseError('`get-data` 返回的不是对象', {
      expected: '{weekIndices: number[], currentWeek: number}',
      actual: JSON.stringify(raw)?.slice(0, 500) ?? '（无法序列化）',
    })
  }

  const indices = (raw as Record<string, unknown>)['weekIndices']
  if (!Array.isArray(indices)) {
    throw new FudanParseError('`get-data` 里没有 `weekIndices` 数组', {
      expected: 'weekIndices 数组',
      actual: JSON.stringify(raw).slice(0, 1_000),
    })
  }

  const weeks = indices.filter((value): value is number => typeof value === 'number')
  if (weeks.length === 0) {
    // 一门课都没有的学期确实可能是空表 —— 这里不报错，但也**不编**一个周数
    void evidence
    return null
  }
  return Math.max(...weeks)
}
