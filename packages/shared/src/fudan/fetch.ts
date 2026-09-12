import { FudanParseError } from './errors.js'
import { authenticate, type FudanSession, type FudanSessionOptions } from './auth.js'
import { parsePrintData } from './parse/print-data.js'
import { parseExamArrange } from './parse/exam.js'
import { parseSemesters } from './parse/semesters.js'
import type { FudanCourse, FudanExam, FudanSemester } from './types.js'

/**
 * 教务数据的 HTTP 抓取层。
 *
 * ⛔ **本文件只允许被服务端 import。**
 *
 * 理由：它用 `fetch` + `AbortSignal.timeout`，且抓的是内网感的教务地址。
 * `parse/**` 与 `../recurrence/**` 都能在浏览器 / React Native 里跑，
 * 但这一层不能 —— 会被打进客户端 bundle，也会把凭据带到客户端。
 *
 * 实现方式：`packages/shared/src/fudan/index.ts` **不 re-export 本文件**，
 * 服务端从 `@tm/shared/fudan/fetch` 单独导入。所以这里没有加 `server-only`
 * 这类额外依赖（依赖越少，三端解析图越简单），而靠导出边界约束。
 *
 * ⚠️ **TLS 校验绝不关闭。** 本文件里没有、也不允许出现
 * `rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0` 这类开关。
 *
 * ⚠️ **本文件尚未对真实服务器验证过**（无真实凭据）。所有 URL 与参数取自
 * 旧项目 `fudan_service.py`，真实联调时要逐个核对。
 */

export interface FudanFetchResult {
  /** 学期列表（用于把「第几周」换算成日期） */
  semesters: FudanSemester[]
  /** 当前学期（课表页会告诉我们哪一个 id 是当前学期） */
  currentSemesterId: string | null
  /** 课程（已归并） */
  courses: FudanCourse[]
  /** 考试安排 */
  exams: FudanExam[]
}

/**
 * 一次完整的教务抓取：认证 → 取学期日期 → 取课表 → 取考试安排。
 *
 * **失败语义（重要）**：本函数是「全成功或抛出」——
 * 它**不做**「课表拿到了、考试没拿到就返回半个结果」这种事。
 * 部分失败必须由调用方显式建模（写 `ingest_failures` + `job_runs.status='partial'`），
 * 而不是由这里悄悄吞掉一半。理由见 `docs/数据一致性与任务可靠性设计.md` §一 规则 4。
 *
 * @throws {FudanAuthError} 认证失败或会话失效
 * @throws {FudanFetchError} 网络或服务端失败
 * @throws {FudanParseError} 页面结构与预期不符
 * @throws {FudanValidationError} 数据不合理
 */
export async function fetchFudanData(options: FudanSessionOptions): Promise<FudanFetchResult> {
  const session = await authenticate(options)
  return fetchWithSession(session)
}

/**
 * 已认证会话上的抓取 —— 便于「认证一次、抓多份数据」，
 * 也便于在测试里注入一个假会话。
 */
export async function fetchWithSession(session: FudanSession): Promise<FudanFetchResult> {
  const endpoints = session.endpoints

  // ── 学期日期：从课表页内嵌的 `var semesters` 取 ───────────────────────────
  const courseTableHtml = await session.fetchText(endpoints.courseTable, '取课表页（学期日期）')
  const semesters = parseSemesters(courseTableHtml)
  const currentSemesterId = extractCurrentSemesterId(courseTableHtml)

  // ── 课表数据 ─────────────────────────────────────────────────────────────
  const printDataRaw = await session.fetchText(endpoints.printData, '取课表数据（print-data）')

  let courses: FudanCourse[]
  try {
    courses = parsePrintData(printDataRaw)
  } catch (cause) {
    // 不吞：原样抛出，但补上「这是哪一步」的定位信息，
    // 免得调用方分不清是学期日期那步还是课表那步出的问题。
    throw annotate(cause, '取课表数据（print-data）')
  }

  // ── 考试安排 ─────────────────────────────────────────────────────────────
  const examHtml = await session.fetchText(endpoints.examArrange, '取考试安排页')

  let exams: FudanExam[]
  try {
    exams = parseExamArrange(examHtml)
  } catch (cause) {
    throw annotate(cause, '取考试安排页')
  }

  return { semesters, currentSemesterId, courses, exams }
}

/** 给错误补上「哪一步」的定位信息，同时保留原始类型与字段 */
function annotate(cause: unknown, step: string): unknown {
  if (cause instanceof FudanParseError) {
    return new FudanParseError(`${step}：${cause.message}`, {
      actual: cause.actual,
      expected: cause.expected,
      itemRef: cause.itemRef,
      source: cause.source,
      cause,
    })
  }
  return cause
}

/**
 * 从课表页里读出「当前学期 id」。
 *
 * 页面上是 `var currentSemesterId = '…'`。读不到返回 `null` ——
 * 调用方可以退化成「取第一个学期」，但那**必须由调用方显式决定**，
 * 不能在这里悄悄替它选一个。
 */
export function extractCurrentSemesterId(html: string): string | null {
  const match = /var\s+currentSemesterId\s*=\s*['"]([^'"]+)['"]/.exec(html)
  return match?.[1] ?? null
}
