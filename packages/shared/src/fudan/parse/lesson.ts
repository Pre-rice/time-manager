import { FudanParseError } from '../errors.js'
import { wallClockToUtc } from '../time.js'
import type { FudanExam, FudanPaper, FudanUnscheduledExam } from '../types.js'

/**
 * `getLesson` 解析器 —— 考试的事实源。
 *
 * 地址：`GET /student/for-std/course-table/getLesson?semesterId=<学期 id>&studentId=<学生 id>`
 *
 * 为什么考试用它、不用 `exam-arrange` 页（2026-09-18 实测）：
 *   - 课表页底部那张「考试信息」表的每一列（考试时间/论文提交截止时间、考试方式、
 *     备注…）与 `getLesson` 的返回**逐字一致**；
 *   - 而独立的 `exam-arrange` 页当时显示「暂无未结束的考试安排」，
 *     用它反而取不到本学期的考试。
 *
 * 实测样本：`__fixtures__/get-lesson.json`（2026-09-18 抓的真响应，已脱敏）
 */
export interface ParsedLessons {
  exams: FudanExam[]
  papers: FudanPaper[]
  /** 定时考试缺失开始或结束时间，由调用方记录失败。 */
  unscheduled: FudanUnscheduledExam[]
  /** `lessonId` → 学分与教师，供课程侧补全（`print-data` 不提供学分） */
  enrichments: Map<string, { credits: string | null; teachers: string[] }>
}

