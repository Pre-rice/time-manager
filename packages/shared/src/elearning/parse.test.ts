import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  courseShortNameOf,
  coursesOfTerm,
  deadlineOf,
  isCompleted,
  lessonCodeOf,
  matchCurrentTerm,
  parseAssignments,
  parseCourses,
} from './parse.js'
import { FudanParseError } from '../fudan/errors.js'

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), 'utf8')
}

const coursesRaw = JSON.parse(fixture('courses.json')) as unknown

/** 教务那边的当前学期（2026-09-06 ~ 2027-01-09），取自真实抓取 */
const CURRENT_SEMESTER = { startDate: '2026-09-06', endDate: '2027-01-09' }

describe('parseCourses', () => {
  it('跳过 Canvas 的「壳」课程（access_restricted_by_date）', () => {
    const courses = parseCourses(coursesRaw)
    expect(courses.some((course) => course.id === '90006')).toBe(false)
    expect(courses).toHaveLength(5)
  })

  it('抠出教学班号（与教务的 lessonCode 同一个东西）', () => {
    const courses = parseCourses(coursesRaw)
    expect(courses.find((c) => c.id === '900004')?.lessonCode).toBe('CS99901.04')
    expect(courses.find((c) => c.id === '900005')?.lessonCode).toBe('STAT99902.01')
    // 抠不出来就是 null，不硬凑
    expect(courses.find((c) => c.id === '900009')?.lessonCode).toBeNull()
  })

  it('学期带起止时间（这是「认当前学期」的依据）', () => {
    const courses = parseCourses(coursesRaw)
    const term = courses.find((c) => c.id === '900004')?.term
    expect(term?.id).toBe('30')
    expect(term?.name).toBe('2026-2027学年第一学期')
    expect(term?.startAt?.toISOString()).toBe('2026-08-22T16:00:00.000Z')
    expect(term?.endAt?.toISOString()).toBe('2027-01-16T16:00:00.000Z')
  })

  it('不是数组 → 抛错（不返回空数组表示失败）', () => {
    expect(() => parseCourses({})).toThrowError(/不是数组/)
  })

  it('没有名字又不是壳 → 抛错并把原文带出来', () => {
    expect(() => parseCourses([{ id: 1 }])).toThrowError(FudanParseError)
    expect(() => parseCourses([{ id: 1 }])).toThrowError(/没有名字/)
  })
})

describe('lessonCodeOf', () => {
  it('认得出教学班号，认不出就 null', () => {
    expect(lessonCodeOf('CS99901.04 数据结构')).toBe('CS99901.04')
    expect(lessonCodeOf('AIE999904.02 人工智能的编程基础 Fundamentals')).toBe('AIE999904.02')
    expect(lessonCodeOf('随便写的课名')).toBeNull()
    expect(lessonCodeOf(null)).toBeNull()
  })
})

describe('courseShortNameOf —— 标题里用的课程名', () => {
  it('去掉教学班号前缀', () => {
    expect(courseShortNameOf('CS99901.04 数据结构', 'CS99901.04')).toBe('数据结构')
    expect(courseShortNameOf('AIE410002.01 自然语言处理与大语言模型', 'AIE410002.01')).toBe(
      '自然语言处理与大语言模型',
    )
  })

  it('抠不出班号 / 名字里没有它 → 原样返回', () => {
    expect(courseShortNameOf('数据结构', null)).toBe('数据结构')
    expect(courseShortNameOf('数据结构', 'CS99901.04')).toBe('数据结构')
  })

  it('★ 去掉之后会变空 → 原样返回（绝不让标题变成「· Lab 2」）', () => {
    expect(courseShortNameOf('CS99901.04', 'CS99901.04')).toBe('CS99901.04')
  })
})

