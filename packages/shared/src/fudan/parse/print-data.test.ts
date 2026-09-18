import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parsePrintData, parseWeeksStr } from './print-data.js'
import { FudanParseError } from '../errors.js'

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8')
}

const raw = fixture('print-data.json')

describe('parseWeeksStr —— 教务的三种周次写法', () => {
  it('连续：1~16', () => {
    expect(parseWeeksStr('1~16')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  })

  it('隔周：1~5(单),9~13(单)', () => {
    expect(parseWeeksStr('1~5(单),9~13(单)')).toEqual([1, 3, 5, 9, 11, 13])
  })

  it('离散：4,8,12,15', () => {
    expect(parseWeeksStr('4,8,12,15')).toEqual([4, 8, 12, 15])
  })

  it('双周也用同一条路', () => {
    expect(parseWeeksStr('2~8(双)')).toEqual([2, 4, 6, 8])
  })

  it('读不懂的写法 → 抛错，并列出手里所有的信息', () => {
    expect(() => parseWeeksStr('1~5(不定)')).toThrowError(FudanParseError)
    expect(() => parseWeeksStr('第1周')).toThrowError(/读不懂/)
  })
})

describe('parsePrintData —— 真实结构（脱敏）', () => {
  const parsed = parsePrintData(raw)

  it('解析出 4 门课、5 个时间槽', () => {
    expect(parsed.courses).toHaveLength(4)
    const total = parsed.courses.reduce((sum, course) => sum + course.activities.length, 0)
    expect(total).toBe(5)
  })

  it('★ 同一门课、同一槽位、不同周次**不合并**（思想道德与法治）', () => {
    const course = parsed.courses.find((c) => c.courseName === '思想道德与法治')
    expect(course?.activities).toHaveLength(2)

    const weeks = course!.activities.map((a) => a.weeks)
    expect(weeks).toContainEqual([1, 3, 5, 9, 11, 13])
    expect(weeks).toContainEqual([4, 8, 12, 15])
    expect(course!.activities.map((a) => a.rooms)).toEqual([['在线教学'], ['H专题讲座']])
    // 周次不连续时**一个都不能丢**
    expect(course!.activities[0]?.weekIndexesRaw).toBe('1~5(单),9~13(单)')
  })

  it('★ 同一门课、同一槽位、同一周次的**两个教室合并成一条**（数据结构）', () => {
    const course = parsed.courses.find((c) => c.courseName === '数据结构')
    expect(course?.activities).toHaveLength(1)
    expect(course?.activities[0]?.rooms).toEqual(['H逸夫楼204', 'H逸夫楼205'])
  })

  it('教务给的起止时刻被规范化成 HH:MM（原文是 "8:00"）', () => {
    const math = parsed.courses.find((c) => c.courseName === '高等数学 A')
    expect(math?.activities[0]?.startWallClock).toBe('08:00')
    expect(math?.activities[0]?.endWallClock).toBe('09:40')
  })

  it('节次作息表来自教务自己（第 4、5 节是 10:50 / 11:45，不是旧硬编码的 10:40 / 11:35）', () => {
    const byUnit = new Map(parsed.periods.map((p) => [p.unit, p]))
    expect(byUnit.get(4)).toEqual({ unit: 4, startWallClock: '10:50', endWallClock: '11:35' })
    expect(byUnit.get(5)).toEqual({ unit: 5, startWallClock: '11:45', endWallClock: '12:30' })
    expect(byUnit.get(13)).toEqual({ unit: 13, startWallClock: '20:20', endWallClock: '21:05' })
    expect(parsed.periods).toHaveLength(14)
  })

  it('weeksStr 与 weekIndexes 对不上 → 抛错（同一件事两处说法不同不能挑一个）', () => {
    const broken = raw.replace('"weekIndexes": [1, 3, 5, 9, 11, 13]', '"weekIndexes": [1, 3, 5]')
    expect(() => parsePrintData(broken)).toThrowError(/对不上/)
  })

  it('没有 studentTableVms → 抛错（不当成「这学期没课」）', () => {
    expect(() => parsePrintData('{"studentTableVms":[]}')).toThrowError(/没有 \`studentTableVms\`/)
    expect(() => parsePrintData('{}')).toThrowError(FudanParseError)
  })

  it('不是 JSON → 抛错并带上原文', () => {
    expect(() => parsePrintData('<html>登录</html>')).toThrowError(/不是合法 JSON/)
  })

  it('weekday 越界 → 抛错并指出是哪门课', () => {
    const broken = raw.replace('"weekday": 1,', '"weekday": 9,')
    expect(() => parsePrintData(broken)).toThrowError(/weekday 不在 1–7/)
  })
})
