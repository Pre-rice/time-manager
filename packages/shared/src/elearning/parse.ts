import { FudanParseError } from '../fudan/errors.js'
import type { ElearningAssignment, ElearningCourse, ElearningTerm } from './types.js'

/**
 * eLearning（Canvas）响应的**纯函数解析层** —— 不碰网络、不碰数据库。
 *
 * 实测样本见 `__fixtures__/elearning-*.json`（2026-09-18 真响应，已脱敏）。
 * 失败一律抛 `FudanParseError` 且带原文，**不返回空数组表示失败**。
 */

const SOURCE = 'fudan_elearning' as const

/**
 * 解析课程列表。
 *
 * ⚠️ Canvas 对**不在可访问期内**的课程只回一个壳：
 * `{id, access_restricted_by_date: true}`，不含课程名称与学期。
 * 这种条目**跳过** —— 它本来就不该被同步，也不是错误，所以既不算失败也不报错。
 */
export function parseCourses(raw: unknown): ElearningCourse[] {
  const list = asArray(raw, '课程列表')
  const courses: ElearningCourse[] = []

  for (const [index, item] of list.entries()) {
    const record = asRecord(item, `courses[${index}]`)

    if (record['access_restricted_by_date'] === true) continue

    const name = optionalText(record['name'])
    if (name === null) {
      throw new FudanParseError(
        `courses[${index}] 没有名字，而且不是 access_restricted_by_date 那种壳 —— ` +
          `不拿 id 当课程名糊过去，请把这条原文交给人。`,
        {
          expected: '有 name 的课程对象',
          actual: JSON.stringify(record).slice(0, 500),
          source: SOURCE,
        },
      )
    }

    const courseCode = optionalText(record['course_code'])
    const rawTerm = record['term']
    const term =
      rawTerm === undefined || rawTerm === null
        ? null
        : parseTerm(asRecord(rawTerm, `courses[${index}].term`), `courses[${index}].term`)

    courses.push({
      id: requireId(record['id'], `courses[${index}].id`),
      name,
      courseCode,
      lessonCode: lessonCodeOf(courseCode),
      term,
    })
  }

  return courses
}

function parseTerm(record: Record<string, unknown>, where: string): ElearningTerm {
  return {
    id: requireId(record['id'], `${where}.id`),
    name: requireText(record['name'], `${where}.name`),
    startAt: optionalDate(record['start_at'], `${where}.start_at`),
    endAt: optionalDate(record['end_at'], `${where}.end_at`),
  }
}

/**
 * 从 `course_code` 里抠教学班号：`CS99901.04 数据结构` → `CS99901.04`。
 *
 * 抠不出**像教学班号**的样子就返回 `null`（不猜、不硬凑）。
 */
export function lessonCodeOf(courseCode: string | null): string | null {
  if (courseCode === null) return null
  const first = courseCode.trim().split(/\s+/)[0] ?? ''
  return /^[A-Za-z]{2,}\d+\.[0-9]+$/.test(first) ? first : null
}

/**
 * 解析某门课的作业列表。
 *
 * @param course 归属课程（id 与展示名）
 */
export function parseAssignments(
  raw: unknown,
  course: { id: string; name: string; lessonCode?: string | null },
): ElearningAssignment[] {
  const list = asArray(raw, `${course.name} 的作业列表`)
  const shortName = courseShortNameOf(course.name, course.lessonCode ?? null)

  return list.map((item, index) => {
    const where = `${course.name} 的作业[${index}]`
    const record = asRecord(item, where)

    const dueAt = optionalDate(record['due_at'], `${where}.due_at`)
    const lockAt = optionalDate(record['lock_at'], `${where}.lock_at`)
    const submission = isRecord(record['submission']) ? record['submission'] : {}
    const id = requireId(record['id'], `${where}.id`)
    // 部分响应省略关联编号。若明确给出，不能用请求路径覆盖相互矛盾的归属。
    for (const [field, value, expected] of [
      ['course_id', record['course_id'], course.id],
      ['submission.assignment_id', submission['assignment_id'], id],
    ] as const) {
      if (value === undefined) continue
      const actual = requireId(value, `${where}.${field}`)
      if (actual !== expected) {
        throw new FudanParseError(`${where}.${field} 与作业归属不符`, {
          source: SOURCE,
          expected,
          actual,
        })
      }
    }
    const workflowState = optionalText(submission['workflow_state'])

    return {
      id,
      courseId: course.id,
      courseName: course.name,
      courseShortName: shortName,
      title: requireText(record['name'], `${where}.name`),
      dueAt,
      lockAt,
      unlockAt: optionalDate(record['unlock_at'], `${where}.unlock_at`),
      deadline: deadlineOf(dueAt, lockAt),
      workflowState,
      completed: isCompleted(workflowState),
      htmlUrl: optionalText(record['html_url']),
      pointsPossible:
        typeof record['points_possible'] === 'number' ? record['points_possible'] : null,
      submissionTypes: Array.isArray(record['submission_types'])
        ? record['submission_types'].filter((value): value is string => typeof value === 'string')
        : [],
    }
  })
}

/**
 * `CS99901.04 数据结构` → `数据结构`（去掉教学班号前缀）。
 *
 * 抠不出班号、或去掉之后空了，就原样返回 —— **绝不返回空串**（那会让标题变成 `· Lab 2`）。
 */
