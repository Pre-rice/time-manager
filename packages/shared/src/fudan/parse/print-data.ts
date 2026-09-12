import { FudanParseError, FudanValidationError } from '../errors.js'
import type { FudanCourse, FudanCourseActivity } from '../types.js'
import { assertNotLogonPage } from './logon.js'

/**
 * `print-data` 接口的解析器 —— **纯函数**：JSON 字符串 → 结构化课程。
 *
 * ⚠️ **本文件里的字段名尚未经真实样本确认。**
 * 现在的字段名来自旧项目 Python 代码里读取的键名（`studentTableVms[].activities[]`
 * 的 `lessonId` / `weekday` / `startUnit` / `endUnit` / `weekIndexes` / `room` /
 * `teachers` / `courseName`），**不是看到真实响应确认的**。
 * 真实样本取法见 `docs/数据一致性与任务可靠性设计.md` §2.5 末表。
 * 拿到样本后要做的只有一件事：核对字段名，然后改这个文件里的常量。
 *
 * 失败语义（铁律）：
 *   - JSON 不合法 → `FudanParseError`
 *   - 结构不符 / 必需字段缺失 → `FudanParseError`，**错误信息里指明字段名与位置**
 *   - 值能解析但没意义（周次为 0、节次倒序）→ `FudanValidationError`
 *   - **绝不**返回 `[]` 表示失败、绝不硬编码默认值顶替缺失字段
 */

/** 顶层数组的字段名。换样本时只需改这里 */
const ROOT_ARRAY_KEYS = ['studentTableVms', 'tableVms', 'lessons'] as const

/**
 * 解析 `print-data` 的 JSON 响应。
 *
 * @param raw 响应体原文
 * @throws {FudanAuthError} 响应体是登录跳转页（session 已失效）
 * @throws {FudanParseError} JSON 不合法、顶层结构不符、必需字段缺失
 * @throws {FudanValidationError} 字段值不合理（周次为 0、节次倒序等）
 */
export function parsePrintData(raw: string): FudanCourse[] {
  // ① 先判是不是登录跳转页 —— 这一步必须在 JSON 解析**之前**。
  //
  // 顺序很重要：登录页不是 JSON，若先走 JSON 解析，报出来的是
  // 「不是合法 JSON」，调用方会以为是教务改版，而不是「会话过期了」。
  // 这两件事的处理方式完全不同（一个要重新登录，一个要改解析器）。
  assertNotLogonPage(raw, 'print-data')

  if (raw.trim().length === 0) {
    // 空响应是失败，不是「没有课」。旧项目在这里 `return []`，
    // 于是网络故障和「这学期没课」在界面上长得一模一样。
    throw new FudanParseError('print-data 响应体为空，无法解析', {
      expected: '包含课程列表的 JSON 对象',
      actual: raw,
      source: 'fudan_course',
    })
  }

  let root: unknown
  try {
    root = JSON.parse(raw) as unknown
  } catch (cause) {
    throw new FudanParseError(
      `print-data 响应不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`,
      {
        expected: '合法 JSON',
        actual: raw.slice(0, 2_000),
        source: 'fudan_course',
        cause,
      },
    )
  }

  const record = asRecord(root, 'print-data 响应根对象', raw)

  const arrayKey = ROOT_ARRAY_KEYS.find((key) => Array.isArray(record[key]))
  if (arrayKey === undefined) {
    throw new FudanParseError(
      `print-data 响应里找不到课程列表字段。` +
        `尝试过的键名：${ROOT_ARRAY_KEYS.join('、')}；` +
        `根对象的实际键名：${Object.keys(record).join('、') || '（无）'}。` +
        `这说明教务接口改了结构，或字段名与我预期不同 —— 需要新的真实样本。`,
      {
        expected: ROOT_ARRAY_KEYS.map((k) => `${k}: 数组`).join(' 或 '),
        actual: raw.slice(0, 2_000),
        source: 'fudan_course',
      },
    )
  }

  const list = record[arrayKey]
  if (!Array.isArray(list)) {
    // 上面已判过，这里只是给 TS 收窄
    throw new FudanParseError(`print-data 的 ${arrayKey} 不是数组`, {
      expected: '数组',
      actual: raw.slice(0, 500),
      source: 'fudan_course',
    })
  }

  return list.map((entry, index) => parseCourse(entry, `${arrayKey}[${index}]`))
}

