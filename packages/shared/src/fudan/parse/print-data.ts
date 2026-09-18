import { FudanParseError } from '../errors.js'
import type { FudanCourse, FudanCourseActivity, FudanPeriod } from '../types.js'

/**
 * `print-data` 解析器 —— 课表的事实源。
 *
 * 地址：`GET /student/for-std/course-table/semester/<学期 id>/print-data?semesterId=<id>&hasExperiment=true`
 * 实测样本：`__fixtures__/print-data.json`（2026-09-18 抓的真响应，已脱敏）
 *
 * 返回两样东西：
 *   - `courses`：按 `types.ts` 的归并规则整理好的课程与时间槽
 *   - `periods`：**教务自己的节次作息表**（`timeTableLayout.courseUnitList`）
 *
 * ⚠️ 节次表为什么从数据里读、不再硬编码：见 `types.ts` 的 `FudanPeriod`。
 * 旧实现硬编码的表第 4、5、9、10 节是错的。
 */
export interface ParsedPrintData {
  courses: FudanCourse[]
  periods: FudanPeriod[]
}

export function parsePrintData(raw: string): ParsedPrintData {
  const root = asRecord(parseJson(raw, 'print-data'), 'print-data 根节点')

  const tables = root['studentTableVms']
  if (!Array.isArray(tables) || tables.length === 0) {
    throw new FudanParseError(
      '`print-data` 里没有 `studentTableVms`（或它是空的）—— 拿不到课表，' +
        '不把「没有数据」当成「这学期没课」。',
      { expected: '非空的 studentTableVms 数组', actual: raw.slice(0, 1_000) },
    )
  }

  const periods = parsePeriods(tables)
  const merged = new Map<string, FudanCourseActivity>()
  const courseMeta = new Map<string, { courseName: string; courseCode: string | null }>()

  for (const [index, table] of tables.entries()) {
    const record = asRecord(table, `studentTableVms[${index}]`)
    const activities = record['activities']
    if (!Array.isArray(activities)) {
      throw new FudanParseError(`studentTableVms[${index}].activities 不是数组`, {
        expected: '数组',
        actual: JSON.stringify(record['activities'])?.slice(0, 300) ?? '（缺字段）',
      })
    }

    for (const [activityIndex, activity] of activities.entries()) {
      const where = `studentTableVms[${index}].activities[${activityIndex}]`
      const parsed = parseActivity(asRecord(activity, where), where)

      courseMeta.set(parsed.lessonId, {
        courseName: parsed.courseName,
        courseCode: parsed.courseCode,
      })

      // ── 归并（见 types.ts 的说明 / 设计文档 D4）─────────────────────────
      // 键里**必须含周次**：真实数据里同一门课、同一槽位、不同周次是不同的事
      // （思想道德与法治在周二 11-13 节有三条，周次分别是单周、4/8/12/15、6/9/13）。
      const key = [
        parsed.activity.lessonId,
        parsed.activity.weekday,
        parsed.activity.startUnit,
        parsed.activity.endUnit,
        parsed.activity.weeks.join(','),
      ].join('|')

      const existing = merged.get(key)
      if (existing === undefined) {
        merged.set(key, parsed.activity)
        continue
      }

      // 同一槽位、同一周次、**两个教室**：教室合并，其余必须一致
      for (const room of parsed.activity.rooms) {
        if (!existing.rooms.includes(room)) existing.rooms.push(room)
      }
      for (const teacher of parsed.activity.teachers) {
        if (!existing.teachers.includes(teacher)) existing.teachers.push(teacher)
      }
      if (
        existing.startWallClock !== parsed.activity.startWallClock ||
        existing.endWallClock !== parsed.activity.endWallClock
      ) {
        throw new FudanParseError(
          `${where}：同一门课同一槽位的两条记录，上课时刻却不一样` +
            `（${String(existing.startWallClock)}–${String(existing.endWallClock)} vs ` +
            `${String(parsed.activity.startWallClock)}–${String(parsed.activity.endWallClock)}）` +
            `—— 不替它挑一个。`,
          {
            expected: `${String(existing.startWallClock)}–${String(existing.endWallClock)}`,
            actual: `${String(parsed.activity.startWallClock)}–${String(parsed.activity.endWallClock)}`,
            itemRef: parsed.courseName,
          },
        )
      }
    }
  }

  const courses = buildCourses(merged, courseMeta)

  if (courses.length === 0) {
    throw new FudanParseError(
      '`print-data` 解析完一门课都没有。**不把它当成「这学期没课」** —— ' +
        '要么你确实没有课，要么数据结构变了，需要人看一眼。',
      { expected: '至少一门课', actual: raw.slice(0, 1_000) },
    )
  }

  return { courses, periods }
}