export function parseLessons(raw: string): ParsedLessons {
  const root = asRecord(parseJson(raw, 'getLesson'), 'getLesson 根节点')

  const lessons = root['lessons']
  if (!Array.isArray(lessons)) {
    throw new FudanParseError('`getLesson` 里没有 `lessons` 数组', {
      expected: 'lessons 数组',
      actual: raw.slice(0, 1_000),
    })
  }

  const teacherMap = asOptionalRecord(root['teacherMap'])

  const exams: FudanExam[] = []
  const papers: FudanPaper[] = []
  const unscheduled: FudanUnscheduledExam[] = []
  const enrichments = new Map<string, { credits: string | null; teachers: string[] }>()

  for (const [index, entry] of lessons.entries()) {
    const where = `lessons[${index}]`
    const lesson = asRecord(entry, where)

    const lessonId = requireId(lesson['id'], `${where}.id`)
    const course = asRecord(lesson['course'], `${where}.course`)
    const courseName = requireText(course['nameZh'], `${where}.course.nameZh`)
    const credits = optionalCredits(course['credits'])

    const teacher = optionalText(teacherMap[lessonId])
    const teachers = teacher === null ? [] : [teacher]
    if (enrichments.has(lessonId))
      throw new FudanParseError('考试来源返回了重复的教学班记录', {
        expected: '同一学期内每个教学班标识唯一',
        actual: lessonId,
        itemRef: courseName,
      })
    enrichments.set(lessonId, { credits, teachers })

    const startRaw = optionalText(lesson['examStartDate'])
    const endRaw = optionalText(lesson['examEndDate'])
    const examMode = optionalNestedText(lesson['examMode'], 'nameZh')
    const remark = optionalText(lesson['remark'])

    if (examMode === '论文') {
      const field = `${where}.examEndDate`
      const original = lesson['examEndDate']
      if (original != null && typeof original !== 'string') {
        throw new FudanParseError(`${field} 不是论文截止时间字符串`, {
          expected: 'YYYY-MM-DD HH:MM:SS 或空值',
          actual: JSON.stringify(original),
          itemRef: courseName,
        })
      }
      let deadline: Date | null = null
      if (endRaw !== null) {
        const { dateIso, wallClock } = splitDateTime(endRaw, field, courseName)
        deadline = wallClockToUtc(dateIso, wallClock, field)
      }
      papers.push({ lessonId, courseName, deadline, remark })
      continue
    }

    const evidence = JSON.stringify({
      examStartDate: lesson['examStartDate'] ?? null,
      examEndDate: lesson['examEndDate'] ?? null,
      examMode: examMode ?? null,
      remark: remark ?? null,
      credits: course['credits'] ?? null,
    })

    if (startRaw === null && endRaw === null) {
      // 这门课教务没给任何考试时间（纯慕课、体育免考等）——
      // 没有可建的东西，也谈不上失败。**这不是数据丢失。**
      continue
    }

    /*
     * 「考试方式：其他」= 这门课**没有统一考试**（体育考核、论文、慕课……）。
     * 实测：段位剑术二段、思想道德与法治都只给了一个 `examEndDate`（论文/作业提交截止），
     * 没有 `examStartDate`。
     *
     * 用户 2026-09-18 明确要求：**这类不建日程、也不许报失败** —— 它是正常状态，
     * 不是「抓取出了问题」。所以在这一步直接跳过，连 `unscheduled` 都不进。
     *
     * ⚠️ 但如果「其他」**两个时间都给全了**，说明教务确实给了考核时间窗，
     * 那就照常建（跳过才是丢数据）。所以这一条只在「缺开始时间」时生效。
     */
    if (startRaw === null && examMode === '其他') {
      continue
    }

    if (startRaw === null) {
      unscheduled.push({
        lessonId,
        courseName,
        startRaw,
        endRaw,
        reason:
          `教务只给了结束时间（${endRaw}）、没给开始时间，而考试方式是「${examMode ?? '未给'}」` +
          `（不是「其他」）。把它建成一条「某时刻开始的日程」等于替教务编一个开始时刻，所以这一条没有建，` +
          `并在这里报出来让人确认。`,
        actual: evidence,
      })
      continue
    }

    if (endRaw === null) {
      unscheduled.push({
        lessonId,
        courseName,
        startRaw,
        endRaw,
        reason: `教务只给了考试开始时间（${startRaw}），没给结束时间 —— 算不出时长，这一条没有建。`,
        actual: evidence,
      })
      continue
    }

    const start = splitDateTime(startRaw, `${where}.examStartDate`, courseName)
    const end = splitDateTime(endRaw, `${where}.examEndDate`, courseName)

    const startAt = wallClockToUtc(start.dateIso, start.wallClock, `${where}.examStartDate`)
    const endAt = wallClockToUtc(end.dateIso, end.wallClock, `${where}.examEndDate`)
    const durationMin = (endAt.getTime() - startAt.getTime()) / 60_000

    if (durationMin <= 0) {
      throw new FudanParseError(
        `${where}：考试结束时刻（${endRaw}）不晚于开始时刻（${startRaw}）—— ` +
          `不生成一条时长为负的日程，也不替它猜一个。`,
        { expected: '结束 > 开始', actual: `${startRaw} → ${endRaw}`, itemRef: courseName },
      )
    }

    exams.push({
      lessonId,
      title: `${courseName} 考试`,
      startAt,
      durationMin,
      // `getLesson` 不提供地点与座位号 —— 保持 null，不编造
      location: null,
      seat: null,
      teachers,
      dateRaw: start.dateIso,
      timeRangeRaw: `${start.wallClock}–${end.wallClock}`,
    })
  }

  return { exams, papers, unscheduled, enrichments }
}

/** `2027-01-05 13:00:00` → 日期与墙钟时刻 */
function splitDateTime(
  raw: string,
  context: string,
  itemRef: string,
): { dateIso: string; wallClock: string } {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw.trim())
  if (match === null) {
    throw new FudanParseError(
      `${context} 不是 YYYY-MM-DD HH:MM[:SS] 形式：${JSON.stringify(raw)}`,
      { expected: 'YYYY-MM-DD HH:MM:SS', actual: raw, itemRef },
    )
  }
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) {
    throw new FudanParseError(`${context} 不是合法时刻：${JSON.stringify(raw)}`, {
      expected: '00:00 – 23:59',
      actual: raw,
      itemRef,
    })
  }
  return {
    dateIso: match[1]!,
    wallClock: `${String(hours).padStart(2, '0')}:${match[3]}`,
  }
}

/** 学分：教务给的是数字（`3.0`）；`0.5` 这种也要原样保留，不做四舍五入 */
function optionalCredits(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function optionalNestedText(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null) return null
  return optionalText((value as Record<string, unknown>)[key])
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

function asOptionalRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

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