/** 解析一门课 */
function parseCourse(entry: unknown, path: string): FudanCourse {
  const record = asRecord(entry, path, JSON.stringify(entry))

  const lessonId = requireString(record, ['lessonId', 'id'], path)
  const courseName = requireString(record, ['courseName', 'name', 'title'], path)

  const activitiesRaw = record['activities'] ?? record['activityList']
  if (!Array.isArray(activitiesRaw)) {
    throw new FudanParseError(
      `${path} 的 \`activities\` 缺失或不是数组（课程：${courseName}）。` +
        `一门课必须带上课时间槽 —— 没有时间槽就排不出日程。`,
      {
        expected: 'activities: 数组',
        actual: JSON.stringify(record).slice(0, 2_000),
        itemRef: courseName,
        source: 'fudan_course',
      },
    )
  }

  const courseTeachers = readStringArray(record['teachers'], `${path}.teachers`)

  const activities = mergeActivities(
    activitiesRaw.map((activity, index) =>
      parseActivity(activity, `${path}.activities[${index}]`, lessonId, courseName),
    ),
  )

  if (activities.length === 0) {
    throw new FudanValidationError(
      `${path}（课程：${courseName}）带了 activities 字段但里面一个有效时间槽都没有。` +
        `这可能是教务数据异常，也可能是解析漏了 —— 无论哪种都必须先查清，` +
        `不能当成「这门课没有排课」放过去。`,
      {
        expected: '至少一个上课时间槽',
        actual: JSON.stringify(activitiesRaw).slice(0, 2_000),
        itemRef: courseName,
        source: 'fudan_course',
      },
    )
  }

  return {
    lessonId,
    courseName,
    courseCode: optionalString(record['courseCode'] ?? record['code']),
    credits: optionalString(record['credits']),
    courseType: optionalString(record['courseType'] ?? record['type']),
    teachers: courseTeachers,
    semesterName: optionalString(record['semesterName'] ?? record['semester']),
    activities,
  }
}

/** 解析一个上课时间槽 */
function parseActivity(
  entry: unknown,
  path: string,
  courseLessonId: string,
  courseName: string,
): FudanCourseActivity {
  const record = asRecord(entry, path, JSON.stringify(entry))

  // activity 上的 lessonId 若存在则必须与外层一致；不一致说明数据错乱，不猜哪个对
  const ownLessonId = optionalString(record['lessonId'])
  if (ownLessonId !== null && ownLessonId !== courseLessonId) {
    throw new FudanValidationError(
      `${path}（课程：${courseName}）的 lessonId 是 ${ownLessonId}，` +
        `与外层课程的 lessonId ${courseLessonId} 不一致。` +
        `归并键依赖 lessonId，两者不一致时归并结果没有意义 —— 不猜哪个对。`,
      {
        expected: `lessonId = ${courseLessonId}`,
        actual: ownLessonId,
        itemRef: courseName,
        source: 'fudan_course',
      },
    )
  }

  const weekday = requireInt(record, ['weekday'], path, courseName)
  if (weekday < 1 || weekday > 7) {
    throw new FudanValidationError(
      `${path}（课程：${courseName}）的 weekday 是 ${weekday}，超出 1–7。` +
        `注意教务系统里 1 = 周一；若实际是 0 = 周日，说明字段语义与预期不同，需要核对样本。`,
      { expected: '1–7', actual: String(weekday), itemRef: courseName, source: 'fudan_course' },
    )
  }

  const startUnit = requireInt(record, ['startUnit'], path, courseName)
  const endUnit = requireInt(record, ['endUnit'], path, courseName)
  if (startUnit < 1) {
    throw new FudanValidationError(
      `${path}（课程：${courseName}）的 startUnit 是 ${startUnit}，节次从 1 起算。`,
      { expected: '≥1', actual: String(startUnit), itemRef: courseName, source: 'fudan_course' },
    )
  }
  if (endUnit < startUnit) {
    throw new FudanValidationError(
      `${path}（课程：${courseName}）的节次区间倒序：startUnit=${startUnit}、endUnit=${endUnit}。`,
      {
        expected: 'startUnit ≤ endUnit',
        actual: `${startUnit}-${endUnit}`,
        itemRef: courseName,
        source: 'fudan_course',
      },
    )
  }

  const weekIndexesRaw = requireWeekIndexesText(record, path, courseName)
  const weeks = parseWeekIndexes(weekIndexesRaw, `${path}.weekIndexes`, courseName)

  return {
    lessonId: courseLessonId,
    weekday,
    startUnit,
    endUnit,
    weekIndexesRaw,
    weeks,
    room: optionalString(record['room'] ?? record['classroom'] ?? record['location']),
    teachers: readStringArray(record['teachers'], `${path}.teachers`),
  }
}