/** 按 lessonId 归拢 activity（顺序稳定，便于测试与幂等对比） */
function buildCourses(
  merged: Map<string, FudanCourseActivity>,
  meta: Map<string, { courseName: string; courseCode: string | null }>,
): FudanCourse[] {
  const byLesson = new Map<string, FudanCourseActivity[]>()
  for (const activity of merged.values()) {
    const list = byLesson.get(activity.lessonId)
    if (list === undefined) byLesson.set(activity.lessonId, [activity])
    else list.push(activity)
  }

  const courses: FudanCourse[] = []
  for (const [lessonId, activities] of byLesson) {
    const info = meta.get(lessonId)
    if (info === undefined) continue

    activities.sort(compareActivities)
    const teachers: string[] = []
    for (const activity of activities) {
      for (const teacher of activity.teachers) {
        if (!teachers.includes(teacher)) teachers.push(teacher)
      }
    }

    courses.push({
      lessonId,
      courseName: info.courseName,
      courseCode: info.courseCode,
      // 学分/课程性质要等 `getLesson` 的数据补全，见 fetch.ts
      credits: null,
      courseType: null,
      teachers,
      semesterName: null,
      activities,
    })
  }

  courses.sort((a, b) =>
    a.courseName === b.courseName
      ? a.lessonId.localeCompare(b.lessonId)
      : a.courseName.localeCompare(b.courseName, 'zh-Hans-CN'),
  )
  return courses
}

function compareActivities(a: FudanCourseActivity, b: FudanCourseActivity): number {
  return (
    a.weekday - b.weekday ||
    a.startUnit - b.startUnit ||
    a.endUnit - b.endUnit ||
    (a.weeks[0] ?? 0) - (b.weeks[0] ?? 0) ||
    a.weeks.length - b.weeks.length
  )
}

interface ParsedActivity {
  lessonId: string
  courseName: string
  courseCode: string | null
  activity: FudanCourseActivity
}

function parseActivity(record: Record<string, unknown>, where: string): ParsedActivity {
  const lessonId = requireId(record['lessonId'], `${where}.lessonId`)
  const courseName = requireText(record['courseName'], `${where}.courseName`)
  const courseCode = optionalText(record['courseCode'])

  const weekday = requireInteger(record['weekday'], `${where}.weekday`)
  if (weekday < 1 || weekday > 7) {
    throw new FudanParseError(`${where}.weekday 不在 1–7（实为 ${weekday}）`, {
      expected: '1–7',
      actual: String(weekday),
      itemRef: courseName,
    })
  }

  const startUnit = requireInteger(record['startUnit'], `${where}.startUnit`)
  const endUnit = requireInteger(record['endUnit'], `${where}.endUnit`)
  if (startUnit < 1 || endUnit < startUnit) {
    throw new FudanParseError(
      `${where} 的节次区间不合法（startUnit=${startUnit}、endUnit=${endUnit}）`,
      {
        expected: '1 ≤ startUnit ≤ endUnit',
        actual: `${startUnit}-${endUnit}`,
        itemRef: courseName,
      },
    )
  }

  const { weeks, raw: weekIndexesRaw } = resolveWeeks(record, where, courseName)

  const room = optionalText(record['room'])
  const rooms = room === null ? [] : [room]

  const teachersRaw = record['teachers']
  const teachers = Array.isArray(teachersRaw)
    ? teachersRaw.map((t) => optionalText(t)).filter((t): t is string => t !== null)
    : []

  return {
    lessonId,
    courseName,
    courseCode,
    activity: {
      lessonId,
      lessonCode: optionalText(record['lessonCode']),
      weekday,
      startUnit,
      endUnit,
      weekIndexesRaw,
      weeks,
      rooms,
      teachers,
      startWallClock: optionalWallClock(record['startTime'], `${where}.startTime`, courseName),
      endWallClock: optionalWallClock(record['endTime'], `${where}.endTime`, courseName),
    },
  }
}

