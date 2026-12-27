import { FudanFetchError, FudanParseError } from '../fudan/errors.js'
import {
  ELEARNING_TARGET,
  authenticate,
  type FudanServiceTarget,
  type FudanSession,
} from '../fudan/auth.js'
import { coursesOfTerm, matchCurrentTerm, parseAssignments, parseCourses } from './parse.js'
import type { ElearningAssignment, ElearningCourse, ElearningTerm } from './types.js'
export { authenticate, ELEARNING_TARGET, type FudanSession } from '../fudan/auth.js'

/**
 * eLearning（Canvas）的 HTTP 抓取层。
 *
 * ⛔ **只允许服务端 import**（`elearning/index.ts` 刻意不 re-export 本文件）。
 *
 * ## 鉴权：与教务**共用同一份凭据**
 *
 * 统一身份认证只认 `service` 参数，所以这里复用 `fudan/auth.ts` 的那套 9 步流程，
 * 只是把 `target` 换成 `ELEARNING_TARGET` —— **不用令牌、不用第二份密码**。
 * 2026-09-18 实测通过（拿到 Canvas 会话并成功调 `/api/v1/users/self`）。
 *
 * ## 只有两个接口
 *
 * | 接口 | 给什么 |
 * |---|---|
 * | `GET /api/v1/courses?include[]=term` | 课程列表（**含学期起止时间** —— 认当前学期就靠它） |
 * | `GET /api/v1/courses/:id/assignments?include[]=submission` | 作业：截止时间与**提交状态** |
 *
 * Canvas 的分页在响应头 `Link: rel="next"` 里，所以走 `session.fetchJsonPage()`；
 * **不跟分页会在超过一页（100 条）时静默少数据**。
 */

export interface ElearningFetchOptions {
  username: string
  password: string
  /**
   * 教务那边的**当前学期**（`startDate` / `endDate`，`YYYY-MM-DD`）。
   *
   * eLearning 靠**日期区间相交**认自己这边的学期 —— 两边名字写法不同
   * （Canvas 写「第一学期」、教务写「1学期」），按名字匹配会碎掉；
   * 学期换了这个判据照样成立（决策 D4）。
   */
  semester: { startDate: string; endDate: string }
  /** 覆盖目标系统（测试用；生产不传） */
  target?: FudanServiceTarget
  fetchImpl?: typeof fetch | null
  timeoutMs?: number
}

export interface ElearningFetchResult {
  /**
   * 命中的学期。**`null` 表示 eLearning 里没有与教务当前学期相交的学期** ——
   * 由调用方决定这是「还没建这个学期的课」还是「两边对不上」。
   */
  term: ElearningTerm | null
  /**
   * Canvas 里出现的**全部**学期（按 id 去重）。
   *
   * 命中失败时要把「那边到底有哪些学期」写进失败条目 ——
   * 铁律要求把原始内容交给人，而「没有匹配的学期」这句话本身不构成线索。
   */
  availableTerms: ElearningTerm[]
  /** 该学期下的课程 */
  courses: ElearningCourse[]
  /** 这些课程的作业（含已完成的，见决策 D2） */
  assignments: ElearningAssignment[]
}

/** 一次完整的 eLearning 抓取：认证 → 课程 → 作业 */
export async function fetchElearningData(
  options: ElearningFetchOptions,
): Promise<ElearningFetchResult> {
  const session = await authenticate({
    username: options.username,
    password: options.password,
    target: options.target ?? ELEARNING_TARGET,
    // `exactOptionalPropertyTypes` 开着：不能把 `undefined` 显式传进去，
    // 所以要按需展开（既有代码直接透传整个 options，这里多了一个 semester 字段，只能自己拼）
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
  return fetchWithElearningSession(session, options.semester)
}

/** 已认证会话上的抓取 —— 便于测试注入假会话 */
export async function fetchWithElearningSession(
  session: FudanSession,
  semester: { startDate: string; endDate: string },
): Promise<ElearningFetchResult & { restricted: number; unassigned: number }> {
  const base = session.target.baseUrl

  const rawCourses = await fetchAllPages(
    session,
    `${base}/api/v1/courses?include[]=term&per_page=100`,
    '取课程列表',
  )
  const courses = parseCourses(rawCourses)
  // 受限的壳没有学期信息，不能归在本学期，也不能解释成没有作业。
  const omitted = {
    restricted: rawCourses.length - courses.length,
    unassigned: courses.filter((c) => !c.term).length,
  }

  const availableTerms = [
    ...new Map(
      courses
        .map((course) => course.term)
        .filter((term): term is ElearningTerm => term !== null)
        .map((term) => [term.id, term] as const),
    ).values(),
  ]

  const term = matchCurrentTerm(courses, semester)
  if (term === null) return { term: null, availableTerms, courses: [], assignments: [], ...omitted }

  const current = coursesOfTerm(courses, term.id)
  const assignments: ElearningAssignment[] = []

  for (const course of current) {
    const raw = await fetchAllPages(
      session,
      `${base}/api/v1/courses/${encodeURIComponent(course.id)}/assignments?per_page=100&include[]=submission`,
      `取「${course.name}」的作业`,
    )
    assignments.push(
      ...parseAssignments(raw, {
        id: course.id,
        name: course.name,
        // ⚠️ 必须把教学班号一起传下去：标题要「只取课程名」就靠它把
        //    `CS99901.04 数据结构` 削成 `数据结构`
        lessonCode: course.lessonCode,
      }),
    )
  }

  return { term, availableTerms, courses: current, assignments, ...omitted }
}

/** 分页上限：正常一门课不会有 50 页（5000 条）作业，到了就是异常，停下来报错 */
const MAX_PAGES = 50

/** 跟完 `Link: rel="next"` 把一页页数组拼起来 */
async function fetchAllPages(
  session: FudanSession,
  url: string,
  context: string,
): Promise<unknown[]> {
  const items: unknown[] = []
  let next: string | null = url
  let pages = 0

  while (next !== null) {
    pages += 1
    if (pages > MAX_PAGES) {
      throw new FudanFetchError(`${context}：分页超过 ${MAX_PAGES} 页还没到底`, {
        itemRef: url,
        source: 'fudan_elearning',
      })
    }

    const page: { body: unknown; nextUrl: string | null } = await session.fetchJsonPage(
      next,
      context,
    )
    if (!Array.isArray(page.body)) {
      throw new FudanParseError(`${context}：返回的不是数组`, {
        expected: '数组',
        actual: JSON.stringify(page.body)?.slice(0, 500) ?? '（无法序列化）',
        source: 'fudan_elearning',
      })
    }

    items.push(...page.body)
    next = page.nextUrl
  }

  return items
}