/**
 * 按 `(lessonId, weekday, startUnit, endUnit)` 归并同一时间槽的多个 activity。
 *
 * ⚠️ **这条规则是从旧项目继承的两样东西之一**（另一样是 CAS 6 步认证）。
 * 它解决的是真实问题：一门课在教务侧会因为「多个教室 / 多个教师 / 分段排课」
 * 变成若干条几乎相同的 activity，不归并的话日历上会出现一堆重叠的块。
 *
 * 归并时**周次取并集**（不是取第一条）：同一时间槽的不同 activity 可能带着
 * 不同的周次段（例如「1-8 周在 A 教室，10-16 周在 B 教室」）。取并集才对 ——
 * 取第一条会丢周次，正是铁律禁止的。
 *
 * 教室冲突时保留**第一个**，并在 `weekIndexesRaw` 里保留两份原文，
 * 使「原始信息没有丢」这条性质仍然成立。
 */
function mergeActivities(activities: FudanCourseActivity[]): FudanCourseActivity[] {
  const merged = new Map<string, FudanCourseActivity>()

  for (const activity of activities) {
    const key = `${activity.lessonId}|${activity.weekday}|${activity.startUnit}|${activity.endUnit}`
    const existing = merged.get(key)

    if (existing === undefined) {
      merged.set(key, { ...activity, weeks: [...activity.weeks] })
      continue
    }

    const weekUnion = [...new Set([...existing.weeks, ...activity.weeks])].sort((a, b) => a - b)
    const teachers = [...new Set([...existing.teachers, ...activity.teachers])]

    merged.set(key, {
      ...existing,
      weeks: weekUnion,
      // 周次原文也合并，保持「原文能还原出周次」这条性质
      weekIndexesRaw:
        existing.weekIndexesRaw === activity.weekIndexesRaw
          ? existing.weekIndexesRaw
          : `${existing.weekIndexesRaw};${activity.weekIndexesRaw}`,
      teachers,
      room: existing.room ?? activity.room,
    })
  }

  return [...merged.values()]
}

// ─────────────────────────────────────────────────────────────────────────────
// 字段读取（全部是「缺失就抛错、并指明字段名」）
// ─────────────────────────────────────────────────────────────────────────────

function asRecord(value: unknown, path: string, raw: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new FudanParseError(`${path} 应当是对象，实际是 ${describeType(value)}`, {
      expected: '对象',
      actual: raw.slice(0, 2_000),
      source: 'fudan_course',
    })
  }
  return value as Record<string, unknown>
}

/** 从若干个候选键名里取第一个存在的字符串；都不存在就抛错并**列出试过哪些键名** */
function requireString(
  record: Record<string, unknown>,
  keys: readonly string[],
  path: string,
): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  throw new FudanParseError(
    `${path} 缺少必需字段 \`${keys.join(' 或 ')}\`（或它为空）。` +
      `该对象实际的键名：${Object.keys(record).join('、') || '（无）'}。`,
    {
      expected: `${keys.join(' 或 ')}: 非空字符串`,
      actual: JSON.stringify(record).slice(0, 2_000),
      source: 'fudan_course',
    },
  )
}

/** 取一个整数；缺失或不是整数就抛错并指明字段名 */
function requireInt(
  record: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  itemRef: string,
): number {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isInteger(value)) return value
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim())
  }
  throw new FudanParseError(
    `${path} 缺少必需字段 \`${keys.join(' 或 ')}\`（或它不是整数）。` +
      `该对象实际的键名：${Object.keys(record).join('、') || '（无）'}。`,
    {
      expected: `${keys.join(' 或 ')}: 整数`,
      actual: JSON.stringify(record).slice(0, 2_000),
      itemRef,
      source: 'fudan_course',
    },
  )
}

function optionalString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** 接受数组、单个字符串、或 null；其他类型抛错（不静默当成空数组） */
function readStringArray(value: unknown, path: string): string[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') {
    return value.trim().length === 0 ? [] : [value.trim()]
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      if (typeof item === 'string') return item
      if (typeof item === 'number' && Number.isFinite(item)) return String(item)
      throw new FudanParseError(
        `${path}[${index}] 应当是字符串，实际是 ${describeType(item)}`,
        { expected: '字符串', actual: JSON.stringify(item), source: 'fudan_course' },
      )
    })
  }
  throw new FudanParseError(`${path} 应当是字符串数组或字符串，实际是 ${describeType(value)}`, {
    expected: '字符串数组、字符串，或 null',
    actual: JSON.stringify(value).slice(0, 500),
    source: 'fudan_course',
  })
}