/**
 * 周次：优先用教务展开好的 `weekIndexes`，并与 `weeksStr` **交叉核对**。
 *
 * 两者都在时**必须一致**：不一致说明我们对周次写法的理解有偏差，
 * 那次课就可能排错 —— 所以报错，而不是挑一个用。
 */
function resolveWeeks(
  record: Record<string, unknown>,
  where: string,
  courseName: string,
): { weeks: number[]; raw: string } {
  const rawStr = optionalText(record['weeksStr'])
  const rawIndexes = record['weekIndexes']

  const fromIndexes =
    Array.isArray(rawIndexes) && rawIndexes.length > 0
      ? [
          ...new Set(
            rawIndexes.map((value) => {
              const unit = requireInteger(value, `${where}.weekIndexes[]`)
              if (unit < 1) {
                throw new FudanParseError(`${where}.weekIndexes 里出现了第 ${unit} 周`, {
                  expected: '≥1 的周次',
                  actual: String(unit),
                  itemRef: courseName,
                })
              }
              return unit
            }),
          ),
        ].sort((a, b) => a - b)
      : null

  const fromString = rawStr === null ? null : parseWeeksStr(rawStr, where, courseName)

  if (fromIndexes !== null && fromString !== null) {
    const same =
      fromIndexes.length === fromString.length &&
      fromIndexes.every((week, index) => week === fromString[index])
    if (!same) {
      throw new FudanParseError(
        `${where}：\`weeksStr\`（${rawStr}）与 \`weekIndexes\`（[${fromIndexes.join(',')}]）对不上 —— ` +
          `同一个星期两处说法不同，不能挑一个用。`,
        {
          expected: `[${fromIndexes.join(',')}]`,
          actual: `[${fromString.join(',')}]`,
          itemRef: courseName,
        },
      )
    }
  }

  const weeks = fromIndexes ?? fromString
  if (weeks === null || weeks.length === 0) {
    throw new FudanParseError(
      `${where} 既没有可用的 \`weekIndexes\`，也没有可解析的 \`weeksStr\` —— ` +
        `没有周次就排不出课，不生成一条「无时间的日程」顶替。`,
      {
        expected: 'weekIndexes 或 weeksStr',
        actual: JSON.stringify({ rawStr, rawIndexes }),
        itemRef: courseName,
      },
    )
  }

  return { weeks, raw: rawStr ?? weeks.join(',') }
}

/**
 * 解析教务的周次写法。2026-09-18 实测出现过这三种：
 *
 * | 形态 | 例子 |
 * |---|---|
 * | 连续 | `1~16` |
 * | 隔周 | `1~5(单),9~13(单)` |
 * | 离散 | `4,8,12,15`、`6,9,13` |
 *
 * `~` 与 `-` 都当作区间分隔符。
 */
export function parseWeeksStr(raw: string, where = 'weeksStr', itemRef?: string): number[] {
  const weeks = new Set<number>()

  for (const token of raw.split(',')) {
    const text = token.trim()
    if (text.length === 0) continue

    const range = /^(\d+)\s*[~-]\s*(\d+)\s*(?:\(([单双])\))?$/.exec(text)
    if (range !== null) {
      const from = Number(range[1])
      const to = Number(range[2])
      const parity = range[3] ?? null
      if (from < 1 || to < from) {
        throw new FudanParseError(`${where} 里的区间不合法：${text}`, {
          expected: '1 ≤ 起周 ≤ 止周',
          actual: text,
          itemRef: itemRef ?? null,
        })
      }
      for (let week = from; week <= to; week += 1) {
        if (parity === '单' && week % 2 === 0) continue
        if (parity === '双' && week % 2 === 1) continue
        weeks.add(week)
      }
      continue
    }

    const single = /^(\d+)\s*(?:\(([单双])\))?$/.exec(text)
    if (single !== null) {
      const week = Number(single[1])
      if (week < 1) {
        throw new FudanParseError(`${where} 里出现了第 ${week} 周`, {
          expected: '≥1 的周次',
          actual: text,
          itemRef: itemRef ?? null,
        })
      }
      weeks.add(week)
      continue
    }

    throw new FudanParseError(
      `${where} 里有一段读不懂的周次写法：${JSON.stringify(text)}。` +
        `已知写法是「1~16」「1~5(单),9~13(单)」「4,8,12,15」这类 —— ` +
        `读不懂就报出来，不猜它指的是哪几周。`,
      { expected: '连续/隔周/离散三种写法之一', actual: raw, itemRef: itemRef ?? null },
    )
  }

  return [...weeks].sort((a, b) => a - b)
}

