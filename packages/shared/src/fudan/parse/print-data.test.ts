import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parsePrintData, parseWeekIndexes } from './print-data.js'
import { FudanAuthError, FudanParseError, FudanValidationError } from '../errors.js'

/**
 * `print-data` 解析器的单测。
 *
 * ⚠️ **fixture 是占位结构，不是真实响应样本。**
 * 真实样本要等用户从教务导出（取法见 `docs/数据一致性与任务可靠性设计.md` §2.5 末表）。
 * 所以这些测试验证的是**行为契约**（失败就抛错、周次不丢、归并正确），
 * 而不是「字段名一定对」。字段名对上真实样本后，这些测试仍然有效。
 */

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8')
}

describe('parsePrintData —— 正常数据', () => {
  it('解析出 2 门课，时间槽与周次正确', () => {
    const courses = parsePrintData(fixture('print-data.json'))

    expect(courses).toHaveLength(2)

    const math = courses.find((c) => c.courseName === '高等数学 A')
    expect(math).toBeDefined()
    expect(math?.lessonId).toBe('PLACEHOLDER-LESSON-0001')
    expect(math?.credits).toBe('5')
    expect(math?.courseType).toBe('必修')
    expect(math?.teachers).toEqual(['张三'])
    expect(math?.activities).toHaveLength(2)

    const monday = math?.activities.find((a) => a.weekday === 1)
    expect(monday?.startUnit).toBe(1)
    expect(monday?.endUnit).toBe(2)
    expect(monday?.weekIndexesRaw).toBe('1-8,10-16')
    // ⚠️ 关键：周次不连续时**一个都不能丢**
    expect(monday?.weeks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16])
    expect(monday?.room).toBe('邯郸校区 第六教学楼 201')

    const wednesday = math?.activities.find((a) => a.weekday === 3)
    expect(wednesday?.weeks).toHaveLength(16)

    const linear = courses.find((c) => c.courseName === '线性代数')
    expect(linear?.activities).toHaveLength(1)
    expect(linear?.activities[0]?.weekday).toBe(2)
  })

  it('归并原文能被还原出周次（weekIndexesRaw 与 weeks 一致）', () => {
    const courses = parsePrintData(fixture('print-data.json'))
    for (const course of courses) {
      for (const activity of course.activities) {
        expect(parseWeekIndexes(activity.weekIndexesRaw, 'x', course.courseName)).toEqual(
          activity.weeks,
        )
      }
    }
  })
})

describe('parsePrintData —— ② logon 页必须抛认证失败（不是「0 门课」）', () => {
  it('SSO 跳转页 → FudanAuthError', () => {
    expect(() => parsePrintData(fixture('logon-redirect.html'))).toThrowError(FudanAuthError)
  })

  it('错误信息里带上原始内容，便于交给人看', () => {
    let caught: unknown
    try {
      parsePrintData(fixture('logon-redirect.html'))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanAuthError)
    const err = caught as FudanAuthError
    expect(err.stage).toBe('auth')
    expect(err.actual).not.toBeNull()
    expect(err.actual).toContain('doSubmit')
  })

  it('**关键**：登录页绝不能被当成「0 门课」', () => {
    // 这个用例是这组测试里最重要的一个。旧项目的代码把它当普通页面解析，
    // 于是 session 过期 → 解析出 0 门课 → 覆盖掉本地已有课表。
    let result: unknown = 'not-called'
    try {
      result = parsePrintData(fixture('logon-redirect.html'))
    } catch {
      result = 'threw'
    }
    expect(result).toBe('threw')
  })
})

describe('parsePrintData —— ④ 空响应 / 非法 JSON 抛错，不返回空数组', () => {
  it('空字符串 → 抛错', () => {
    expect(() => parsePrintData('')).toThrowError(FudanParseError)
  })

  it('只有空白 → 抛错', () => {
    expect(() => parsePrintData('   \n\t  ')).toThrowError(FudanParseError)
  })

  it('不是 JSON → 抛错（不是返回 []）', () => {
    expect(() => parsePrintData('<html>oops</html>')).toThrowError(FudanParseError)
  })

  it('合法 JSON 但没有课程列表字段 → 抛错，并列出试过的键名', () => {
    let caught: unknown
    try {
      parsePrintData('{"somethingElse": 1}')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanParseError)
    expect((caught as Error).message).toContain('studentTableVms')
  })

  it('课程列表是空数组 → 返回 []（这是合法的「没有课」，与失败不同）', () => {
    expect(parsePrintData('{"studentTableVms":[]}')).toEqual([])
  })
})