export function courseShortNameOf(name: string, lessonCode: string | null): string {
  if (lessonCode === null) return name
  if (!name.startsWith(lessonCode)) return name
  const stripped = name.slice(lessonCode.length).trim()
  return stripped.length > 0 ? stripped : name
}

/**
 * 截止时间 = **应交时间优先，取不到才用最后可交时间**（决策 D3）。
 *
 * 依据：概率论与数理统计的两条习题 `due_at` 是 `null`、`lock_at` 有值；
 * 本学期 10 条作业里 8 条走 `due_at`、2 条走 `lock_at`、**0 条两者皆空**。
 */
export function deadlineOf(dueAt: Date | null, lockAt: Date | null): Date | null {
  return dueAt ?? lockAt
}

/** 完成判定（决策 D5）：`submitted` / `graded` 算完成，其余（含 `unsubmitted`）不算 */
export function isCompleted(workflowState: string | null): boolean {
  return workflowState === 'submitted' || workflowState === 'graded'
}

/**
 * 找出 Canvas 里对应「教务当前学期」的那个学期（决策 D4）。
 *
 * ⚠️ **不能按名字匹配**：Canvas 写 `2026-2027学年第一学期`，教务写 `2026-2027学年1学期`，
 * 两边措辞不一样，而且以后还可能再改。所以按**日期区间相交**判断 ——
 * 学期换了、两边措辞都变了，这个判据照样成立。
 *
 * 精度说明：教务给的是**业务日期**（`2026-09-06`），Canvas 给的是**时刻**
 * （`2026-08-22T16:00:00Z`）。学期以月计，差一天的边界不影响相交判断，
 * 所以这里直接按时刻比，不引入时区换算。
 *
 * @returns 命中的学期；**一个都没命中返回 `null`**（由调用方决定要不要报）；
 *          命中多个则抛错（有歧义就不挑）
 */
export function matchCurrentTerm(
  courses: readonly ElearningCourse[],
  semester: { startDate: string; endDate: string },
): ElearningTerm | null {
  const semesterStart = Date.parse(`${semester.startDate}T00:00:00Z`)
  const semesterEnd = Date.parse(`${semester.endDate}T23:59:59Z`)
  if (Number.isNaN(semesterStart) || Number.isNaN(semesterEnd)) {
    throw new FudanParseError(
      '教务给的学期起止日期不是 YYYY-MM-DD 形式，无法与 eLearning 的学期对齐',
      {
        expected: 'YYYY-MM-DD',
        actual: `${semester.startDate} ~ ${semester.endDate}`,
        source: SOURCE,
      },
    )
  }

  const terms = new Map<string, ElearningTerm>()
  for (const course of courses) {
    if (course.term !== null) terms.set(course.term.id, course.term)
  }

  const matched = [...terms.values()].filter((term) => {
    if (term.startAt === null || term.endAt === null) return false
    return term.startAt.getTime() <= semesterEnd && term.endAt.getTime() >= semesterStart
  })

  if (matched.length > 1) {
    throw new FudanParseError(
      `eLearning 里有 ${matched.length} 个学期都与教务当前学期` +
        `（${semester.startDate} ~ ${semester.endDate}）相交：` +
        `${matched.map((term) => `${term.id}=${term.name}`).join('、')} —— 有歧义就不替它挑一个。`,
      {
        expected: '恰好一个学期相交',
        actual: matched.map((term) => term.name).join('、'),
        source: SOURCE,
      },
    )
  }

  return matched[0] ?? null
}

/** 某个学期下的课程 */
export function coursesOfTerm(
  courses: readonly ElearningCourse[],
  termId: string,
): ElearningCourse[] {
  return courses.filter((course) => course.term?.id === termId)
}

// ─────────────────────────────────────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────────────────────────────────────

function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new FudanParseError(`${context} 不是数组`, {
      expected: '数组',
      actual: JSON.stringify(value)?.slice(0, 500) ?? '（无法序列化）',
      source: SOURCE,
    })
  }
  return value
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new FudanParseError(`${context} 不是对象`, {
      expected: '对象',
      actual: JSON.stringify(value)?.slice(0, 300) ?? '（无法序列化）',
      source: SOURCE,
    })
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireId(value: unknown, context: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.length > 0) return value
  throw new FudanParseError(`${context} 不是合法的 id`, {
    expected: '数字或非空字符串',
    actual: JSON.stringify(value)?.slice(0, 100) ?? '（缺字段）',
    source: SOURCE,
  })
}

function requireText(value: unknown, context: string): string {
  const text = optionalText(value)
  if (text !== null) return text
  throw new FudanParseError(`${context} 不是非空字符串`, {
    expected: '非空字符串',
    actual: JSON.stringify(value)?.slice(0, 200) ?? '（缺字段）',
    source: SOURCE,
  })
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length === 0 ? null : text
}

/** Canvas 的时间是 ISO 字符串；`null` 是合法值（老师没填），**非法格式则报错** */
function optionalDate(value: unknown, context: string): Date | null {
  const text = optionalText(value)
  if (text === null) return null
  const ms = Date.parse(text)
  if (Number.isNaN(ms)) {
    throw new FudanParseError(`${context} 不是合法时间：${JSON.stringify(text)}`, {
      expected: 'ISO 8601 时间',
      actual: text,
      source: SOURCE,
    })
  }
  return new Date(ms)
}