/** 教务自己的节次作息表：`timeTableLayout.courseUnitList` */
function parsePeriods(tables: unknown[]): FudanPeriod[] {
  const periods = new Map<number, FudanPeriod>()

  for (const [index, table] of tables.entries()) {
    const record = asRecord(table, `studentTableVms[${index}]`)
    const layout = record['timeTableLayout']
    if (layout === undefined || layout === null) continue

    const units = asRecord(layout, `studentTableVms[${index}].timeTableLayout`)['courseUnitList']
    if (!Array.isArray(units)) continue

    for (const unit of units) {
      const entry = asRecord(unit, `studentTableVms[${index}].timeTableLayout.courseUnitList[]`)
      const unitIndex = requireInteger(entry['indexNo'], 'courseUnitList[].indexNo')
      periods.set(unitIndex, {
        unit: unitIndex,
        startWallClock: hhmmToWallClock(entry['startTime'], `第 ${unitIndex} 节 startTime`),
        endWallClock: hhmmToWallClock(entry['endTime'], `第 ${unitIndex} 节 endTime`),
      })
    }
  }

  return [...periods.values()].sort((a, b) => a.unit - b.unit)
}

/** 教务把时刻写成 `800` / `1230` 这样的十进制数（就是 `08:00` / `12:30`） */
function hhmmToWallClock(value: unknown, context: string): string {
  const digits =
    typeof value === 'number' && Number.isInteger(value)
      ? String(value)
      : typeof value === 'string' && /^\d{3,4}$/.test(value.trim())
        ? value.trim()
        : null

  if (digits === null) {
    throw new FudanParseError(`${context} 不是 \`HHMM\` 形式的数字`, {
      expected: '如 800 / 1230',
      actual: JSON.stringify(value)?.slice(0, 100) ?? '（缺字段）',
    })
  }

  const padded = digits.padStart(4, '0')
  const hours = Number(padded.slice(0, 2))
  const minutes = Number(padded.slice(2, 4))
  if (hours > 23 || minutes > 59) {
    throw new FudanParseError(`${context} 不是合法时刻：${digits}`, {
      expected: '00:00 – 23:59',
      actual: digits,
    })
  }
  return `${padded.slice(0, 2)}:${padded.slice(2, 4)}`
}

/** 教务给的时刻是 `"8:00"` / `"15:25"`（位数不固定），统一成 `HH:MM` */
function optionalWallClock(value: unknown, context: string, itemRef: string): string | null {
  const text = optionalText(value)
  if (text === null) return null

  const match = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (match === null) {
    throw new FudanParseError(`${context} 不是 \`HH:MM\` 形式：${JSON.stringify(text)}`, {
      expected: 'HH:MM',
      actual: text,
      itemRef,
    })
  }
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) {
    throw new FudanParseError(`${context} 不是合法时刻：${text}`, {
      expected: '00:00 – 23:59',
      actual: text,
      itemRef,
    })
  }
  return `${String(hours).padStart(2, '0')}:${match[2]}`
}

function parseJson(raw: string, context: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (cause) {
    throw new FudanParseError(`${context} 不是合法 JSON`, {
      expected: 'JSON',
      actual: raw.slice(0, 1_000),
      cause,
    })
  }
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FudanParseError(`${context} 不是对象`, {
      expected: '对象',
      actual: JSON.stringify(value)?.slice(0, 300) ?? '（无法序列化）',
    })
  }
  return value as Record<string, unknown>
}

/** 教务把 id 写成数字，统一转字符串（避免 `527` 与 `"527"` 两种形态互不相等） */
function requireId(value: unknown, context: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.length > 0) return value
  throw new FudanParseError(`${context} 不是合法的 id`, {
    expected: '数字或非空字符串',
    actual: JSON.stringify(value)?.slice(0, 100) ?? '（缺字段）',
  })
}

function requireText(value: unknown, context: string): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  throw new FudanParseError(`${context} 不是非空字符串`, {
    expected: '非空字符串',
    actual: JSON.stringify(value)?.slice(0, 200) ?? '（缺字段）',
  })
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length === 0 ? null : text
}

function requireInteger(value: unknown, context: string): number {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  throw new FudanParseError(`${context} 不是整数`, {
    expected: '整数',
    actual: JSON.stringify(value)?.slice(0, 100) ?? '（缺字段）',
  })
}