describe('parsePrintData —— ⑤ 字段缺失必须抛错并指明字段名', () => {
  it('缺 lessonId → 抛错，信息里指明字段名', () => {
    const json = JSON.stringify({
      studentTableVms: [{ courseName: '某课', activities: [] }],
    })
    let caught: unknown
    try {
      parsePrintData(json)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanParseError)
    expect((caught as Error).message).toContain('lessonId')
  })

  it('缺 courseName → 抛错，信息里指明字段名', () => {
    const json = JSON.stringify({
      studentTableVms: [{ lessonId: 'L1', activities: [] }],
    })
    expect(() => parsePrintData(json)).toThrowError(/courseName/)
  })

  it('缺 activities → 抛错（一门课必须有时间槽）', () => {
    const json = JSON.stringify({
      studentTableVms: [{ lessonId: 'L1', courseName: '某课' }],
    })
    expect(() => parsePrintData(json)).toThrowError(/activities/)
  })

  it('缺 weekday → 抛错，信息里指明字段名', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            { startUnit: 1, endUnit: 2, weekIndexes: '1-16' },
          ],
        },
      ],
    })
    expect(() => parsePrintData(json)).toThrowError(/weekday/)
  })

  it('缺 weekIndexes → 抛错，信息里指明字段名', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [{ weekday: 1, startUnit: 1, endUnit: 2 }],
        },
      ],
    })
    expect(() => parsePrintData(json)).toThrowError(/weekIndexes/)
  })

  it('activities 是空数组 → 抛错（不当成「这门课没排课」）', () => {
    const json = JSON.stringify({
      studentTableVms: [{ lessonId: 'L1', courseName: '某课', activities: [] }],
    })
    expect(() => parsePrintData(json)).toThrowError(FudanValidationError)
  })
})

describe('parsePrintData —— 不合理取值必须抛错', () => {
  function withActivity(activity: Record<string, unknown>): string {
    return JSON.stringify({
      studentTableVms: [
        { lessonId: 'L1', courseName: '某课', activities: [{ lessonId: 'L1', ...activity }] },
      ],
    })
  }

  it('weekday = 0（教务若用 0 表示周日，语义与预期不同）→ 抛错', () => {
    expect(() =>
      parsePrintData(withActivity({ weekday: 0, startUnit: 1, endUnit: 2, weekIndexes: '1-16' })),
    ).toThrowError(/weekday/)
  })

  it('weekday = 8 → 抛错', () => {
    expect(() =>
      parsePrintData(withActivity({ weekday: 8, startUnit: 1, endUnit: 2, weekIndexes: '1-16' })),
    ).toThrowError(/weekday/)
  })

  it('节次倒序 → 抛错', () => {
    expect(() =>
      parsePrintData(withActivity({ weekday: 1, startUnit: 5, endUnit: 2, weekIndexes: '1-16' })),
    ).toThrowError(/倒序/)
  })

  it('周次含 0 → 抛错', () => {
    expect(() =>
      parsePrintData(withActivity({ weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '0-16' })),
    ).toThrowError(FudanValidationError)
  })

  it('activity 的 lessonId 与外层不一致 → 抛错（归并键失效）', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            { lessonId: 'L-DIFFERENT', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '1-16' },
          ],
        },
      ],
    })
    expect(() => parsePrintData(json)).toThrowError(/不一致/)
  })
})

describe('parsePrintData —— 归并规则 (lessonId, weekday, startUnit, endUnit)', () => {
  it('同一时间槽的多条 activity 归并成一条，且**周次取并集**', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            {
              lessonId: 'L1',
              weekday: 1,
              startUnit: 1,
              endUnit: 2,
              weekIndexes: '1-8',
              room: 'A 教室',
              teachers: ['甲'],
            },
            {
              lessonId: 'L1',
              weekday: 1,
              startUnit: 1,
              endUnit: 2,
              weekIndexes: '10-16',
              room: 'B 教室',
              teachers: ['乙'],
            },
          ],
        },
      ],
    })

    const courses = parsePrintData(json)
    const activities = courses[0]?.activities ?? []
    expect(activities).toHaveLength(1)

    // 周次是并集，一个不丢
    expect(activities[0]?.weeks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16])
    // 教师也合并
    expect(activities[0]?.teachers).toEqual(['甲', '乙'])
    // 原始周次文本两份都留着（信息没丢）
    expect(activities[0]?.weekIndexesRaw).toBe('1-8;10-16')
  })

  it('**不同**的时间槽不归并（weekday 不同）', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            { lessonId: 'L1', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '1-8' },
            { lessonId: 'L1', weekday: 2, startUnit: 1, endUnit: 2, weekIndexes: '1-8' },
          ],
        },
      ],
    })
    expect(parsePrintData(json)[0]?.activities).toHaveLength(2)
  })

  it('节次不同不归并', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            { lessonId: 'L1', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '1-8' },
            { lessonId: 'L1', weekday: 1, startUnit: 3, endUnit: 4, weekIndexes: '1-8' },
          ],
        },
      ],
    })
    expect(parsePrintData(json)[0]?.activities).toHaveLength(2)
  })
})