describe('parseAssignments —— 截止时间与完成状态', () => {
  const dataStructure = parseAssignments(JSON.parse(fixture('assignments-data-structure.json')), {
    id: '900004',
    name: 'CS99901.04 数据结构',
    lessonCode: 'CS99901.04',
  })
  const probability = parseAssignments(JSON.parse(fixture('assignments-probability.json')), {
    id: '900005',
    name: 'STAT99902.01 概率论与数理统计',
    lessonCode: 'STAT99902.01',
  })

  it('按课程和作业核对提交归属，跨课或错挂的记录不能混入整份清单', () => {
    const course = { id: '12', name: '写作' }
    const submission = { assignment_id: '34', workflow_state: 'submitted' }
    const row = { id: 34, course_id: 12, name: '论文', submission }
    expect(parseAssignments([row], course)[0]?.completed).toBe(true)
    const first = { id: 33, name: '开题' }
    expect(() => parseAssignments([first, { ...row, course_id: 13 }], course)).toThrow(
      FudanParseError,
    )
    const other = { ...row, submission: { ...submission, assignment_id: 33 } }
    expect(() => parseAssignments([first, other], course)).toThrow(FudanParseError)
  })

  it('★ 有 due_at 就用 due_at（哪怕 lock_at 更晚）', () => {
    const lab2 = dataStructure.find((a) => a.title === 'Lab 2')
    expect(lab2?.dueAt?.toISOString()).toBe('2026-09-22T15:59:59.000Z')
    expect(lab2?.lockAt?.toISOString()).toBe('2026-09-29T15:59:59.000Z')
    // 截止时间取应交时间，最后可交时间留给描述
    expect(lab2?.deadline?.toISOString()).toBe('2026-09-22T15:59:59.000Z')
  })

  it('★ due_at 是 null 时用 lock_at —— 概率论那两条就是这种', () => {
    const first = probability.find((a) => a.title === '第1周习题')
    expect(first?.dueAt).toBeNull()
    expect(first?.lockAt?.toISOString()).toBe('2026-09-16T15:59:59.000Z')
    expect(first?.deadline?.toISOString()).toBe('2026-09-16T15:59:59.000Z')
    // 可访问起始也在（写进待办描述用）
    expect(first?.unlockAt?.toISOString()).toBe('2026-09-09T16:00:00.000Z')
  })

  it('完成状态：submitted / graded 算完成，unsubmitted 不算', () => {
    expect(dataStructure.find((a) => a.title === 'Lab 1')?.completed).toBe(true)
    expect(dataStructure.find((a) => a.title === 'Lab 2')?.completed).toBe(false)
    expect(probability.every((a) => a.completed)).toBe(true)
    expect(isCompleted('submitted')).toBe(true)
    expect(isCompleted('graded')).toBe(true)
    expect(isCompleted('unsubmitted')).toBe(false)
    expect(isCompleted(null)).toBe(false)
  })

  it('课程名、链接、提交方式都带着（建待办要用）', () => {
    const lab2 = dataStructure.find((a) => a.title === 'Lab 2')
    expect(lab2?.courseName).toBe('CS99901.04 数据结构')
    // 标题只取课程名，教学班号不进标题（完整课程名仍在，供描述使用）
    expect(lab2?.courseShortName).toBe('数据结构')
    expect(lab2?.htmlUrl).toContain('/courses/900004/assignments/900011')
    expect(lab2?.submissionTypes).toEqual(['online_upload'])
  })

  it('时间格式非法 → 抛错，不静默当成「没有时间」', () => {
    expect(() =>
      parseAssignments([{ id: 1, name: 'x', due_at: '不是时间' }], { id: '1', name: 'c' }),
    ).toThrowError(/不是合法时间/)
  })
})

describe('deadlineOf（把规则钉死）', () => {
  const due = new Date('2026-09-22T15:59:59Z')
  const lock = new Date('2026-09-29T15:59:59Z')

  it('两个都有 → due', () => expect(deadlineOf(due, lock)).toBe(due))
  it('只有 lock → lock', () => expect(deadlineOf(null, lock)).toBe(lock))
  it('只有 due → due', () => expect(deadlineOf(due, null)).toBe(due))
  it('都没有 → null', () => expect(deadlineOf(null, null)).toBeNull())
})

describe('matchCurrentTerm —— 靠日期相交，不靠名字（决策 D4）', () => {
  const courses = parseCourses(coursesRaw)

  it('★ 认得出教务当前学期对应的那个 Canvas 学期', () => {
    const term = matchCurrentTerm(courses, CURRENT_SEMESTER)
    expect(term?.id).toBe('30')
    expect(term?.name).toBe('2026-2027学年第一学期')
  })

  it('两边名字写法不同也照样认得（Canvas「第一学期」vs 教务「1学期」）', () => {
    // 判据里根本没有名字这一项，所以换个名字也一样
    const renamed = courses.map((course) =>
      course.term === null ? course : { ...course, term: { ...course.term, name: '暑假小学期' } },
    )
    expect(matchCurrentTerm(renamed, CURRENT_SEMESTER)?.id).toBe('30')
  })

  it('★ 学期变了也认得出来（换成 2025-2026 第二学期）', () => {
    const term = matchCurrentTerm(courses, { startDate: '2026-03-01', endDate: '2026-07-04' })
    expect(term?.id).toBe('28')
  })

  it('一个都不相交 → null（由调用方决定要不要报，这里不猜）', () => {
    expect(matchCurrentTerm(courses, { startDate: '2030-09-01', endDate: '2031-01-01' })).toBeNull()
  })

  it('两个学期都相交 → 抛错（有歧义不挑一个）', () => {
    const overlapping = [
      ...courses,
      {
        id: '999',
        name: '重办学期的课',
        courseCode: null,
        lessonCode: null,
        term: {
          id: '99',
          name: '与当前学期重叠的另一个学期',
          startAt: new Date('2026-09-01T00:00:00Z'),
          endAt: new Date('2026-12-31T00:00:00Z'),
        },
      },
    ]
    expect(() => matchCurrentTerm(overlapping, CURRENT_SEMESTER)).toThrowError(/有歧义/)
  })

  it('教务给的日期格式不对 → 抛错', () => {
    expect(() => matchCurrentTerm(courses, { startDate: '2026/09/06', endDate: 'x' })).toThrowError(
      /YYYY-MM-DD/,
    )
  })
})

describe('coursesOfTerm', () => {
  it('只取该学期的课', () => {
    const courses = parseCourses(coursesRaw)
    expect(coursesOfTerm(courses, '30').map((c) => c.id)).toEqual(['900004', '900005'])
    expect(coursesOfTerm(courses, '27').map((c) => c.id)).toEqual(['90007'])
  })
})