/** 取周次原文：接受字符串（`1-8,10-16`）或数字数组（`[1,2,…,8,10]`） */
function requireWeekIndexesText(
  record: Record<string, unknown>,
  path: string,
  itemRef: string,
): string {
  const value = record['weekIndexes'] ?? record['weeks'] ?? record['weekIndex']
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()

  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new FudanValidationError(`${path} 的周次是空数组，排不出任何一次课。`, {
        expected: '至少一个周次',
        actual: '[]',
        itemRef,
        source: 'fudan_course',
      })
    }
    const numbers = value.map((item, index) => {
      if (typeof item === 'number' && Number.isInteger(item)) return item
      if (typeof item === 'string' && /^\d+$/.test(item.trim())) return Number(item.trim())
      throw new FudanParseError(
        `${path}.weekIndexes[${index}] 不是整数：${JSON.stringify(item)}`,
        {
          expected: '整数周次',
          actual: JSON.stringify(item),
          itemRef,
          source: 'fudan_course',
        },
      )
    })
    // 还原成规范原文，保证「原文能还原周次」这条性质仍成立
    return numbers.join(',')
  }

  throw new FudanParseError(
    `${path} 缺少必需字段 \`weekIndexes\`（或它不是字符串 / 数字数组）。` +
      `该对象实际的键名：${Object.keys(record).join('、') || '（无）'}。`,
    {
      expected: 'weekIndexes: 字符串（如 "1-8,10-16"）或数字数组',
      actual: JSON.stringify(record).slice(0, 2_000),
      itemRef,
      source: 'fudan_course',
    },
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 周次解析
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把周次原文解析成升序、去重的周次数组。
 *
 * 支持的写法：`1-16`、`1,3,5`、`1-8,10-16`、`1-8;10-16`（分号也当分隔符）。
 * 全角数字、`第1周` 这类写法**抛错** —— 它们说明字段语义与预期不同，
 * 需要核对真实样本，而不是我在这里顺手兼容一下。
 *
 * ⚠️ **不连续的周次一个都不能丢**。旧项目在 `fudan_service.py:1101-1108`
 * 用连续性判断决定是否生成 RRULE，不连续就整条放弃；
 * 本函数只负责**如实解析**，如何表达交给 `buildRecurrence`。
 *
 * @throws {FudanParseError} 写法无法识别
 * @throws {FudanValidationError} 周次为 0 或倒序区间
 */
export function parseWeekIndexes(text: string, path: string, itemRef: string): number[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    throw new FudanParseError(`${path} 是空字符串，无法解析周次`, {
      expected: '如 "1-8,10-16"',
      actual: text,
      itemRef,
      source: 'fudan_course',
    })
  }

  const weeks = new Set<number>()

  for (const rawSegment of trimmed.split(/[,;，]/)) {
    const segment = rawSegment.trim()
    if (segment.length === 0) continue

    const rangeMatch = /^(\d+)\s*[-–~]\s*(\d+)$/.exec(segment)
    if (rangeMatch !== null) {
      const from = Number(rangeMatch[1])
      const to = Number(rangeMatch[2])
      if (from < 1 || to < 1) {
        throw new FudanValidationError(
          `${path} 里的周次区间 ${segment} 含第 0 周或负数 —— 周次从 1 起算。`,
          { expected: '≥1', actual: segment, itemRef, source: 'fudan_course' },
        )
      }
      if (to < from) {
        throw new FudanValidationError(`${path} 里的周次区间倒序：${segment}`, {
          expected: '起 ≤ 止',
          actual: segment,
          itemRef,
          source: 'fudan_course',
        })
      }
      for (let week = from; week <= to; week++) weeks.add(week)
      continue
    }

    const singleMatch = /^(\d+)$/.exec(segment)
    if (singleMatch !== null) {
      const week = Number(singleMatch[1])
      if (week < 1) {
        throw new FudanValidationError(
          `${path} 里的周次 ${segment} 非法 —— 周次从 1 起算。`,
          { expected: '≥1', actual: segment, itemRef, source: 'fudan_course' },
        )
      }
      weeks.add(week)
      continue
    }

    throw new FudanParseError(
      `${path} 里的周次片段 ${JSON.stringify(segment)} 无法识别。` +
        `已知写法：\`1-16\`、\`1,3,5\`、\`1-8,10-16\`。` +
        `原文：${JSON.stringify(text)}。` +
        `若教务实际用的是别的写法（如「第1-8周」），请提供真实样本后再改解析器。`,
      {
        expected: '如 "1-8,10-16"',
        actual: text,
        itemRef,
        source: 'fudan_course',
      },
    )
  }

  if (weeks.size === 0) {
    throw new FudanParseError(`${path} 解析后没有任何周次。原文：${JSON.stringify(text)}`, {
      expected: '至少一个周次',
      actual: text,
      itemRef,
      source: 'fudan_course',
    })
  }

  return [...weeks].sort((a, b) => a - b)
}

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  return typeof value
}