describe('parseWeekIndexes —— ③ 周次不连续不丢次数', () => {
  it('"1-8,10-16" → 15 个周次（不是 8 个，也不是 16 个）', () => {
    expect(parseWeekIndexes('1-8,10-16', 'x', 'y')).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16,
    ])
  })

  it('"1-16" → 16 个周次', () => {
    expect(parseWeekIndexes('1-16', 'x', 'y')).toHaveLength(16)
  })

  it('"1,3,7,11" → 4 个周次', () => {
    expect(parseWeekIndexes('1,3,7,11', 'x', 'y')).toEqual([1, 3, 7, 11])
  })

  it('分号也是分隔符', () => {
    expect(parseWeekIndexes('1-4;6-8', 'x', 'y')).toEqual([1, 2, 3, 4, 6, 7, 8])
  })

  it('重复的周次去重', () => {
    expect(parseWeekIndexes('1-3,2-4', 'x', 'y')).toEqual([1, 2, 3, 4])
  })

  it('波浪号与全角减号也当区间符', () => {
    expect(parseWeekIndexes('1~4', 'x', 'y')).toEqual([1, 2, 3, 4])
    expect(parseWeekIndexes('1–4', 'x', 'y')).toEqual([1, 2, 3, 4])
  })

  it('空字符串 → 抛错', () => {
    expect(() => parseWeekIndexes('', 'x', 'y')).toThrowError(FudanParseError)
  })

  it('无法识别的写法 → 抛错（不顺手兼容，先要样本）', () => {
    expect(() => parseWeekIndexes('第1-8周', 'x', 'y')).toThrowError(FudanParseError)
  })

  it('区间倒序 → 抛错', () => {
    expect(() => parseWeekIndexes('8-1', 'x', 'y')).toThrowError(FudanValidationError)
  })

  it('周次为 0 → 抛错', () => {
    expect(() => parseWeekIndexes('0-4', 'x', 'y')).toThrowError(FudanValidationError)
  })
})

describe('print-data 解析 —— 键名候选与数组形态', () => {
  it('weekIndexes 是数字数组时也能解析', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            { lessonId: 'L1', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: [1, 2, 3, 5] },
          ],
        },
      ],
    })
    const weeks = parsePrintData(json)[0]?.activities[0]?.weeks
    expect(weeks).toEqual([1, 2, 3, 5])
  })

  it('teachers 是单个字符串时当成一人', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          teachers: '张三',
          activities: [
            { lessonId: 'L1', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '1-4' },
          ],
        },
      ],
    })
    expect(parsePrintData(json)[0]?.teachers).toEqual(['张三'])
  })

  it('teachers 是数组里混了数字 → 转成字符串', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          teachers: ['张三', 42],
          activities: [
            { lessonId: 'L1', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '1-4' },
          ],
        },
      ],
    })
    expect(parsePrintData(json)[0]?.teachers).toEqual(['张三', '42'])
  })

  it('缺失的可选字段是 null，不是空字符串或 0', () => {
    const json = JSON.stringify({
      studentTableVms: [
        {
          lessonId: 'L1',
          courseName: '某课',
          activities: [
            { lessonId: 'L1', weekday: 1, startUnit: 1, endUnit: 2, weekIndexes: '1-4' },
          ],
        },
      ],
    })
    const course = parsePrintData(json)[0]
    expect(course?.courseCode).toBeNull()
    expect(course?.credits).toBeNull()
    expect(course?.courseType).toBeNull()
    expect(course?.semesterName).toBeNull()
    expect(course?.activities[0]?.room).toBeNull()
  })
})
