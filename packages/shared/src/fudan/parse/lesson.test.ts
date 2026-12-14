import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseLessons } from './lesson.js'
import { FudanParseError } from '../errors.js'

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8')
}

const raw = fixture('get-lesson.json')

describe('parseLessons —— 考试事实源', () => {
  const parsed = parseLessons(raw)

  it('三条考试时间齐全的课 → 三场考试，时刻换算成 UTC', () => {
    expect(parsed.exams).toHaveLength(3)
    const math = parsed.exams.find((exam) => exam.title === '高等数学 A 考试')
    expect(math?.startAt.toISOString()).toBe('2026-12-30T00:30:00.000Z') // 08:30 北京
    expect(math?.durationMin).toBe(120)
    expect(math?.teachers).toEqual(['张三'])
    expect(math?.dateRaw).toBe('2026-12-30')
    expect(math?.timeRangeRaw).toBe('08:30–10:30')
    // getLesson 不给地点与座位号 —— 保持 null，不编造
    expect(math?.location).toBeNull()
    expect(math?.seat).toBeNull()
  })

  it('开卷考试只给结束时间 → 留下缺开始时间的失败明细', () => {
    expect(parsed.unscheduled).toHaveLength(1)
    const item = parsed.unscheduled[0]
    expect(item?.courseName).toBe('大学英语')
    expect(item?.reason).toContain('没给开始时间')
    expect(item?.actual).toContain('examEndDate')
  })

  it('明确标记的论文以结束时间为提交截止，未给截止时间也保留', () => {
    const exam = {
      id: 1046001,
      course: { nameZh: '强国之路：形势、政策与使命Ⅲ' },
      examMode: { nameZh: '论文' },
      examStartDate: null,
      examEndDate: '2026-12-14 15:00:00',
      remark: '二维材料层厚的图像识别',
    }
    const result = parseLessons(
      JSON.stringify({
        lessons: [exam, { ...exam, id: 1046002, examEndDate: null }],
      }),
    )
    expect(result.exams).toEqual([])
    expect(result.unscheduled).toEqual([])
    expect(result.papers).toEqual([
      {
        lessonId: '1046001',
        courseName: exam.course.nameZh,
        deadline: new Date('2026-12-14T07:00:00Z'),
        remark: exam.remark,
      },
      { lessonId: '1046002', courseName: exam.course.nameZh, deadline: null, remark: exam.remark },
    ])
  })

  it('★ 考试方式是「其他」→ **静默跳过**：不建日程，也不算失败（这是正常状态）', () => {
    // 体育课只给了提交截止时间 —— 用户明确要求这类不要报失败
    expect(parsed.unscheduled.some((item) => item.courseName === '段位剑术二段')).toBe(false)
    expect(parsed.exams.some((exam) => exam.title.startsWith('段位剑术二段'))).toBe(false)
    expect(parsed.papers.some((paper) => paper.courseName === '段位剑术二段')).toBe(false)
  })

  it('两个时间都没有的课 → 安静跳过（它本来就没有考试，不是数据丢失）', () => {
    expect(parsed.exams.some((exam) => exam.title.startsWith('强国之路'))).toBe(false)
    expect(parsed.unscheduled.some((item) => item.courseName === '强国之路')).toBe(false)
  })

  it('「其他」但两个时间都给全了 → 照常建（跳过才是丢数据）', () => {
    // 字符串参数只替换第一处 —— 第一处正是「段位剑术二段」
    const bothTimes = raw.replace('"examStartDate": null', '"examStartDate": "2026-12-25 14:00:00"')
    const result = parseLessons(bothTimes)
    const physical = result.exams.find((exam) => exam.title.startsWith('段位剑术二段'))
    expect(physical, '「其他」+ 时间齐全 = 教务确实给了考核时间窗，不能丢').toBeDefined()
    expect(physical?.durationMin).toBe(60)
  })

  it('学分与教师按 lessonId 归好，供课程侧补全', () => {
    expect(parsed.enrichments.get('9000014')).toEqual({ credits: '5', teachers: ['张三'] })
    expect(parsed.enrichments.get('9000015')).toEqual({ credits: '4', teachers: ['李四'] })
  })

  it('结束时刻不晚于开始时刻 → 抛错（不生成时长为负的日程）', () => {
    const broken = raw.replace(
      '"examEndDate": "2026-12-30 10:30:00"',
      '"examEndDate": "2026-12-30 07:30:00"',
    )
    expect(() => parseLessons(broken)).toThrowError(/不晚于开始时刻/)
  })

  it('缺 lessons 数组 → 抛错（不是「没有考试」）', () => {
    expect(() => parseLessons('{}')).toThrowError(/没有 \`lessons\` 数组/)
    expect(() => parseLessons('[]')).toThrowError(FudanParseError)
  })
})
